import { NodeServices } from "@effect/platform-node";
import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { validate } from "../lib/schema/validate.ts";
import type { Promisable } from "../lib/types.ts";
import type { Actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";

const MAX_REPORT_LINE_LENGTH = 500;

export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions<A extends Actor.Any> {
  /** argv — executable first; never run through a shell. */
  readonly command: (
    task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>
  ) => readonly [string, ...string[]];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
  /** Wall-clock ceiling; the process is killed and the invocation rejects. */
  readonly timeoutMs?: number;
  /** Maps the finished process to a value validated against the actor's output contract. */
  readonly result: (
    result: CommandResult,
    task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>
  ) => Promisable<unknown>;
}

class CommandCeilingError extends Data.TaggedError("CommandCeilingError")<{
  readonly actor: string;
  readonly timeoutMs: number;
}> {
  override get message(): string {
    return `Command actor "${this.actor}" exceeded its ${this.timeoutMs}ms ceiling and was killed.`;
  }
}

const currentTimeMillis = Effect.clockWith((clock) =>
  Effect.succeed(clock.currentTimeMillisUnsafe())
);

export function command<A extends Actor.Any>(
  actor: A,
  options: CommandOptions<A>
): Actor.ImplementationOf<A> {
  return {
    ...actor,
    run(task) {
      const program = Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const [executable, ...args] = options.command(task);

        task.report?.(`spawn: ${renderArgv(executable, args)}`);
        const startedAt = yield* currentTimeMillis;

        // `Effect.scoped` below closes this handle's `acquireRelease` finalizer on interruption
        // (timeout or `task.signal` abort via `runPromise`'s `signal` option), killing the process —
        // the same mechanism the CLI adapters (claude.ts et al.) rely on for their own ceilings.
        const handle = yield* spawner.spawn(
          ChildProcess.make(executable, args, {
            cwd: options.cwd,
            env: options.env,
            extendEnv: options.env !== undefined,
          })
        );

        const [stdout, stderr, exitCode] = yield* Effect.all(
          [
            handle.stdout.pipe(Stream.decodeText, Stream.mkString),
            collectStderr(handle.stderr, task.report),
            handle.exitCode,
          ],
          { concurrency: "unbounded" }
        );

        const elapsedMs = (yield* currentTimeMillis) - startedAt;
        task.report?.(`exit ${exitCode} in ${elapsedMs}ms`);

        return { exitCode: Number(exitCode), stdout, stderr };
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

      const timeoutMs = options.timeoutMs;
      const bounded =
        timeoutMs === undefined
          ? program
          : program.pipe(
              Effect.timeoutOrElse({
                duration: timeoutMs,
                orElse: () => new CommandCeilingError({ actor: actor.name, timeoutMs }),
              })
            );

      return Effect.runPromise(bounded, { signal: task.signal })
        .catch((error: unknown) => {
          throw task.signal.aborted
            ? new Error(`Command actor "${actor.name}" was aborted.`)
            : error;
        })
        .then((result) => options.result(result, task))
        .then((raw) => validate(actor.contract.Output, raw, "command output", actor.name));
    },
  };
}

/** Streams stderr as lines, narrating each non-empty one via `task.report`, folding into full text. */
function collectStderr(
  stderr: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  report: ((detail: string, data?: unknown) => void) | undefined
): Effect.Effect<string, PlatformError.PlatformError> {
  return stderr.pipe(
    Stream.decodeText,
    Stream.splitLines,
    Stream.tap((line) => Effect.sync(() => reportStderrLine(line, report))),
    Stream.runFold(
      () => "",
      (acc: string, line: string) => (acc.length === 0 ? line : `${acc}\n${line}`)
    )
  );
}

function reportStderrLine(
  line: string,
  report: ((detail: string, data?: unknown) => void) | undefined
): void {
  const trimmed = line.trim();
  if (trimmed.length > 0) report?.(truncate(trimmed, MAX_REPORT_LINE_LENGTH));
}

function renderArgv(executable: string, args: readonly string[]): string {
  return [executable, ...args].join(" ");
}

function truncate(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

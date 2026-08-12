import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { validate } from "../lib/schema/validate.ts";
import type { Promisable } from "../lib/types.ts";
import type { Actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";
import { collectStderr, renderArgv, runProcess } from "./process.ts";
import type { WorkerOptions } from "./worker.ts";

/** A finished process. A non-zero `exitCode` is not itself an error — `result` decides what it means. */
export interface CommandResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface CommandOptions<A extends Actor.Any> extends Pick<
  WorkerOptions,
  "cwd" | "timeoutMs"
> {
  /** argv — executable first; never run through a shell. */
  readonly command: (
    task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>
  ) => readonly [string, ...string[]];
  /** Extra environment variables merged over the current process's, only if this is set. */
  readonly env?: Readonly<Record<string, string>>;
  /** Maps the finished process to a value validated against the actor's output contract. */
  readonly result: (
    result: CommandResult,
    task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>
  ) => Promisable<unknown>;
}

const currentTimeMillis = Effect.clockWith((clock) =>
  Effect.succeed(clock.currentTimeMillisUnsafe())
);

/**
 * A worker constructor that runs an actor as a child process: `command`
 * derives argv from the task, and `result` maps the finished process to the
 * actor's output contract.
 *
 * @example
 * ```ts
 * const gate = command(TestGate, {
 *   command: () => ["npm", "test"],
 *   timeoutMs: 60_000,
 *   result: (r) => ({ outcome: r.exitCode === 0 ? "passed" : "failed", stdout: r.stdout }),
 * });
 * ```
 */
export function command<A extends Actor.Any>(
  actor: A,
  options: CommandOptions<A>
): Actor.ImplementationOf<A> {
  return Object.freeze({
    ...actor,
    run(task) {
      const argv = options.command(task);
      task.report?.(`spawn: ${renderArgv(argv)}`);

      const promise = runProcess({
        actor: actor.name,
        label: "Command",
        argv,
        cwd: options.cwd,
        env: options.env,
        timeoutMs: options.timeoutMs,
        signal: task.signal,
        use: (process) =>
          Effect.gen(function* () {
            const startedAt = yield* currentTimeMillis;

            const [stdout, stderr, exitCode] = yield* Effect.all(
              [
                process.stdout.pipe(Stream.decodeText, Stream.mkString),
                collectStderr(process.stderr, task.report),
                process.exitCode,
              ],
              { concurrency: "unbounded" }
            );

            const elapsedMs = (yield* currentTimeMillis) - startedAt;
            task.report?.(`exit ${exitCode} in ${elapsedMs}ms`);

            return { exitCode: Number(exitCode), stdout, stderr };
          }),
      });

      return promise
        .then((result) => options.result(result, task))
        .then((raw) =>
          validate(actor.contract.Output, raw, { label: "command output", subject: actor.name })
        );
    },
  });
}

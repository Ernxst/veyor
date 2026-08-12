import { NodeServices } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { WorkerTimeoutError } from "./errors.ts";

/**
 * INTERNAL — not part of `@veyorhq/core`'s public surface. Reachable only via
 * the `@veyorhq/core/actors/process` subpath so the CLI adapter packages
 * (`@veyorhq/anthropic`, `@veyorhq/openai`, `@veyorhq/opencode`,
 * `@veyorhq/cursor`) can share the subprocess runtime `command()` also builds
 * on. Not re-exported from `@veyorhq/core/actors` — every export here is
 * unstable and may change shape without a semver-major bump.
 *
 * `runProcess` is the shared substrate for "spawn a CLI, enforce a
 * `timeoutMs` ceiling, kill on timeout/`signal` abort, hand the caller its
 * stdout/stderr streams" — the lifecycle every process-backed worker
 * constructor needs. Everything protocol-specific (argv/prompt construction,
 * stream parsing, narration) stays with the caller's `use` callback.
 */

const MAX_REPORT_LINE_LENGTH = 500;

/** A running process's I/O. The `use` callback given to {@link runProcess} owns its own protocol over these. */
export interface SpawnedProcess {
  readonly stdout: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly stderr: Stream.Stream<Uint8Array, PlatformError.PlatformError>;
  readonly exitCode: Effect.Effect<ChildProcessSpawner.ExitCode, PlatformError.PlatformError>;
}

export interface RunProcessOptions<A, E> {
  /** The actor's name, used in the timeout/abort failure messages. */
  readonly actor: string;
  /** Prefixes the synthesized abort message: `` `${label} actor "${actor}" was aborted.` ``. Defaults to `"Process"`. */
  readonly label?: string | undefined;
  /** argv — executable first; never run through a shell. */
  readonly argv: readonly [string, ...string[]];
  readonly cwd?: string | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /**
   * Standard input configuration, forwarded as-is to `ChildProcess.make`.
   * Defaults to `"pipe"`. Pass `"ignore"` for CLIs that merge an inherited
   * open stdin pipe into their prompt and hang waiting for EOF.
   */
  readonly stdin?: ChildProcess.CommandInput | undefined;
  /** Generous wall-clock ceiling, not a deadline: the process is killed and this rejects with `WorkerTimeoutError` when exceeded. */
  readonly timeoutMs?: number | undefined;
  readonly signal: AbortSignal;
  /**
   * Consumes the spawned process's streams. Runs inside the same scope that
   * kills the process on interruption (timeout or `signal` abort). Needs
   * only `ChildProcessSpawner`; a caller needing more services (e.g. codex's
   * `FileSystem`-backed output file) resolves them in its own outer Effect,
   * calling `runProcess` as a Promise-returning boundary from inside it.
   */
  readonly use: (
    process: SpawnedProcess
  ) => Effect.Effect<A, E, ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>;
  /** Test seam: a layer providing `ChildProcessSpawner`; defaults to the node platform layer. */
  readonly services?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner> | undefined;
}

/**
 * Runs a subprocess program with the shared lifecycle every CLI-backed
 * worker constructor needs: scoped spawn (killed on interruption — timeout
 * or `signal` abort), an optional `timeoutMs` ceiling that fails
 * `WorkerTimeoutError`, and abort-rejection synthesis when `signal` fires.
 * The `use` callback consumes the handle's streams; each caller owns its own
 * protocol (argv, prompt, stream parsing, narration).
 */
export function runProcess<A, E>(options: RunProcessOptions<A, E>): Promise<A> {
  const [executable, ...args] = options.argv;

  const spawn = Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;

    // `Effect.scoped` below closes this handle's `acquireRelease` finalizer on
    // interruption (timeout or `signal` abort via `runPromise`'s `signal`
    // option), killing the process.
    const handle = yield* spawner.spawn(
      ChildProcess.make(executable, args, {
        cwd: options.cwd,
        env: options.env,
        extendEnv: options.env !== undefined,
        stdin: options.stdin,
      })
    );

    return yield* options.use({
      stdout: handle.stdout,
      stderr: handle.stderr,
      exitCode: handle.exitCode,
    });
  }).pipe(Effect.scoped);

  const program =
    options.services === undefined
      ? spawn.pipe(Effect.provide(NodeServices.layer))
      : spawn.pipe(Effect.provide(options.services));

  const timeoutMs = options.timeoutMs;
  const bounded =
    timeoutMs === undefined
      ? program
      : program.pipe(
          Effect.timeoutOrElse({
            duration: timeoutMs,
            orElse: () => Effect.fail(WorkerTimeoutError({ actor: options.actor, timeoutMs })),
          })
        );

  const label = options.label ?? "Process";
  return Effect.runPromise(bounded, { signal: options.signal }).catch((error: unknown) => {
    throw options.signal.aborted
      ? new Error(`${label} actor "${options.actor}" was aborted.`)
      : error;
  });
}

/** Streams stderr as lines, narrating each non-empty one via `report`, folding into full text. */
export function collectStderr(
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

/** Renders argv as a single narratable string, e.g. `["claude", "--print"]` -> `"claude --print"`. */
export function renderArgv(argv: readonly [string, ...string[]]): string {
  return argv.join(" ");
}

function truncate(text: string, length: number): string {
  return text.length > length ? `${text.slice(0, length)}…` : text;
}

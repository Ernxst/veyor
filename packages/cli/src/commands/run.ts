import { textObserver, type Machine } from "@veyorhq/core";
import { Console, Effect, Option, type Cause, type Result } from "effect";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/unstable/cli";
import type { Assembly, VeyorConfig } from "../config.ts";
import {
  autoRecordPath,
  buildFloor,
  ensureRecordDir,
  floorEnv,
  resolveResumeTarget,
  runTimestamp,
  socketFloorRunner,
  type FloorMode,
  type FloorView,
} from "../floor.ts";
import { herdrReporter, type HerdrReporter } from "../herdr.ts";
import { UsageError, type BuiltArg } from "../lift.ts";
import { readRecord, teeToRecord, timestampedEventLine } from "../record.ts";
import type { ResolvedConfig } from "../resolved.ts";
import { decodeContext, errorMessage, resolveAssembly, usageFail } from "./common.ts";

export function makeRun(resolved: ResolvedConfig) {
  const { config, machine, built } = resolved;

  const command = Command.make(
    "run",
    {
      ...Object.fromEntries(built.map((arg) => [arg.id, arg.param])),
      assembly: Flag.choice("assembly", Object.keys(config.assemblies)).pipe(
        Flag.withDescription("Worker assembly to run"),
        Flag.optional
      ),
      context: Flag.fileParse("context").pipe(
        Flag.withDescription("Base context file; declared args override its fields"),
        Flag.optional
      ),
      seed: Flag.integer("seed").pipe(
        Flag.withDescription("Seed, for assemblies that take one"),
        Flag.optional
      ),
      json: Flag.boolean("json").pipe(
        Flag.withDescription("Emit progress as NDJSON events instead of text"),
        Flag.optional
      ),
      quiet: Flag.boolean("quiet").pipe(
        Flag.withDescription("Hide worker activity narration; show only station events"),
        Flag.optional
      ),
      record: Flag.string("record").pipe(
        Flag.withDescription(
          "Persist the run as an NDJSON record at this path, for later --resume"
        ),
        Flag.optional
      ),
      resume: Flag.string("resume").pipe(
        Flag.withDescription(
          'Resume a crashed/partial run from a record file (or "last" for the newest auto-record)'
        ),
        Flag.optional
      ),
      noHerdr: Flag.boolean("no-herdr").pipe(
        Flag.withDescription("Disable herdr pane reporting and the floor view"),
        Flag.optional
      ),
      floor: Flag.choice("floor", ["line", "grid", "off"]).pipe(
        Flag.withDescription(
          "Floor view inside herdr: one companion pane following the run (line, the default), one pane per station (grid), or none (off)"
        ),
        Flag.optional
      ),
    },
    (input) => handler(config, machine, built, input)
  ).pipe(
    Command.withDescription("Assemble the initial context, run the factory, report the result")
  );

  return config.examples === undefined
    ? command
    : command.pipe(Command.withExamples(config.examples));
}

interface RunInput {
  readonly [key: string]: Option.Option<unknown>;
}

function handler(
  config: VeyorConfig,
  machine: Machine.Any,
  built: readonly BuiltArg[],
  input: RunInput
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const resolved = resolveAssembly(config, input.assembly ?? Option.none(), config.run?.assembly);
    if (resolved instanceof Error) return yield* usageFail([resolved.message]);

    const resumePath = flagValue(input.resume);
    if (typeof resumePath === "string") {
      return yield* handleResume({ config, machine, input, resolved, resumePath });
    }

    const context = yield* decodeContext(machine, built, input, flagValue(input.context));
    if (context === undefined) return;

    yield* runAndReport(config, machine, input, { resolved, context, replay: undefined });
  });
}

function handleResume(target: {
  readonly config: VeyorConfig;
  readonly machine: Machine.Any;
  readonly input: RunInput;
  readonly resolved: { name: string; assembly: Assembly };
  readonly resumePath: string;
}): Effect.Effect<void> {
  const { config, machine, input, resolved, resumePath } = target;
  return Effect.gen(function* () {
    const resolvedPath = resolveResumeTarget(process.cwd(), resumePath);
    if (Schema.is(UsageError)(resolvedPath)) return yield* usageFail([resolvedPath.message]);

    const record = readRecord(resolvedPath, machine);
    if (Schema.is(UsageError)(record)) return yield* usageFail([record.message]);

    yield* runAndReport(config, machine, input, {
      resolved,
      context: record.context,
      replay: record.events,
    });
  });
}

function runAndReport(
  config: VeyorConfig,
  machine: Machine.Any,
  input: RunInput,
  target: {
    readonly resolved: { name: string; assembly: Assembly };
    readonly context: unknown;
    readonly replay: readonly Machine.RunEvent[] | undefined;
  }
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const { resolved, context, replay } = target;
    const impl = implOf(resolved.assembly, input.seed);
    const observers = yield* prepareObservers(machine, input, context);

    yield* emitHeader(observers.jsonMode, machine, resolved.name, input.seed);

    const startedAt = performance.now();
    const outcome = yield* runImpl(impl, context, observers.tracked, replay);
    const durationMs = performance.now() - startedAt;

    observers.herdr?.settle();
    observers.floor?.settle();
    yield* emitFooterAndFinish(config, durationMs, outcome, observers);
  });
}

interface RunObservers {
  readonly tracked: Tracked;
  readonly herdr: HerdrReporter | undefined;
  readonly floor: FloorView | undefined;
  readonly record: RecordTarget | undefined;
  readonly jsonMode: boolean;
}

/** Wires up the run-level reporter, the floor view, and `--record`/auto-record into one fan-out observer. */
function prepareObservers(
  machine: Machine.Any,
  input: RunInput,
  context: unknown
): Effect.Effect<RunObservers> {
  return Effect.gen(function* () {
    const jsonMode = flagValue(input.json) === true;
    const noHerdr = flagValue(input.noHerdr) === true;
    const cwd = process.cwd();
    const timestamp = runTimestamp();

    const herdr = noHerdr ? undefined : herdrReporter();
    const mode = floorModeOf(flagValue(input.floor));
    const floor = yield* floorIfActive({
      machine,
      cwd,
      timestamp,
      flagsAllow: !noHerdr && !jsonMode,
      mode,
    });
    const record = yield* recordIfNeeded(cwd, timestamp, flagValue(input.record), floor);

    const observer = observerFor(machine, context, input, record);
    const tracked = withHeartbeat(jsonMode, observer);
    const fannedOut: Tracked = {
      observer: (event) => {
        herdr?.observe(event);
        floor?.observe(event);
        tracked.observer(event);
      },
      stop: tracked.stop,
    };

    return { tracked: fannedOut, herdr, floor, record, jsonMode };
  });
}

/**
 * Builds the floor view when its full activation gate holds: `--no-herdr`
 * and `--json` weren't passed, herdr's pane env (including `HERDR_TAB_ID`)
 * is present, and this process's stderr is an actual terminal — a floor
 * view nobody can look at (piped output, a non-interactive embedder) is
 * just noise. The run-level reporter (`herdr.ts`) has no such gate beyond
 * `--no-herdr`; it's invisible to callers either way, so it stays active
 * whenever the herdr env is present.
 */
/** `--floor`'s value as a mode, defaulting to the single companion pane. */
function floorModeOf(value: unknown): FloorMode {
  return value === "grid" || value === "off" ? value : "line";
}

interface FloorActivation {
  readonly machine: Machine.Any;
  readonly cwd: string;
  readonly timestamp: string;
  readonly flagsAllow: boolean;
  readonly mode: FloorMode;
}

function floorIfActive(input: FloorActivation): Effect.Effect<FloorView | undefined> {
  const { machine, cwd, timestamp, flagsAllow, mode } = input;
  // @effect-diagnostics-next-line asyncFunction:off -- bridges buildFloor's Promise-based herdr socket calls
  return Effect.promise(async () => {
    if (!flagsAllow || mode === "off") return undefined;
    const env = process.stderr.isTTY === true ? floorEnv() : undefined;
    if (env === undefined) return undefined;

    return buildFloor({
      machine,
      cwd,
      timestamp,
      tabId: env.tabId,
      runner: socketFloorRunner(env),
      ownPaneId: env.paneId,
      mode,
      // @effect-diagnostics-next-line globalConsole:off -- the floor view's one-line cap notice, on stderr
      warn: (line) => console.error(line),
    });
  });
}

interface RecordTarget {
  readonly path: string;
  /** Whether this path was chosen automatically (floor view active, no `--record`) rather than passed explicitly. */
  readonly auto: boolean;
}

/** The record path to tee events through: `--record`'s value, else an auto-record path while the floor view is active, else none. */
function recordTargetOf(
  cwd: string,
  timestamp: string,
  explicit: unknown,
  floor: FloorView | undefined
): RecordTarget | undefined {
  if (typeof explicit === "string") return { path: explicit, auto: false };
  if (floor === undefined) return undefined;
  return { path: autoRecordPath(cwd, timestamp), auto: true };
}

/** Resolves the record target and, when it's freshly auto-chosen, prepares its directory and announces it. */
function recordIfNeeded(
  cwd: string,
  timestamp: string,
  explicit: unknown,
  floor: FloorView | undefined
): Effect.Effect<RecordTarget | undefined> {
  return Effect.gen(function* () {
    const record = recordTargetOf(cwd, timestamp, explicit, floor);
    if (record === undefined) return undefined;

    ensureRecordDir(record.path);
    if (record.auto) yield* Console.error(`record: ${record.path}`);
    return record;
  });
}

function observerFor(
  machine: Machine.Any,
  context: unknown,
  input: RunInput,
  record: RecordTarget | undefined
): (event: Machine.RunEvent) => void {
  const base = observerOf(input.json, input.quiet);
  return record === undefined ? base : teeToRecord(record.path, machine, context, base);
}

function emitHeader(
  jsonMode: boolean,
  machine: Machine.Any,
  assemblyName: string,
  seedFlag: Option.Option<unknown> | undefined
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (!jsonMode) yield* Console.error(headerLine(machine, assemblyName, seedFlag));
  });
}

function runImpl(
  impl: Machine.Impl<Machine.Any>,
  context: unknown,
  tracked: Tracked,
  replay: readonly Machine.RunEvent[] | undefined
): Effect.Effect<Result.Result<Machine.Result<unknown, string>, Cause.UnknownError>> {
  const options: Machine.RunOptions =
    replay === undefined ? { observer: tracked.observer } : { observer: tracked.observer, replay };
  return Effect.result(
    Effect.tryPromise((): Promise<Machine.Result<unknown, string>> =>
      impl.run(context, options)
    ).pipe(Effect.ensuring(Effect.sync(() => tracked.stop())))
  );
}

function emitFooterAndFinish(
  config: VeyorConfig,
  durationMs: number,
  outcome: Result.Result<Machine.Result<unknown, string>, Cause.UnknownError>,
  observers: Pick<RunObservers, "jsonMode" | "record">
): Effect.Effect<void> {
  const { jsonMode, record } = observers;
  return Effect.gen(function* () {
    if (outcome._tag === "Failure") {
      if (!jsonMode) yield* Console.error(footerLine(durationMs));
      const hint = resumeHint(record);
      if (hint !== undefined) yield* Console.error(hint);
      return yield* usageFail([`run failed: ${errorMessage(outcome.failure.cause)}`]);
    }

    if (!jsonMode) yield* Console.error(footerLine(durationMs, outcome.success.task));

    yield* report(config, outcome.success);
  });
}

/** `resume: veyor run --resume <path|last> ...` — printed once, only when a run failed and a record exists to resume from. */
function resumeHint(record: RecordTarget | undefined): string | undefined {
  if (record === undefined) return undefined;
  return `resume: veyor run --resume ${record.auto ? "last" : record.path} ...`;
}

/** `▶ <machine id> · assembly <name>[ · seed <n>]` — printed once before the run starts. */
function headerLine(
  machine: Machine.Any,
  assemblyName: string,
  seedFlag: Option.Option<unknown> | undefined
): string {
  const seed = flagValue(seedFlag);
  const seedPart = typeof seed === "number" ? ` · seed ${seed}` : "";
  return `▶ ${machine.id} · assembly ${assemblyName}${seedPart}`;
}

/** `■ <sink> in <duration>` on success, `■ failed in <duration>` on failure. */
function footerLine(durationMs: number, sink?: string): string {
  const outcome = sink === undefined ? "failed" : sink;
  return `■ ${outcome} in ${humanizeDuration(durationMs)}`;
}

/** e.g. `34s`, `2m14s`, `4m`. */
function humanizeDuration(ms: number): string {
  const totalSeconds = Math.floor(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  if (minutes === 0) return `${seconds}s`;
  return seconds === 0 ? `${minutes}m` : `${minutes}m${seconds}s`;
}

const HEARTBEAT_SILENCE_MS = 60_000;
const HEARTBEAT_TICK_MS = 15_000;

interface Tracked {
  readonly observer: (event: Machine.RunEvent) => void;
  readonly stop: () => void;
}

/**
 * In `--json` mode the heartbeat never fires (per spec); everywhere else it
 * wraps the observer to track run progress for `startHeartbeat`.
 */
function withHeartbeat(jsonMode: boolean, observer: (event: Machine.RunEvent) => void): Tracked {
  if (jsonMode) return { observer, stop: () => {} };
  return startHeartbeat(observer);
}

/**
 * Wraps an observer to print a status line to stderr whenever the run has
 * gone quiet for 60s, repeating every further 60s of continued silence.
 * The interval MUST be stopped once the run settles — see `stop()`.
 */
function startHeartbeat(observer: (event: Machine.RunEvent) => void): Tracked {
  let lastEventAt = performance.now();
  let nextDueAt = lastEventAt + HEARTBEAT_SILENCE_MS;
  let invoke:
    | { readonly task: string; readonly actor: string; readonly startedAt: number }
    | undefined;

  // @effect-diagnostics-next-line globalTimers:off -- plain interval bounded by stop(), cleared on settle
  const interval = setInterval(() => {
    const now = performance.now();
    if (now < nextDueAt || invoke === undefined) return;
    const elapsedMs = now - invoke.startedAt;
    const quietMs = now - lastEventAt;
    // @effect-diagnostics-next-line globalConsole:off -- heartbeat status on stderr
    console.error(
      `  … ${invoke.task} · ${invoke.actor} still running ` +
        `(${humanizeDuration(elapsedMs)} elapsed, ${humanizeDuration(quietMs)} quiet)`
    );
    nextDueAt = now + HEARTBEAT_SILENCE_MS;
  }, HEARTBEAT_TICK_MS);

  return {
    observer: (event) => {
      const now = performance.now();
      lastEventAt = now;
      nextDueAt = now + HEARTBEAT_SILENCE_MS;
      if (event.type === "invoke")
        invoke = { task: event.task, actor: event.actor, startedAt: now };
      observer(event);
    },
    stop: () => clearInterval(interval),
  };
}

function flagValue(value: Option.Option<unknown> | undefined): unknown {
  return Option.getOrUndefined(value ?? Option.none());
}

function implOf(
  assembly: Assembly,
  seedFlag: Option.Option<unknown> | undefined
): Machine.Impl<Machine.Any> {
  if (typeof assembly !== "function") return assembly;
  const seed = flagValue(seedFlag);
  return assembly(typeof seed === "number" ? seed : 0);
}

function observerOf(
  jsonFlag: Option.Option<unknown> | undefined,
  quietFlag: Option.Option<unknown> | undefined
): (event: Machine.RunEvent) => void {
  const observer = flagValue(jsonFlag) === true ? ndjsonObserver : textObserver();
  if (flagValue(quietFlag) !== true) return observer;
  return (event) => {
    if (event.type !== "activity") observer(event);
  };
}

function report(config: VeyorConfig, result: Machine.Result<unknown, string>): Effect.Effect<void> {
  return Effect.gen(function* () {
    // @effect-diagnostics-next-line preferSchemaOverJson:off -- untyped boundary output, pretty-printed
    yield* Console.log(JSON.stringify({ task: result.task, context: result.context }, null, 2));

    const success = config.run?.success;
    if (success !== undefined && !toArray(success).includes(result.task)) {
      yield* Effect.sync(() => {
        process.exitCode = 1;
      });
    }
  });
}

/** Progress for embedders: one JSON event per line on stderr. */
function ndjsonObserver(event: Machine.RunEvent): void {
  // @effect-diagnostics-next-line globalConsole:off preferSchemaOverJson:off -- stderr sink at the runtime edge
  console.error(timestampedEventLine(event));
}

function toArray(value: string | readonly string[]): readonly string[] {
  return typeof value === "string" ? [value] : value;
}

import { NodeServices } from "@effect/platform-node";
import type { Actor } from "@veyorhq/core";
import type { Worker, WorkerOptions, WorkerTimeoutError } from "@veyorhq/core/actors";
import { WorkerExecutionError, WorkerOutputError } from "@veyorhq/core/actors";
import { runProcess } from "@veyorhq/core/actors/process";
import { envelopeJsonSchema, getJsonSchema } from "@veyorhq/core/schema";
import { JsonParse, JsonStringify } from "@veyorhq/core/schema/effect";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import type * as Layer from "effect/Layer";
import type * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/unstable/process";

/** Options for {@link codex}. */
export interface CodexOptions extends WorkerOptions {
  /** The Codex model id, passed straight through to `--model`. */
  readonly model: string;
  /** Set via `-c model_reasoning_effort=...`. */
  readonly effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  /** Set via `-c model_verbosity=...`. */
  readonly verbosity?: "low" | "medium" | "high";
  /** Prepended to the assignment prompt before it is sent to `codex exec`. */
  readonly instructions?: string;
  /** The Codex process's spawn working directory; Codex has no separate confinement flag. */
  readonly cwd?: string;
  /** Passed as `--sandbox`; defaults to `"workspace-write"`. */
  readonly sandbox?: "read-only" | "workspace-write" | "danger-full-access";
  /**
   * @internal A test seam: a layer providing the `ChildProcessSpawner` the
   * worker spawns through, letting tests drive it with a scripted spawner and
   * no real CLI installed. Omit outside tests — the real spawner is the
   * default.
   */
  readonly services?: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
}

/** A single change reported inside a `file_change` item. */
interface CodexFileChange {
  readonly path: string;
  readonly kind: string;
}

/** The slice of a `codex exec --json` item this adapter reads to narrate progress. */
interface CodexItem {
  readonly type: string;
  readonly command?: string;
  readonly exit_code?: number | null;
  readonly changes?: readonly CodexFileChange[];
  readonly message?: string;
  readonly text?: string;
}

/** Token counts carried on a `turn.completed` event. */
interface CodexUsage {
  readonly input_tokens?: number;
  readonly output_tokens?: number;
}

/** The slice of a `codex exec --json` JSONL event this adapter reads. */
interface CodexStreamEvent {
  readonly type: string;
  readonly item?: CodexItem;
  readonly usage?: CodexUsage;
}

/**
 * Normalizes whatever `runProcess`'s returned promise rejects with into a
 * typed failure: already-tagged errors (`WorkerExecutionError` /
 * `WorkerOutputError` / `WorkerTimeoutError` / `PlatformError`) pass through
 * unchanged so `_tag`-based matching upstream still works; the synthesized
 * `signal`-aborted `Error` (untagged) becomes a `WorkerExecutionError` with
 * the same message, since `Effect.tryPromise`'s `catch` must return a typed
 * failure rather than a bare `Error`.
 */
function toWorkerFailure(
  actor: string,
  cause: unknown
): WorkerExecutionError | WorkerOutputError | WorkerTimeoutError | PlatformError.PlatformError {
  if (typeof cause === "object" && cause !== null && "_tag" in cause) {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- narrowed to an already-tagged failure by the `_tag` check above; `runProcess` only ever produces one of these tags (or the untagged `Error` handled below).
    return cause as
      | WorkerExecutionError
      | WorkerOutputError
      | WorkerTimeoutError
      | PlatformError.PlatformError;
  }
  return WorkerExecutionError({
    actor,
    detail: cause instanceof Error ? cause.message : String(cause),
  });
}

type ReportFn = (detail: string, data?: unknown) => void;

const TEXT_REPORT_THROTTLE_MS = 1000;

function truncate(value: string, max: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  return collapsed.length > max ? `${collapsed.slice(0, max)}…` : collapsed;
}

/** Compact token-count formatting, e.g. `14200` -> `14.2k`. */
function formatTokenCount(count: number): string {
  return count < 1000 ? String(count) : `${(count / 1000).toFixed(1)}k`;
}

/**
 * Strips the `<shell> -lc`/`-c` wrapper Codex runs commands through, e.g.
 * `/bin/zsh -lc "bun test"` -> `bun test`.
 */
function formatCommand(raw: string): string {
  const match = /^\S*\/(?:bash|zsh|sh)\s+-\S*c\s+(.*)$/.exec(raw);
  const body = match?.[1] !== undefined ? stripQuotes(match[1]) : raw;
  return truncate(body, 120);
}

function stripQuotes(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  const wrapped = (first === '"' && last === '"') || (first === "'" && last === "'");
  return wrapped ? value.slice(1, -1) : value;
}

type Throttle = { lastTextReportAt: number };

/** Bundles the sink and throttle state threaded through every item handler. */
interface CodexReportContext {
  readonly report: ReportFn;
  readonly throttle: Throttle;
}

function reportCommandExecution(eventType: string, item: CodexItem, ctx: CodexReportContext): void {
  const detail = `tool: bash (${formatCommand(item.command ?? "?")})`;
  if (eventType !== "item.completed") {
    ctx.report(detail, item);
    return;
  }
  ctx.report(`${detail} -> exit ${String(item.exit_code ?? null)}`, item);
}

function reportFileChange(item: CodexItem, ctx: CodexReportContext): void {
  for (const change of item.changes ?? []) {
    ctx.report(`edit: ${change.path} (${change.kind})`, change);
  }
}

function reportTextItem(label: string, text: string, ctx: CodexReportContext): void {
  const now = performance.now();
  if (now - ctx.throttle.lastTextReportAt < TEXT_REPORT_THROTTLE_MS) return;
  ctx.throttle.lastTextReportAt = now;
  ctx.report(`${label}: ${truncate(text, 200)}`, text);
}

function reportTextIfComplete(
  label: string,
  eventType: string,
  item: CodexItem,
  ctx: CodexReportContext
): void {
  if (eventType !== "item.completed" || item.text === undefined) return;
  reportTextItem(label, item.text, ctx);
}

/** Reports token usage from a `turn.completed` event; degrades to no report if fields are absent. */
function reportUsage(usage: CodexUsage, report: ReportFn): void {
  const { input_tokens: inputTokens, output_tokens: outputTokens } = usage;
  if (inputTokens === undefined || outputTokens === undefined) return;
  report(
    `usage: ${formatTokenCount(inputTokens)} in / ${formatTokenCount(outputTokens)} out tokens`,
    usage
  );
}

type ItemHandler = (eventType: string, item: CodexItem, ctx: CodexReportContext) => void;

/** One handler per `item.type` Codex emits; unrecognized types are silently dropped. */
const CODEX_ITEM_HANDLERS: Record<string, ItemHandler> = {
  command_execution: reportCommandExecution,
  file_change: (eventType, item, ctx) => {
    if (eventType === "item.completed") reportFileChange(item, ctx);
  },
  error: (_eventType, item, ctx) =>
    ctx.report(`error: ${truncate(item.message ?? "unknown error", 120)}`, item),
  agent_message: (eventType, item, ctx) => reportTextIfComplete("text", eventType, item, ctx),
  reasoning: (eventType, item, ctx) => reportTextIfComplete("reasoning", eventType, item, ctx),
};

function parseCodexEvent(line: string): CodexStreamEvent | undefined {
  const trimmed = line.trim();
  if (trimmed === "") return undefined;
  try {
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- event shapes are read defensively below
    return JSON.parse(trimmed) as CodexStreamEvent;
  } catch {
    return undefined;
  }
}

function isCodexTurnItemEvent(type: string): type is "item.started" | "item.completed" {
  return type === "item.started" || type === "item.completed";
}

/**
 * Parses one JSONL line from `codex exec --json`, narrating tool/edit/error
 * events (always) and agent text (throttled to ~1 report/second) via
 * `task.report`.
 */
function dispatchCodexEvent(event: CodexStreamEvent, report: ReportFn, throttle: Throttle): void {
  if (event.type === "turn.completed") {
    if (event.usage !== undefined) reportUsage(event.usage, report);
    return;
  }

  if (!isCodexTurnItemEvent(event.type) || event.item === undefined) return;

  const handler = CODEX_ITEM_HANDLERS[event.item.type];
  handler?.(event.type, event.item, { report, throttle });
}

function processCodexLine(line: string, report: ReportFn | undefined, throttle: Throttle): void {
  if (report === undefined) return;

  const event = parseCodexEvent(line);
  if (event === undefined) return;

  dispatchCodexEvent(event, report, throttle);
}

/**
 * Runs a Veyor actor through the local Codex CLI (`codex exec`) with
 * schema-enforced structured output.
 * Based on https://mintlify.wiki/openai/codex/cli/exec
 *
 * @example Direct call
 * ```ts
 * const PlannerImpl = codex(Planner, { model: "gpt-5.6-sol", effort: "xhigh" });
 * ```
 *
 * @example Shared configuration via `preset`
 * ```ts
 * import { preset } from "@veyorhq/core/actors";
 *
 * const planWorker = preset(codex, { model: "gpt-5.6-sol", effort: "xhigh" });
 * const PlannerImpl = planWorker(Planner, { instructions: "..." });
 * ```
 */
export const codex: Worker<CodexOptions> = (<A extends Actor.Any>(
  actor: A,
  options: CodexOptions
): Actor.ImplementationOf<A> => {
  const output = actor.contract.Output;
  const json = getJsonSchema(output);

  return {
    ...actor,
    run(task) {
      // The temporary directory must outlive the spawned `codex` process (its schema file is read
      // at process start, its output file after exit), so its scope wraps the whole flow — spawning
      // included, via `runProcess` called as a Promise-returning boundary from inside this Effect —
      // rather than being handed to `runProcess` itself, whose own scope only covers the process.
      const program = Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;

        yield* Effect.logDebug(`[codex][${options.model}] Creating temporary directory`);
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "veyor-codex-" });
        yield* Effect.logDebug(`[codex][${options.model}] Created temporary directory`);

        const schemaFile = `${directory}/${actor.name}.output.schema.json`;
        const outputFile = `${directory}/${actor.name}.output.json`;

        yield* Effect.logDebug(
          `[codex][${options.model}] Writing output JSON schema to ${schemaFile}`
        );
        // OpenAI strict structured outputs require a plain object root, so union
        // outputs travel enveloped and are unwrapped before validation.
        const enveloped = envelopeJsonSchema(
          json["~standard"].jsonSchema.output({ target: "draft-07" })
        );
        const schemaStr = yield* JsonStringify(enveloped.schema);
        yield* fs.writeFileString(schemaFile, schemaStr);

        const input = yield* JsonStringify(task);
        const prompt = [options.instructions, "Complete the following assignment.", input]
          .filter(Boolean)
          .join("\n\n");

        const args = buildCodexArgs(options, schemaFile, outputFile);
        yield* Effect.logDebug(`[codex][${options.model}] args: ${args.join(" ")}`);
        args.push(prompt);

        // Mutated by the stdout fiber below as `codex exec --json` events arrive; read only after
        // the `Effect.all` join inside `use`, so there is no concurrent access.
        const throttle = { lastTextReportAt: 0 };

        yield* Effect.tryPromise({
          try: () =>
            runProcess({
              actor: actor.name,
              argv: ["codex", ...args] as [string, ...string[]],
              cwd: options.cwd,
              timeoutMs: options.timeoutMs,
              signal: task.signal,
              services: options.services,
              use: (process) =>
                Effect.gen(function* () {
                  const handleLine = (line: string): Effect.Effect<void> =>
                    Effect.sync(() => processCodexLine(line, task.report, throttle));

                  const [, stderr, exitCode] = yield* Effect.all(
                    [
                      process.stdout.pipe(
                        Stream.decodeText,
                        Stream.splitLines,
                        Stream.runForEach(handleLine)
                      ),
                      process.stderr.pipe(Stream.decodeText, Stream.mkString),
                      process.exitCode,
                    ],
                    { concurrency: "unbounded" }
                  );

                  if (exitCode !== ChildProcessSpawner.ExitCode(0)) {
                    return yield* Effect.fail(
                      WorkerExecutionError({ actor: actor.name, exitCode, stderr })
                    );
                  }
                }),
            }),
          catch: (cause: unknown) => toWorkerFailure(actor.name, cause),
        });

        // `runProcess` succeeded — the temp directory (and the output file `codex` wrote into it)
        // is still open, since this scope wraps both the process's lifetime and this read.
        const result = yield* fs.readFileString(outputFile).pipe(
          Effect.flatMap((rawJson) =>
            JsonParse(rawJson).pipe(
              Effect.mapError((cause) =>
                WorkerOutputError({ actor: actor.name, phase: "parse", cause })
              )
            )
          ),
          Effect.flatMap((raw) =>
            Effect.tryPromise({
              try: () => Promise.resolve(output["~standard"].validate(enveloped.unwrap(raw))),
              catch: (cause) => WorkerOutputError({ actor: actor.name, phase: "parse", cause }),
            })
          )
        );

        if (result.issues === undefined) return result.value;
        return yield* Effect.fail(
          WorkerOutputError({ actor: actor.name, phase: "validation", cause: result.issues })
        );
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

      return Effect.runPromise(program, { signal: task.signal });
    },
  };
}) as Worker<CodexOptions>;

function buildCodexArgs(options: CodexOptions, schemaFile: string, outputFile: string): string[] {
  const args = [
    "exec",
    "--full-auto",
    "--json",
    "--color",
    "never",
    "--output-schema",
    schemaFile,
    "--output-last-message",
    outputFile,
    "--sandbox",
    options.sandbox ?? "workspace-write",
    "--model",
    options.model,
  ];

  if (options.effort !== undefined) {
    args.push("-c", `model_reasoning_effort="${options.effort}"`);
  }

  if (options.verbosity !== undefined) {
    args.push("-c", `model_verbosity="${options.verbosity}"`);
  }

  return args;
}

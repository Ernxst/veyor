import * as Data from "effect/Data";

/**
 * Standard failures shared by every worker constructor (`command`, `http`,
 * `poll`, and — from a later wave — the CLI/HTTP agent adapters). Match on
 * `_tag` with `Effect.catchTag` or a `switch` over `error._tag`.
 *
 * These are plain tagged errors (`Data.TaggedError` under the hood), exposed
 * as an `interface` + factory function rather than a `class` export: a class
 * whose heritage clause calls `Data.TaggedError(...)` cannot satisfy this
 * package's `isolatedDeclarations` build (TS9021, "extends clause can't
 * contain an expression"). Construct with a plain call —
 * `WorkerTimeoutError({ ... })` — there is no class to `new`.
 */

class WorkerTimeoutErrorImpl extends Data.TaggedError("WorkerTimeoutError")<{
  readonly actor: string;
  readonly timeoutMs: number;
}> {
  override get message(): string {
    return `Worker "${this.actor}" exceeded its ${this.timeoutMs}ms ceiling.`;
  }
}

/** The worker was killed after exceeding its `timeoutMs` ceiling. */
export interface WorkerTimeoutError extends Error {
  readonly _tag: "WorkerTimeoutError";
  readonly actor: string;
  readonly timeoutMs: number;
}

export function WorkerTimeoutError(args: {
  readonly actor: string;
  readonly timeoutMs: number;
}): WorkerTimeoutError {
  return new WorkerTimeoutErrorImpl(args);
}

class WorkerExecutionErrorImpl extends Data.TaggedError("WorkerExecutionError")<{
  readonly actor: string;
  readonly exitCode?: number | null;
  readonly stderr?: string;
  readonly detail?: string;
}> {
  override get message(): string {
    return this.detail ?? `Worker "${this.actor}" failed.`;
  }
}

/** The worker's underlying process or request failed for real — not a timeout, not a contract mismatch. */
export interface WorkerExecutionError extends Error {
  readonly _tag: "WorkerExecutionError";
  readonly actor: string;
  readonly exitCode?: number | null;
  readonly stderr?: string;
  readonly detail?: string;
}

export function WorkerExecutionError(args: {
  readonly actor: string;
  readonly exitCode?: number | null;
  readonly stderr?: string;
  readonly detail?: string;
}): WorkerExecutionError {
  return new WorkerExecutionErrorImpl(args);
}

class WorkerOutputErrorImpl extends Data.TaggedError("WorkerOutputError")<{
  readonly actor: string;
  readonly phase: "parse" | "validation";
  readonly cause?: unknown;
}> {
  override get message(): string {
    return `Worker "${this.actor}" output failed ${this.phase}.`;
  }
}

/** The worker produced output that couldn't be parsed (`phase: "parse"`) or failed its contract (`phase: "validation"`). */
export interface WorkerOutputError extends Error {
  readonly _tag: "WorkerOutputError";
  readonly actor: string;
  readonly phase: "parse" | "validation";
  readonly cause?: unknown;
}

export function WorkerOutputError(args: {
  readonly actor: string;
  readonly phase: "parse" | "validation";
  readonly cause?: unknown;
}): WorkerOutputError {
  return new WorkerOutputErrorImpl(args);
}

// @effect-diagnostics-next-line nodeBuiltinImport:off -- record/resume persistence is the runtime edge
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { Machine } from "@veyorhq/core";
import { Result } from "effect";
import * as Schema from "effect/Schema";
import { errorMessage } from "./commands/common.ts";
import { UsageError } from "./lift.ts";

/**
 * The NDJSON `--record` format: a header line naming the machine and initial
 * context, then one line per `Machine.RunEvent` with an added `at` epoch-ms
 * field. This module is the sole owner of that format — writer and reader
 * both live here so they can't drift apart.
 */

const HeaderSchema = Schema.Struct({
  type: Schema.Literal("record"),
  machine: Schema.String,
  context: Schema.Unknown,
});

/** Every persisted event carries `at`; tolerate its absence for forward compat. */
const at = Schema.optionalKey(Schema.Finite);

const InvokeEvent = Schema.Struct({
  type: Schema.Literal("invoke"),
  task: Schema.String,
  actor: Schema.String,
  input: Schema.Unknown,
  interactive: Schema.optionalKey(Schema.Literal(true)),
  replayed: Schema.optionalKey(Schema.Literal(true)),
  at,
});

const ActivityEvent = Schema.Struct({
  type: Schema.Literal("activity"),
  task: Schema.String,
  actor: Schema.String,
  detail: Schema.String,
  data: Schema.optionalKey(Schema.Unknown),
  at,
});

const CompleteEvent = Schema.Struct({
  type: Schema.Literal("complete"),
  task: Schema.String,
  actor: Schema.String,
  outcome: Schema.String,
  output: Schema.Unknown,
  durationMs: Schema.Finite,
  replayed: Schema.optionalKey(Schema.Literal(true)),
  at,
});

// The write side serializes `error` through `errorMessage` before it ever
// reaches disk, so on disk it's always a string — narrower than core's
// `unknown`, which still satisfies `Machine.RunEvent`.
const ErrorEvent = Schema.Struct({
  type: Schema.Literal("error"),
  task: Schema.String,
  actor: Schema.String,
  error: Schema.String,
  durationMs: Schema.Finite,
  at,
});

const RetryEvent = Schema.Struct({
  type: Schema.Literal("retry"),
  task: Schema.String,
  attempt: Schema.Finite,
  at,
});

const TransitionEvent = Schema.Struct({
  type: Schema.Literal("transition"),
  from: Schema.String,
  to: Schema.String,
  at,
});

const RecordedEvent = Schema.Union([
  InvokeEvent,
  ActivityEvent,
  CompleteEvent,
  ErrorEvent,
  RetryEvent,
  TransitionEvent,
]);

/**
 * Compile-time lock: if core's `Machine.RunEvent` grows a field or variant
 * this schema doesn't know about, the decoded event no longer structurally
 * matches `Machine.RunEvent` and this identity function fails to compile —
 * breaking the build instead of resume silently accepting or rejecting the
 * wrong shape. `decodeEventLines` below relies on this instead of a cast.
 */
function asRunEvent(event: Schema.Schema.Type<typeof RecordedEvent>): Machine.RunEvent {
  return event;
}

const decodeHeader = Schema.decodeUnknownResult(HeaderSchema);
const decodeEvent = Schema.decodeUnknownResult(RecordedEvent);

/** A RunEvent as one JSON line, with an `at` epoch-ms field and errors serialized to messages. */
export function timestampedEventLine(event: Machine.RunEvent): string {
  const serializable =
    event.type === "error" ? { ...event, error: errorMessage(event.error) } : event;
  const at = performance.timeOrigin + performance.now();
  return JSON.stringify({ ...serializable, at });
}

/**
 * Writes the record header synchronously before the run starts (the decoded
 * context, so a resume needs no other input), then returns an observer that
 * tees each event — appended synchronously, since crash safety is the point
 * of `--record` — while still forwarding to `base`.
 */
export function teeToRecord(
  path: string,
  machine: Machine.Any,
  context: unknown,
  base: (event: Machine.RunEvent) => void
): (event: Machine.RunEvent) => void {
  const header = { type: "record" as const, machine: machine.id, context };
  writeFileSync(path, `${JSON.stringify(header)}\n`);
  return (event) => {
    appendFileSync(path, `${timestampedEventLine(event)}\n`);
    base(event);
  };
}

export interface ParsedRecord {
  readonly machineId: string;
  readonly context: unknown;
  readonly events: readonly Machine.RunEvent[];
}

/** Reads and validates an NDJSON record written by `--record`, for `--resume`. */
export function readRecord(path: string, machine: Machine.Any): ParsedRecord | UsageError {
  try {
    const text = readFileSync(path, "utf8");
    return parseRecord(path, text, machine);
  } catch (error) {
    return new UsageError({ message: `--resume ${path}: ${errorMessage(error)}` });
  }
}

function parseRecord(path: string, text: string, machine: Machine.Any): ParsedRecord | UsageError {
  const lines = text.split("\n").filter((line) => line.trim().length > 0);
  const [headerLine, ...eventLines] = lines;
  if (headerLine === undefined) {
    return new UsageError({ message: `--resume ${path}: empty record file.` });
  }

  const header = decodeHeaderLine(path, headerLine);
  if (Schema.is(UsageError)(header)) return header;
  if (header.machine !== machine.id) {
    return new UsageError({
      message:
        `--resume ${path}: record is for machine "${header.machine}", ` +
        `but this command runs "${machine.id}".`,
    });
  }

  const events = decodeEventLines(path, eventLines);
  if (Schema.is(UsageError)(events)) return events;

  return { machineId: header.machine, context: header.context, events };
}

function decodeHeaderLine(
  path: string,
  line: string
): Schema.Schema.Type<typeof HeaderSchema> | UsageError {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return new UsageError({ message: `--resume ${path}: first line is not a record header.` });
  }
  const result = decodeHeader(parsed);
  if (Result.isFailure(result)) {
    return new UsageError({ message: `--resume ${path}: first line is not a record header.` });
  }
  return result.success;
}

/**
 * Each line is a JSON event; a JSON.parse failure on the LAST non-empty line
 * is tolerated as a mid-append crash (the truncated tail is dropped
 * silently). A parse failure anywhere else, or a line that parses but fails
 * the event schema even at the tail, is corruption and fails the resume.
 */
function decodeEventLines(
  path: string,
  lines: readonly string[]
): readonly Machine.RunEvent[] | UsageError {
  const events: Machine.RunEvent[] = [];
  for (const [index, line] of lines.entries()) {
    const outcome = decodeEventLine(path, line, index, lines.length);
    if (outcome === "truncated") break;
    if (Schema.is(UsageError)(outcome)) return outcome;
    events.push(outcome);
  }
  return events;
}

type LineParse =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: string };

function parseJsonLine(line: string): LineParse {
  try {
    return { ok: true, value: JSON.parse(line) };
  } catch (error) {
    return { ok: false, reason: errorMessage(error) };
  }
}

function decodeEventLine(
  path: string,
  line: string,
  index: number,
  total: number
): Machine.RunEvent | UsageError | "truncated" {
  const lineNumber = index + 2; // header is line 1
  const parsed = parseJsonLine(line);
  if (!parsed.ok) {
    if (index === total - 1) return "truncated";
    return new UsageError({ message: `--resume ${path}: line ${lineNumber}: ${parsed.reason}` });
  }

  const result = decodeEvent(parsed.value);
  if (Result.isFailure(result)) {
    return new UsageError({
      message: `--resume ${path}: line ${lineNumber}: ${result.failure.message}`,
    });
  }
  return asRunEvent(result.success);
}

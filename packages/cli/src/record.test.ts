// @effect-diagnostics-next-line nodeBuiltinImport:off -- fixtures write real files in a temp dir
import { appendFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- fixtures write real files in a temp dir
import { join } from "node:path";
import type { Machine } from "@veyorhq/core";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { UsageError } from "./lift.ts";
import { readRecord, teeToRecord, type ParsedRecord } from "./record.ts";

function fakeMachine(id: string): Machine.Any {
  // readRecord only reads `.id` off the machine; a minimal stand-in avoids
  // pulling in a full blueprint just to name it.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- fixture stands in for a full Machine.Any
  return { id } as Machine.Any;
}

const machine = fakeMachine("widget-factory");

function tempPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "veyor-record-"));
  return join(dir, "run.ndjson");
}

/** Fails the test with the record's message if it isn't a parsed record. */
function asParsedRecord(record: ParsedRecord | UsageError): ParsedRecord {
  if (Schema.is(UsageError)(record)) throw new Error(`expected a ParsedRecord: ${record.message}`);
  return record;
}

/** Fails the test if reading the record didn't fail. */
function asUsageError(record: ParsedRecord | UsageError): UsageError {
  if (!Schema.is(UsageError)(record)) throw new Error("expected a UsageError");
  return record;
}

const invokeEvent: Machine.RunEvent = {
  type: "invoke",
  task: "work",
  actor: "worker",
  input: { budget: 5 },
};

const completeEvent: Machine.RunEvent = {
  type: "complete",
  task: "work",
  actor: "worker",
  outcome: "shipped",
  output: { outcome: "shipped" },
  durationMs: 12,
};

describe("record round-trip", () => {
  it("writes header and events, then reads them back with `at` present", () => {
    const path = tempPath();
    const observer = teeToRecord(path, machine, { budget: 5 }, () => {});
    observer(invokeEvent);
    observer(completeEvent);

    const record = asParsedRecord(readRecord(path, machine));

    expect(record.machineId).toBe("widget-factory");
    expect(record.context).toStrictEqual({ budget: 5 });
    expect(record.events).toHaveLength(2);
    expect(record.events[0]).toMatchObject(invokeEvent);
    expect(record.events[1]).toMatchObject(completeEvent);
    expect(record.events.every(hasNumericAt)).toBe(true);
  });

  it("drops a truncated last line left by a mid-append crash", () => {
    const path = tempPath();
    const observer = teeToRecord(path, machine, { budget: 5 }, () => {});
    observer(invokeEvent);
    appendFileSync(path, '{"type":"complete","task":"work","actor":"wor');

    const record = asParsedRecord(readRecord(path, machine));

    expect(record.events).toHaveLength(1);
    expect(record.events[0]).toMatchObject(invokeEvent);
  });

  it("fails with the line number when a middle line is malformed JSON", () => {
    const path = tempPath();
    writeRawRecord(path, machine.id, [
      '{"type":"invoke","task":"work","actor":"worker","input":{}',
      JSON.stringify({ ...completeEvent, at: 1 }),
    ]);

    const record = asUsageError(readRecord(path, machine));

    expect(record.message).toContain("line 2");
  });

  it("fails on a line that is valid JSON but not a valid event, even at the tail", () => {
    const path = tempPath();
    writeRawRecord(path, machine.id, [JSON.stringify({ type: "complete" })]);

    const record = asUsageError(readRecord(path, machine));

    expect(record.message).toContain("line 2");
  });

  it("reports the exact mismatch message when the record is for a different machine", () => {
    const other = fakeMachine("other-factory");
    const path = tempPath();
    const observer = teeToRecord(path, other, {}, () => {});
    observer(invokeEvent);

    const record = asUsageError(readRecord(path, machine));

    expect(record.message).toBe(
      `--resume ${path}: record is for machine "other-factory", but this command runs "widget-factory".`
    );
  });

  it("fails on an empty record file", () => {
    const path = tempPath();
    writeFileSync(path, "");

    const record = asUsageError(readRecord(path, machine));

    expect(record.message).toBe(`--resume ${path}: empty record file.`);
  });

  it("fails when the first line is not a record header", () => {
    const path = tempPath();
    writeFileSync(path, `${JSON.stringify({ hello: "world" })}\n`);

    const record = asUsageError(readRecord(path, machine));

    expect(record.message).toBe(`--resume ${path}: first line is not a record header.`);
  });
});

function writeRawRecord(path: string, machineId: string, eventLines: readonly string[]): void {
  const header = { type: "record", machine: machineId, context: {} };
  writeFileSync(path, `${[JSON.stringify(header), ...eventLines].join("\n")}\n`);
}

function hasNumericAt(event: Machine.RunEvent): boolean {
  // `at` isn't part of `Machine.RunEvent` — it's the persisted format's
  // addition, read back here through the untyped boundary it crossed.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- reading the record format's own extra field
  return typeof (event as unknown as { readonly at?: unknown }).at === "number";
}

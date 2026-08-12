// @effect-diagnostics asyncFunction:off globalTimers:off
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { schema } from "../lib/schema/effect.ts";
import { actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";
import { command } from "./command.ts";

const Empty = schema(Schema.Struct({}));

const Gate = actor("gate", {
  input: Empty,
  output: schema(
    Schema.Union([
      Schema.Struct({ outcome: Schema.Literal("passed"), stdout: Schema.String }),
      Schema.Struct({ outcome: Schema.Literal("failed"), stderr: Schema.String }),
    ])
  ),
});

function taskInput(
  overrides: Partial<Task.Input<unknown, object>> = {}
): Task.Input<unknown, object> {
  return {
    context: undefined,
    input: {},
    meta: { retryCount: 0 },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("command", () => {
  it("maps a successful process onto the actor's output contract", async () => {
    const echo = command(Gate, {
      command: () => [process.execPath, "-e", "process.stdout.write('hello')"],
      result: (result) => ({ outcome: "passed", stdout: result.stdout }),
    });

    await expect(echo.run(taskInput())).resolves.toStrictEqual({
      outcome: "passed",
      stdout: "hello",
    });
  });

  it("hands a non-zero exit to the mapper instead of rejecting", async () => {
    const gate = command(Gate, {
      command: () => [process.execPath, "-e", "process.stderr.write('boom'); process.exit(1)"],
      result: (result) =>
        result.exitCode === 0
          ? { outcome: "passed", stdout: result.stdout }
          : { outcome: "failed", stderr: result.stderr },
    });

    await expect(gate.run(taskInput())).resolves.toStrictEqual({
      outcome: "failed",
      stderr: "boom",
    });
  });

  it("kills the process and rejects when the timeout ceiling is exceeded", async () => {
    const stalls = command(Gate, {
      command: () => [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
      timeoutMs: 50,
      result: () => ({ outcome: "passed", stdout: "" }),
    });

    await expect(stalls.run(taskInput())).rejects.toThrow(
      'Command actor "gate" exceeded its 50ms ceiling and was killed.'
    );
  });

  it("kills the process and rejects when the task signal aborts", async () => {
    const controller = new AbortController();
    const stalls = command(Gate, {
      command: () => [process.execPath, "-e", "setTimeout(() => {}, 5000)"],
      result: () => ({ outcome: "passed", stdout: "" }),
    });

    const run = stalls.run(taskInput({ signal: controller.signal }));
    // oxlint-disable-next-line vitest-js/no-test-timers -- schedules a real abort mid-flight against a real subprocess
    setTimeout(() => controller.abort(), 20);

    await expect(run).rejects.toThrow('Command actor "gate" was aborted.');
  });

  it("narrates spawn, stderr, and settle lines through task.report", async () => {
    const reports: string[] = [];
    const gate = command(Gate, {
      command: () => [process.execPath, "-e", "process.stderr.write('warning: check this\\n')"],
      result: (result) => ({ outcome: "passed", stdout: result.stdout }),
    });

    await gate.run(taskInput({ report: (detail) => reports.push(detail) }));

    expect(reports[0]).toMatch(/^spawn: /);
    expect(reports).toContainEqual("warning: check this");
    expect(reports.at(-1)).toMatch(/^exit \d+ in \d+ms$/);
  });

  it("fails schema validation when the mapper's output doesn't match the contract", async () => {
    const gate = command(Gate, {
      command: () => [process.execPath, "-e", ""],
      // oxlint-disable-next-line typescript/no-explicit-any typescript/no-unsafe-type-assertion -- deliberately invalid mapper output
      result: () => ({ outcome: "unknown" }) as any,
    });

    await expect(gate.run(taskInput())).rejects.toThrow(
      'The command output for "gate" does not match its schema'
    );
  });
});

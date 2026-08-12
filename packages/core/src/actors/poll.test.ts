// @effect-diagnostics asyncFunction:off globalTimers:off
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { schema } from "../lib/schema/effect.ts";
import { actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";
import { deterministic } from "./deterministic.ts";
import { poll } from "./poll.ts";

const Empty = schema(Schema.Struct({}));

const Check = actor("check", {
  input: Empty,
  output: schema(
    Schema.Union([
      Schema.Struct({ outcome: Schema.Literal("ready"), value: Schema.Finite }),
      Schema.Struct({ outcome: Schema.Literal("pending") }),
      Schema.Struct({ outcome: Schema.Literal("timedOut") }),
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

describe("poll", () => {
  it("returns immediately, without sleeping, when the first attempt satisfies until", async () => {
    const reports: string[] = [];
    let calls = 0;
    const check = poll(
      deterministic(Check, () => {
        calls += 1;
        return { outcome: "ready" as const, value: 1 };
      }),
      { until: (output) => output.outcome === "ready", intervalMs: 5, timeoutMs: 1000 }
    );

    await expect(
      check.run(taskInput({ report: (detail) => reports.push(detail) }))
    ).resolves.toStrictEqual({
      outcome: "ready",
      value: 1,
    });
    expect(calls).toBe(1);
    expect(reports).toStrictEqual([]);
  });

  it("retries until an attempt satisfies until", async () => {
    const reports: string[] = [];
    let calls = 0;
    const check = poll(
      deterministic(Check, () => {
        calls += 1;
        return calls < 3
          ? { outcome: "pending" as const }
          : { outcome: "ready" as const, value: 42 };
      }),
      { until: (output) => output.outcome === "ready", intervalMs: 5, timeoutMs: 1000 }
    );

    await expect(
      check.run(taskInput({ report: (detail) => reports.push(detail) }))
    ).resolves.toStrictEqual({
      outcome: "ready",
      value: 42,
    });
    expect(calls).toBe(3);
    expect(reports).toHaveLength(2);
    expect(reports).toStrictEqual([
      expect.stringMatching(/^not ready; retrying in 5ms \(\d+ms elapsed\)$/),
      expect.stringMatching(/^not ready; retrying in 5ms \(\d+ms elapsed\)$/),
    ]);
  });

  it("resolves the validated onTimeout fallback when the ceiling is exceeded", async () => {
    const check = poll(
      deterministic(Check, () => ({ outcome: "pending" as const })),
      {
        until: (output) => output.outcome === "ready",
        intervalMs: 5,
        timeoutMs: 30,
        onTimeout: () => ({ outcome: "timedOut" as const }),
      }
    );

    await expect(check.run(taskInput())).resolves.toStrictEqual({ outcome: "timedOut" });
  });

  it("rejects naming the actor when the ceiling is exceeded without an onTimeout", async () => {
    const check = poll(
      deterministic(Check, () => ({ outcome: "pending" as const })),
      { until: (output) => output.outcome === "ready", intervalMs: 5, timeoutMs: 30 }
    );

    await expect(check.run(taskInput())).rejects.toThrow(
      'Poll actor "check" did not settle within its 30ms ceiling.'
    );
  });

  it("rejects promptly when the task signal aborts during the interval sleep", async () => {
    const controller = new AbortController();
    const check = poll(
      deterministic(Check, () => ({ outcome: "pending" as const })),
      { until: (output) => output.outcome === "ready", intervalMs: 200, timeoutMs: 5000 }
    );

    const run = check.run(taskInput({ signal: controller.signal }));
    // oxlint-disable-next-line vitest-js/no-test-timers -- schedules a real abort mid-flight against a real sleep
    setTimeout(() => controller.abort(), 20);

    await expect(run).rejects.toThrow('Poll actor "check" was aborted.');
  });

  it("propagates an inner rejection without retrying", async () => {
    let calls = 0;
    const check = poll(
      deterministic(Check, () => {
        calls += 1;
        throw new Error("inner blew up");
      }),
      { until: (output) => output.outcome === "ready", intervalMs: 5, timeoutMs: 1000 }
    );

    await expect(check.run(taskInput())).rejects.toThrow("inner blew up");
    expect(calls).toBe(1);
  });
});

// @effect-diagnostics asyncFunction:off globalDate:off nodeBuiltinImport:off
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { actor, assign, machine, sink, task, transition, type Machine } from "@veyorhq/core";
import { schema } from "@veyorhq/core/schema/effect";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import {
  autoRecordPath,
  buildFloor,
  cappedStations,
  floorTabDir,
  renderLine,
  resolveResumeTarget,
  stateFor,
  stationsOf,
  type FloorPane,
  type FloorRunner,
} from "./floor.ts";
import { UsageError } from "./lift.ts";

const Context = schema(Schema.Struct({}));
const Empty = schema(Schema.Struct({}));
const Output = schema(Schema.Struct({ outcome: Schema.String }));
const Worker = actor("worker", { context: Context, input: Empty, output: Output });

/**
 * A small blueprint whose non-sink tasks are exactly `taskNames`, each
 * chained to the next (and the last to a sink) on outcome "shipped". Built
 * dynamically for varying task counts, so it goes through `machine()` via a
 * loosened signature rather than fighting the tuple-length generics that
 * `machine()`'s real type expects from a literal task list.
 */
function fakeMachine(taskNames: readonly string[] = ["plan", "build"]): Machine.Any {
  const tasks = taskNames.map((name) => task(name, assign(Worker)));
  const transitions = taskNames.map((name, i) =>
    transition(name, taskNames[i + 1] ?? "done", { on: "shipped" })
  );
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test fixture: task count varies per test, so `machine()`'s tuple-length generics can't be satisfied literally
  const looseMachine = machine as (definition: unknown) => Machine.Any;
  return looseMachine({
    id: "floor-test",
    initial: taskNames[0],
    context: Context,
    tasks: [...tasks, sink("done")],
    transitions,
  });
}

function invokeEvent(
  overrides: Partial<Extract<Machine.RunEvent, { type: "invoke" }>> = {}
): Machine.RunEvent {
  return { type: "invoke", task: "plan", actor: "worker", input: {}, ...overrides };
}

const activityEvent: Machine.RunEvent = {
  type: "activity",
  task: "plan",
  actor: "worker",
  detail: "reading",
};
const retryEvent: Machine.RunEvent = { type: "retry", task: "plan", attempt: 2 };
const errorEvent: Machine.RunEvent = {
  type: "error",
  task: "plan",
  actor: "worker",
  error: new Error("boom"),
  durationMs: 12,
};
const transitionEvent: Machine.RunEvent = { type: "transition", from: "plan", to: "build" };

function completeEvent(output: unknown): Machine.RunEvent {
  return {
    type: "complete",
    task: "plan",
    actor: "worker",
    outcome: "shipped",
    output,
    durationMs: 1500,
  };
}

/** The renderer styles lines with ANSI for the pane's terminal; tests assert the readable text. */
function stripAnsi(line: string): string {
  // oxlint-disable-next-line no-control-regex -- deliberately matching ANSI escapes
  return line.replaceAll(/\u001b\[\d+m/g, "");
}

function plain(lines: readonly string[]): readonly string[] {
  return lines.map(stripAnsi);
}

describe("renderLine", () => {
  it("renders an invoke as its actor name, blank-line-led", () => {
    expect(plain(renderLine(invokeEvent()))).toStrictEqual(["\n▸ worker"]);
  });

  it("suffixes a replayed invoke", () => {
    expect(plain(renderLine(invokeEvent({ replayed: true })))).toStrictEqual([
      "\n▸ worker (replayed)",
    ]);
  });

  it("renders activity as a plain indented line", () => {
    expect(renderLine(activityEvent)).toStrictEqual(["  reading"]);
  });

  it("renders a retry", () => {
    expect(plain(renderLine(retryEvent))).toStrictEqual(["  ↻ retry #2"]);
  });

  it("renders an error", () => {
    expect(plain(renderLine(errorEvent))).toStrictEqual(["✗ boom"]);
  });

  it("renders nothing for a transition", () => {
    expect(renderLine(transitionEvent)).toStrictEqual([]);
  });

  it("styles lines with ANSI for the pane's terminal", () => {
    expect(renderLine(completeEvent({ ok: true }))[0]).toContain("[32m");
  });

  it("renders a complete footer with the output as readable fields, outcome elided", () => {
    const lines = plain(
      renderLine(
        completeEvent({
          outcome: "shipped",
          summary: "Wrote the file.",
          artifacts: [{ kind: "file", ref: "haiku.txt" }],
          findings: [],
        })
      )
    );

    expect(lines).toStrictEqual([
      "✓ shipped · 1.5s",
      "  summary: Wrote the file.",
      "  artifacts:",
      "    - kind: file",
      "      ref: haiku.txt",
      "  findings:",
      "    (none)",
    ]);
  });

  it("renders multi-line strings as indented blocks", () => {
    const lines = plain(renderLine(completeEvent({ notes: "one\ntwo" })));

    expect(lines).toStrictEqual(["✓ shipped · 1.5s", "  notes:", "    one", "    two"]);
  });

  it("caps a large complete output at 40 lines with a truncation marker", () => {
    const bigOutput = { items: Array.from({ length: 60 }, (_, i) => `item-${i}`) };
    const lines = plain(renderLine(completeEvent(bigOutput)));

    // 1 footer line + 40 output lines + 1 truncation marker
    expect(lines).toHaveLength(42);
    expect(lines.at(-1)).toBe("  … (truncated, see --record)");
  });
});

describe("stateFor", () => {
  it("reports working on a non-interactive invoke", () => {
    expect(stateFor(invokeEvent())).toBe("working");
  });

  it("reports blocked on an interactive invoke", () => {
    expect(stateFor(invokeEvent({ interactive: true }))).toBe("blocked");
  });

  it("reports working on activity", () => {
    expect(stateFor(activityEvent)).toBe("working");
  });

  it("reports idle on complete", () => {
    expect(stateFor(completeEvent({}))).toBe("idle");
  });

  it("leaves state unchanged on error, retry, and transition", () => {
    expect(stateFor(errorEvent)).toBeUndefined();
    expect(stateFor(retryEvent)).toBeUndefined();
    expect(stateFor(transitionEvent)).toBeUndefined();
  });
});

describe("stationsOf", () => {
  it("lists non-sink tasks in declaration order, excluding sinks", () => {
    expect(stationsOf(fakeMachine(["plan", "build", "review"]))).toStrictEqual([
      "plan",
      "build",
      "review",
    ]);
  });
});

describe("cappedStations", () => {
  it("passes through at or under the cap without warning", () => {
    const warnings: string[] = [];
    const all = Array.from({ length: 8 }, (_, i) => `task-${i}`);

    expect(cappedStations(all, (line) => warnings.push(line))).toStrictEqual(all);
    expect(warnings).toStrictEqual([]);
  });

  it("caps above 8 to the first 8 in declaration order, warning once", () => {
    const warnings: string[] = [];
    const all = Array.from({ length: 10 }, (_, i) => `task-${i}`);
    const result = cappedStations(all, (line) => warnings.push(line));

    expect(result).toStrictEqual(all.slice(0, 8));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("10 stations");
  });
});

describe("path helpers", () => {
  it("scopes floor logs under a sanitized tab id", () => {
    expect(floorTabDir("/repo", "wC:t1")).toBe(join("/repo", ".veyor", "floor", "wC-t1"));
  });

  it("names the auto-record file after the run timestamp", () => {
    expect(autoRecordPath("/repo", "2026-08-13T00:52:10.123Z")).toBe(
      join("/repo", ".veyor", "runs", "2026-08-13T00-52-10-123Z.ndjson")
    );
  });
});

describe("resolveResumeTarget", () => {
  it('passes through any value but the literal "last" unchanged', () => {
    expect(resolveResumeTarget("/repo", "./some/record.ndjson")).toBe("./some/record.ndjson");
  });

  it("fails with a UsageError when .veyor/runs doesn't exist", () => {
    const cwd = mkdtempSync(join(tmpdir(), "veyor-floor-resume-"));

    expect(usageErrorMessage(resolveResumeTarget(cwd, "last"))).toContain("no records found");
  });

  it("fails with a UsageError when .veyor/runs is empty", () => {
    const cwd = mkdtempSync(join(tmpdir(), "veyor-floor-resume-"));
    mkdirSync(runsDir(cwd), { recursive: true });

    expect(usageErrorMessage(resolveResumeTarget(cwd, "last"))).toContain("no records found");
  });

  it("resolves to the most recently modified .ndjson file", () => {
    const cwd = mkdtempSync(join(tmpdir(), "veyor-floor-resume-"));
    const dir = runsDir(cwd);
    mkdirSync(dir, { recursive: true });
    const older = join(dir, "2026-08-01T00-00-00-000Z.ndjson");
    const newer = join(dir, "2026-08-12T00-00-00-000Z.ndjson");
    writeFileSync(older, "{}\n");
    writeFileSync(newer, "{}\n");
    utimesSync(older, new Date("2026-08-01"), new Date("2026-08-01"));
    utimesSync(newer, new Date("2026-08-12"), new Date("2026-08-12"));

    expect(resolveResumeTarget(cwd, "last")).toBe(newer);
  });
});

function runsDir(cwd: string): string {
  return join(cwd, ".veyor", "runs");
}

/** Asserts `result` is a `UsageError` and returns its message, for a single-expression `expect(...)`. */
function usageErrorMessage(result: string | UsageError): string {
  return Schema.is(UsageError)(result) ? result.message : `expected a UsageError, got ${result}`;
}

describe("buildFloor", () => {
  function tempCwd(): string {
    return mkdtempSync(join(tmpdir(), "veyor-floor-build-"));
  }

  interface RecordedRunner extends FloorRunner {
    readonly calls: string[];
  }

  function fakeRunner(
    overrides: Partial<FloorRunner> = {},
    existing: readonly FloorPane[] = []
  ): RecordedRunner {
    const calls: string[] = [];
    let paneCounter = 0;
    return {
      calls,
      listPanes: async (tabId) => {
        calls.push(`listPanes(${tabId})`);
        return overrides.listPanes === undefined ? existing : overrides.listPanes(tabId);
      },
      split: async (targetPaneId, direction) => {
        calls.push(`split(${targetPaneId},${direction})`);
        if (overrides.split !== undefined) return overrides.split(targetPaneId, direction);
        paneCounter += 1;
        return `pane-${paneCounter}`;
      },
      start: async (paneId, command) => {
        calls.push(`start(${paneId})`);
        return overrides.start === undefined ? true : overrides.start(paneId, command);
      },
      rename: async (paneId, label) => {
        calls.push(`rename(${paneId},${label})`);
        return overrides.rename === undefined ? true : overrides.rename(paneId, label);
      },
      reportAgent: async (paneId, agent, state, seq) => {
        calls.push(`report(${paneId},${agent},${state},${seq})`);
        return overrides.reportAgent === undefined
          ? true
          : overrides.reportAgent(paneId, agent, state, seq);
      },
    };
  }

  it("splits one pane per non-sink task: first right off the caller's pane, the rest down the chain", async () => {
    const runner = fakeRunner();
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan", "build"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: () => {},
    });

    expect(floor).toBeDefined();
    expect(runner.calls).toContain("split(wC:p1,right)");
    expect(runner.calls).toContain("split(pane-1,down)");
    expect(runner.calls).toContain("rename(pane-1,plan)");
    expect(runner.calls).toContain("rename(pane-2,build)");
  });

  it("creates each station's logfile under .veyor/floor/<sanitized tab id>/", async () => {
    const runner = fakeRunner();
    const cwd = tempCwd();
    await buildFloor({
      machine: fakeMachine(["plan"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: () => {},
    });

    const logPath = join(cwd, ".veyor", "floor", "wC-t1", "plan.log");

    expect(existsSync(logPath)).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain("── run 2026-08-13T00:00:00.000Z ──");
  });

  it("reuses an existing pane whose label matches the task name instead of splitting", async () => {
    const runner = fakeRunner({}, [{ paneId: "existing-plan", label: "plan" }]);
    const cwd = tempCwd();
    await buildFloor({
      machine: fakeMachine(["plan"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: () => {},
    });

    expect(runner.calls.some((c) => c.startsWith("split("))).toBe(false);
    expect(runner.calls.some((c) => c.startsWith("rename("))).toBe(false);
  });

  it("fans a station's events into its own log, leaving other stations untouched", async () => {
    const runner = fakeRunner();
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan", "build"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: () => {},
    });

    expect(floor).toBeDefined();

    floor?.observe(invokeEvent({ task: "plan", actor: "worker" }));
    floor?.observe(activityEvent);

    const planLog = readFileSync(join(cwd, ".veyor", "floor", "wC-t1", "plan.log"), "utf8");
    const buildLog = readFileSync(join(cwd, ".veyor", "floor", "wC-t1", "build.log"), "utf8");

    expect(planLog).toContain("▸ worker");
    expect(planLog).toContain("reading");
    expect(buildLog).not.toContain("▸ worker");
  });

  it("reports the working→blocked→idle sequence across a retry-escalated invocation, then idle again on settle without a duplicate report", async () => {
    const runner = fakeRunner();
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: () => {},
    });

    expect(floor).toBeDefined();

    floor?.observe(invokeEvent({ task: "plan", actor: "worker" }));
    floor?.observe({ type: "error", task: "plan", actor: "worker", error: "boom", durationMs: 5 });
    floor?.observe({ type: "retry", task: "plan", attempt: 1 });
    floor?.observe(invokeEvent({ task: "plan", actor: "human", interactive: true }));
    floor?.observe(completeEvent({ ok: true }));
    floor?.settle();

    const reports = runner.calls.filter((c) => c.startsWith("report(pane-1,plan,"));

    expect(reports).toStrictEqual([
      "report(pane-1,plan,working,1)",
      "report(pane-1,plan,blocked,2)",
      "report(pane-1,plan,idle,3)",
    ]);
  });

  it("disables the whole floor view silently when a split fails", async () => {
    const runner = fakeRunner({ split: async () => undefined });
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: () => {},
    });

    expect(floor).toBeUndefined();
  });

  it("caps stations above 8 and reports it through warn", async () => {
    const warnings: string[] = [];
    const runner = fakeRunner();
    const cwd = tempCwd();
    const names = Array.from({ length: 9 }, (_, i) => `task-${i}`);
    const floor = await buildFloor({
      machine: fakeMachine(names),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "grid",
      warn: (line) => warnings.push(line),
    });

    expect(floor).toBeDefined();
    expect(warnings).toHaveLength(1);
    expect(runner.calls.filter((c) => c.startsWith("split("))).toHaveLength(8);
  });

  it("line mode: splits a single companion pane every station narrates into, headers carrying the station", async () => {
    const runner = fakeRunner();
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan", "build"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "line",
      warn: () => {},
    });

    expect(floor).toBeDefined();
    expect(runner.calls.filter((c) => c.startsWith("split("))).toStrictEqual([
      "split(wC:p1,right)",
    ]);
    expect(runner.calls).toContain("rename(pane-1,line)");

    floor?.observe(invokeEvent({ task: "plan", actor: "planner" }));
    floor?.observe(invokeEvent({ task: "build", actor: "builder" }));

    const lineLog = readFileSync(join(cwd, ".veyor", "floor", "wC-t1", "line.log"), "utf8");

    expect(lineLog).toContain("▸ plan · planner");
    expect(lineLog).toContain("▸ build · builder");
  });

  it("line mode: reports the current station as the pane's agent, deduped, and settles once", async () => {
    const runner = fakeRunner();
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan", "build"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "line",
      warn: () => {},
    });

    floor?.observe(invokeEvent({ task: "plan", actor: "planner" }));
    floor?.observe(activityEvent);
    floor?.observe(invokeEvent({ task: "build", actor: "builder" }));
    floor?.settle();

    expect(runner.calls.filter((c) => c.startsWith("report("))).toStrictEqual([
      "report(pane-1,plan,working,1)",
      "report(pane-1,build,working,2)",
      "report(pane-1,line,idle,3)",
    ]);
  });

  it("line mode: reuses an existing pane labeled line instead of splitting", async () => {
    const runner = fakeRunner({}, [{ paneId: "existing-line", label: "line" }]);
    const cwd = tempCwd();
    const floor = await buildFloor({
      machine: fakeMachine(["plan"]),
      cwd,
      timestamp: "2026-08-13T00:00:00.000Z",
      tabId: "wC:t1",
      runner,
      ownPaneId: "wC:p1",
      mode: "line",
      warn: () => {},
    });

    expect(floor).toBeDefined();
    expect(runner.calls.some((c) => c.startsWith("split("))).toBe(false);
  });
});

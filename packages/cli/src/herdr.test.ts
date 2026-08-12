// @effect-diagnostics-next-line nodeBuiltinImport:off -- fixtures write a real socket file in a temp dir
import { mkdtempSync } from "node:fs";
// @effect-diagnostics asyncFunction:off globalTimers:off newPromise:off globalDate:off processEnv:off
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off -- socket path lives in a temp dir
import { join } from "node:path";
import type { Machine } from "@veyorhq/core";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { herdrReporter } from "./herdr.ts";

interface ReceivedReport {
  readonly id: string;
  readonly method: string;
  readonly params: {
    readonly pane_id: string;
    readonly source: string;
    readonly agent: string;
    readonly state: string;
    readonly seq: number;
  };
}

function parseReport(line: string): ReceivedReport {
  const parsed: unknown = JSON.parse(line);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test fixture parsing its own fixture protocol
  return parsed as ReceivedReport;
}

function socketPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "veyor-herdr-"));
  return join(dir, "herdr.sock");
}

interface FakeHerdr {
  readonly server: Server;
  readonly reports: () => readonly ReceivedReport[];
  /** Resolves once at least `count` reports have arrived; relies on the test's own timeout as the safety net. */
  readonly waitForReports: (count: number) => Promise<void>;
}

/** A minimal stand-in for herdr's socket server: replies `{"result":{"type":"ok"}}` to every line, then stays open. */
function startFakeHerdr(path: string): FakeHerdr {
  const reports: ReceivedReport[] = [];
  let pending: { readonly count: number; readonly resolve: () => void } | undefined;

  const server = createServer((socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines.filter((entry) => entry.trim().length > 0)) {
        const report = parseReport(line);
        reports.push(report);
        socket.write(`${JSON.stringify({ id: report.id, result: { type: "ok" } })}\n`);
      }
      if (pending !== undefined && reports.length >= pending.count) {
        pending.resolve();
        pending = undefined;
      }
    });
  });
  server.listen(path);

  return {
    server,
    reports: () => reports,
    waitForReports: (count) => {
      if (reports.length >= count) return Promise.resolve();
      const { promise, resolve } = Promise.withResolvers<void>();
      pending = { count, resolve };
      return promise;
    },
  };
}

const invokeEvent = (interactive?: true): Machine.RunEvent =>
  interactive === undefined
    ? { type: "invoke", task: "work", actor: "worker", input: {} }
    : { type: "invoke", task: "ask", actor: "human", input: {}, interactive };

const activityEvent: Machine.RunEvent = {
  type: "activity",
  task: "work",
  actor: "worker",
  detail: "checking files",
};

describe("herdrReporter", () => {
  const originalEnv = { ...process.env };
  let server: Server | undefined;

  beforeEach(() => {
    delete process.env.HERDR_PANE_ID;
    delete process.env.HERDR_SOCKET_PATH;
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    server?.close();
    server = undefined;
  });

  it("returns undefined when the herdr env vars aren't set", () => {
    expect(herdrReporter()).toBeUndefined();
  });

  it("returns undefined when only one of the two env vars is set", () => {
    process.env.HERDR_PANE_ID = "wC:p5";

    expect(herdrReporter()).toBeUndefined();
  });

  it("reports an initial working state, transitions to blocked and back, then idle on settle", async () => {
    const path = socketPath();
    const herdr = startFakeHerdr(path);
    server = herdr.server;
    process.env.HERDR_PANE_ID = "wC:p5";
    process.env.HERDR_SOCKET_PATH = path;

    const reporter = herdrReporter();

    expect(reporter).toBeDefined();

    reporter?.observe(invokeEvent(true));
    reporter?.observe(activityEvent);
    reporter?.settle();
    await herdr.waitForReports(4);

    expect(herdr.reports()).toStrictEqual([
      idReport(1, "working"),
      idReport(2, "blocked"),
      idReport(3, "working"),
      idReport(4, "idle"),
    ]);
  });

  it("dedupes consecutive reports of the same state", async () => {
    const path = socketPath();
    const herdr = startFakeHerdr(path);
    server = herdr.server;
    process.env.HERDR_PANE_ID = "wC:p5";
    process.env.HERDR_SOCKET_PATH = path;

    const reporter = herdrReporter();
    reporter?.observe(invokeEvent()); // working, same as the initial report on construction
    reporter?.observe(activityEvent); // still working
    reporter?.settle();
    await herdr.waitForReports(2); // working (deduped), then idle

    expect(herdr.reports()).toStrictEqual([idReport(1, "working"), idReport(2, "idle")]);
  });

  it("never throws and doesn't block the run when no herdr server is listening", () => {
    process.env.HERDR_PANE_ID = "wC:p5";
    process.env.HERDR_SOCKET_PATH = join(
      mkdtempSync(join(tmpdir(), "veyor-herdr-")),
      "absent.sock"
    );

    const reporter = herdrReporter();

    expect(() => {
      reporter?.observe(invokeEvent(true));
      reporter?.observe(activityEvent);
      reporter?.settle();
    }).not.toThrow();
  });
});

function idReport(seq: number, state: string): ReceivedReport {
  return {
    id: `veyor-${seq}`,
    method: "pane.report_agent",
    params: { pane_id: "wC:p5", source: "veyor-cli", agent: "veyor", state, seq },
  };
}

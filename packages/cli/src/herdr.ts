import { createConnection } from "node:net";
import type { Machine } from "@veyorhq/core";

/**
 * Native herdr pane status reporting for `veyor run`. herdr injects
 * `HERDR_PANE_ID` and `HERDR_SOCKET_PATH` into every pane it manages; when
 * both are set, a run reports its own progress over herdr's unix socket
 * (`pane.report_agent`) instead of relying on screen-scraped detection. A
 * missing or misbehaving herdr must never affect the run: every failure
 * path here is swallowed silently, with no stderr noise either.
 */

type HerdrState = "idle" | "working" | "blocked";

const REPORT_TIMEOUT_MS = 500;

export interface HerdrReporter {
  /** Reports the state implied by a run event, deduped against the last state sent. */
  readonly observe: (event: Machine.RunEvent) => void;
  /** Reports the run has settled — call once, on both the success and failure paths. */
  readonly settle: () => void;
}

/**
 * Builds a reporter tied to the pane's herdr socket, or `undefined` when
 * this process isn't running inside a herdr pane. Sends an initial
 * "working" report as soon as it's built, matching a run that starts
 * immediately after.
 */
export function herdrReporter(): HerdrReporter | undefined {
  // @effect-diagnostics-next-line processEnv:off -- herdr's pane env is the runtime edge this reporter reads
  const paneId = process.env.HERDR_PANE_ID;
  // @effect-diagnostics-next-line processEnv:off -- herdr's pane env is the runtime edge this reporter reads
  const socketPath = process.env.HERDR_SOCKET_PATH;
  if (paneId === undefined || socketPath === undefined) return undefined;

  let lastReported: HerdrState | undefined;
  let seq = 0;

  const report = (state: HerdrState): void => {
    if (state === lastReported) return;
    lastReported = state;
    seq += 1;
    sendReport(socketPath, paneId, state, seq);
  };

  report("working");

  return {
    observe: (event) => report(stateOf(event)),
    settle: () => report("idle"),
  };
}

function stateOf(event: Machine.RunEvent): HerdrState {
  return event.type === "invoke" && event.interactive === true ? "blocked" : "working";
}

/** Opens a fresh connection, writes one report line, and closes — herdr may not keep the socket open across reports. */
function sendReport(socketPath: string, paneId: string, state: HerdrState, seq: number): void {
  try {
    const socket = createConnection(socketPath);
    let settled = false;

    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.removeAllListeners();
      socket.destroy();
    };

    // @effect-diagnostics-next-line globalTimers:off -- bounds a single fire-and-forget report; cleared on finish
    const timer = setTimeout(finish, REPORT_TIMEOUT_MS);

    socket.on("error", finish);
    socket.on("data", finish);
    socket.on("connect", () => {
      const line = JSON.stringify({
        id: `veyor-${seq}`,
        method: "pane.report_agent",
        params: { pane_id: paneId, source: "veyor-cli", agent: "veyor", state, seq },
      });
      socket.write(`${line}\n`, (error) => {
        if (error !== undefined && error !== null) finish();
      });
    });
  } catch {
    // A missing/hiccuping herdr must never affect the run.
  }
}

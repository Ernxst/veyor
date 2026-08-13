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

export interface HerdrEnv {
  readonly paneId: string;
  readonly socketPath: string;
}

/**
 * Reads herdr's pane env, or `undefined` when this process isn't running
 * inside a herdr pane. Shared by every herdr integration in this package
 * (the run-level reporter, the floor view) so they all gate on the exact
 * same two vars.
 */
export function herdrEnv(): HerdrEnv | undefined {
  // @effect-diagnostics-next-line processEnv:off -- herdr's pane env is the runtime edge every herdr integration reads
  const paneId = process.env.HERDR_PANE_ID;
  // @effect-diagnostics-next-line processEnv:off -- herdr's pane env is the runtime edge every herdr integration reads
  const socketPath = process.env.HERDR_SOCKET_PATH;
  if (paneId === undefined || socketPath === undefined) return undefined;
  return { paneId, socketPath };
}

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
  const env = herdrEnv();
  if (env === undefined) return undefined;

  let lastReported: HerdrState | undefined;
  let seq = 0;

  const report = (state: HerdrState): void => {
    if (state === lastReported) return;
    lastReported = state;
    seq += 1;
    void sendHerdrRequest(env.socketPath, `veyor-${seq}`, "pane.report_agent", {
      pane_id: env.paneId,
      source: "veyor-cli",
      agent: "veyor",
      state,
      seq,
    });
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

/** Reads `result` off a parsed JSON-RPC reply without asserting its shape. */
function resultOf(parsed: unknown): unknown {
  if (typeof parsed !== "object" || parsed === null) return undefined;
  return (parsed as { readonly result?: unknown }).result;
}

/**
 * Opens a fresh connection to herdr's socket, writes one JSON-RPC request
 * line, and closes — herdr may not keep the socket open across calls, and
 * every request here is its own connection. Resolves with the response's
 * `result` field, or `undefined` on any failure (missing socket, timeout,
 * malformed reply): a missing/hiccuping herdr must never throw or block the
 * caller, so this never rejects.
 */
export function sendHerdrRequest(
  socketPath: string,
  id: string,
  method: string,
  params: unknown
): Promise<unknown> {
  // @effect-diagnostics-next-line newPromise:off -- bridges node:net's callback API for a fire-and-forget socket call
  return new Promise((resolve) => {
    try {
      const socket = createConnection(socketPath);
      let settled = false;
      let buffer = "";

      const finish = (value: unknown): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.destroy();
        resolve(value);
      };

      // @effect-diagnostics-next-line globalTimers:off -- bounds a single request; cleared on finish
      const timer = setTimeout(() => finish(undefined), REPORT_TIMEOUT_MS);

      socket.on("error", () => finish(undefined));
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const newline = buffer.indexOf("\n");
        if (newline === -1) return;
        try {
          const parsed: unknown = JSON.parse(buffer.slice(0, newline));
          finish(resultOf(parsed));
        } catch {
          finish(undefined);
        }
      });
      socket.on("connect", () => {
        const line = JSON.stringify({ id, method, params });
        socket.write(`${line}\n`, (error) => {
          if (error !== undefined && error !== null) finish(undefined);
        });
      });
    } catch {
      resolve(undefined);
    }
  });
}

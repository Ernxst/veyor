// @effect-diagnostics asyncFunction:off globalDate:off nodeBuiltinImport:off processEnv:off preferSchemaOverJson:off
import { appendFileSync, closeSync, mkdirSync, openSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { isSink, type Machine } from "@veyorhq/core";
import { errorMessage } from "./commands/common.ts";
import { herdrEnv, sendHerdrRequest, type HerdrEnv } from "./herdr.ts";
import { UsageError } from "./lift.ts";

/**
 * The floor view: one herdr pane per station (non-sink task), each tailing
 * that station's own narration log — a workspace you can read directly,
 * not just a status line. Panes and their logs are scoped to the herdr
 * *tab* `veyor run` executes in, not to a single run: a station's pane and
 * logfile are reused across repeated runs in the same tab (discovered by
 * pane label, never persisted), so re-running accumulates history in a
 * stable grid instead of spawning a fresh workspace every time.
 *
 * Gated on the herdr pane env (`herdr.ts`'s `herdrEnv`, plus `HERDR_TAB_ID`
 * — see `floorEnv`) and, unlike the run-level reporter, on the calling
 * terminal actually being one a human can look at. Just as forgiving as the
 * reporter: any herdr failure — a socket that isn't there, a split that
 * fails partway — disables the whole floor view silently. The run itself
 * never depends on it.
 */

export type FloorPaneState = "idle" | "working" | "blocked";

export interface FloorEnv extends HerdrEnv {
  readonly tabId: string;
}

/**
 * The floor view's env gate: herdr's pane env plus `HERDR_TAB_ID` (also
 * injected by herdr into every pane it manages), needed to scope pane
 * discovery to the current tab. `undefined` when any of the three is
 * missing. Callers still need to check the terminal is a TTY and that
 * `--json`/`--no-herdr` weren't passed — see docs/herdr.md.
 */
export function floorEnv(): FloorEnv | undefined {
  const base = herdrEnv();
  if (base === undefined) return undefined;
  const tabId = process.env.HERDR_TAB_ID;
  if (tabId === undefined) return undefined;
  return { ...base, tabId };
}

/**
 * Above this many non-sink tasks, panes get noisy rather than useful.
 * Ideally the cap would keep only tasks that actually narrate — but
 * whether an assignment calls `report()` is a runtime fact of its worker,
 * not something the static blueprint exposes, so this keeps the first
 * `MAX_STATIONS` tasks in declaration order instead. Documented in
 * docs/herdr.md; revisit if core ever tags assignments as narrating.
 */
const MAX_STATIONS = 8;

const REPORT_SOURCE = "veyor-floor";

export interface FloorPane {
  readonly paneId: string;
  readonly label: string | undefined;
}

export interface FloorRunner {
  /** Panes currently in `tabId`, for reuse-by-label discovery. */
  readonly listPanes: (tabId: string) => Promise<readonly FloorPane[]>;
  /** Splits a new pane off `targetPaneId`; resolves the new pane id, or `undefined` on failure. */
  readonly split: (
    targetPaneId: string,
    direction: "right" | "down"
  ) => Promise<string | undefined>;
  /** Starts a long-running foreground command in a pane (used to launch `tail -F`). */
  readonly start: (paneId: string, command: string) => Promise<boolean>;
  readonly rename: (paneId: string, label: string) => Promise<boolean>;
  readonly reportAgent: (
    paneId: string,
    agent: string,
    state: FloorPaneState,
    seq: number
  ) => Promise<boolean>;
}

/**
 * The production runner: every call goes straight over herdr's socket. The
 * probe (see docs/herdr.md) confirmed `pane.split` accepts an explicit
 * `target_pane_id`, `pane.send_input` reliably starts a foreground
 * `tail -F` in a fresh pane, and `pane.list` reports each pane's `tab_id`
 * and `label` — so nothing here needs to shell out to the `herdr` binary.
 */
export function socketFloorRunner(env: HerdrEnv): FloorRunner {
  const ids = { count: 0 };
  const req = (method: string, params: unknown): Promise<unknown> => {
    ids.count += 1;
    return sendHerdrRequest(env.socketPath, `veyor-floor-${ids.count}`, method, params);
  };

  return {
    listPanes: async (tabId) => panesOf(await req("pane.list", {}), tabId),
    split: async (targetPaneId, direction) =>
      paneIdOf(await req("pane.split", { target_pane_id: targetPaneId, direction, focus: false })),
    start: async (paneId, command) =>
      (await req("pane.send_input", { pane_id: paneId, text: command, keys: ["enter"] })) !==
      undefined,
    rename: async (paneId, label) =>
      (await req("pane.rename", { pane_id: paneId, label })) !== undefined,
    reportAgent: async (paneId, agent, state, seq) =>
      (await req("pane.report_agent", {
        pane_id: paneId,
        source: REPORT_SOURCE,
        agent,
        state,
        seq,
      })) !== undefined,
  };
}

function paneIdOf(result: unknown): string | undefined {
  if (typeof result !== "object" || result === null) return undefined;
  const pane = (result as { readonly pane?: unknown }).pane;
  if (typeof pane !== "object" || pane === null) return undefined;
  const paneId = (pane as { readonly pane_id?: unknown }).pane_id;
  return typeof paneId === "string" ? paneId : undefined;
}

interface RawPane {
  readonly pane_id: string;
  readonly tab_id: unknown;
  readonly label: unknown;
}

function isRawPane(item: unknown): item is RawPane {
  return (
    typeof item === "object" &&
    item !== null &&
    typeof (item as { pane_id?: unknown }).pane_id === "string"
  );
}

function rawPanesOf(result: unknown): readonly RawPane[] {
  if (typeof result !== "object" || result === null) return [];
  const panes = (result as { readonly panes?: unknown }).panes;
  return Array.isArray(panes) ? panes.filter(isRawPane) : [];
}

function panesOf(result: unknown, tabId: string): readonly FloorPane[] {
  return rawPanesOf(result)
    .filter((pane) => pane.tab_id === tabId)
    .map((pane) => ({
      paneId: pane.pane_id,
      label: typeof pane.label === "string" ? pane.label : undefined,
    }));
}

/** The non-sink task names a machine declares, in declaration order — one candidate station per name. */
export function stationsOf(machine: Machine.Any): readonly string[] {
  return machine.tasks.filter((t) => !isSink(t)).map((t) => t.name);
}

/**
 * Applies the >8-station cap, reporting it through `warn` exactly once when
 * it bites. Declaration order stands in for "narrating tasks" — see
 * `MAX_STATIONS`'s doc comment.
 */
export function cappedStations(
  all: readonly string[],
  warn: (line: string) => void
): readonly string[] {
  if (all.length <= MAX_STATIONS) return all;
  warn(
    `floor: ${all.length} stations exceeds the ${MAX_STATIONS}-pane cap; ` +
      `showing the first ${MAX_STATIONS} (declaration order) — pass --no-herdr to disable the floor view`
  );
  return all.slice(0, MAX_STATIONS);
}

/** An ISO stamp usable both as a record filename and inside a log separator line. */
export function runTimestamp(now: Date = new Date()): string {
  return now.toISOString();
}

/** A run timestamp made filesystem-safe: `2026-08-13T00:52:10.123Z` -> `2026-08-13T00-52-10-123Z`. */
function filenameSafe(timestamp: string): string {
  return timestamp.replaceAll(/[:.]/g, "-");
}

/** A herdr tab id (`"wC:t1"`) made filesystem-safe for use as a directory name. */
function sanitizeTabId(tabId: string): string {
  return tabId.replaceAll(/[^a-zA-Z0-9_-]/g, "-");
}

export function floorTabDir(cwd: string, tabId: string): string {
  return join(cwd, ".veyor", "floor", sanitizeTabId(tabId));
}

/** `.veyor/runs/<timestamp>.ndjson` — where the floor view auto-records when `--record` wasn't passed. */
export function autoRecordPath(cwd: string, timestamp: string): string {
  return join(cwd, ".veyor", "runs", `${filenameSafe(timestamp)}.ndjson`);
}

/** Creates the parent directory of a record path (`--record` may name a path whose directory doesn't exist yet). */
export function ensureRecordDir(recordPath: string): void {
  mkdirSync(dirname(recordPath), { recursive: true });
}

/**
 * Resolves `--resume`'s argument: any value but the literal `"last"` passes
 * through unchanged; `"last"` resolves to the most recently modified
 * `.ndjson` file in `.veyor/runs/`, or a `UsageError` when that directory
 * is absent or empty.
 */
export function resolveResumeTarget(cwd: string, value: string): string | UsageError {
  if (value !== "last") return value;

  const dir = join(cwd, ".veyor", "runs");
  let entries: readonly string[];
  try {
    entries = readdirSync(dir).filter((name) => name.endsWith(".ndjson"));
  } catch {
    return new UsageError({ message: `--resume last: no records found (${dir} doesn't exist).` });
  }
  if (entries.length === 0) {
    return new UsageError({ message: `--resume last: no records found in ${dir}.` });
  }

  const newest = entries
    .map((name) => ({ name, mtimeMs: statSync(join(dir, name)).mtimeMs }))
    .reduce((a, b) => (b.mtimeMs > a.mtimeMs ? b : a));
  return join(dir, newest.name);
}

export interface FloorView {
  /** Fans a run event into its station's log and pane state; feed every event the run observer sees. */
  readonly observe: (event: Machine.RunEvent) => void;
  /** Reports every station pane idle — call once, on both the success and failure paths. */
  readonly settle: () => void;
}

export interface FloorOptions {
  readonly machine: Machine.Any;
  readonly cwd: string;
  /** This run's timestamp (`runTimestamp()`); stamps each station log's separator line. */
  readonly timestamp: string;
  readonly tabId: string;
  readonly runner: FloorRunner;
  readonly ownPaneId: string;
  readonly warn: (line: string) => void;
}

/**
 * Builds the floor view for the current tab. For each station: reuses an
 * existing pane in `tabId` whose label matches the task name, or splits a
 * fresh one off `ownPaneId` (the first split right, every following one
 * down from the station before it — a plain deterministic stack, not a
 * pretty layout) and starts it tailing its logfile. Either way, appends a
 * separator line to the log marking where this run's narration begins.
 * Resolves `undefined` on any setup failure — a bad split, an unreachable
 * socket — per this module's silent-disable policy; already-created panes
 * are left in place rather than unwound, since they're harmless and herdr
 * panes are cheap.
 */
export async function buildFloor(options: FloorOptions): Promise<FloorView | undefined> {
  try {
    return await buildFloorUnsafe(options);
  } catch {
    return undefined;
  }
}

async function buildFloorUnsafe(options: FloorOptions): Promise<FloorView | undefined> {
  const { machine, cwd, timestamp, tabId, runner, ownPaneId, warn } = options;
  const stations = cappedStations(stationsOf(machine), warn);
  if (stations.length === 0) return undefined;

  const logDir = floorTabDir(cwd, tabId);
  mkdirSync(logDir, { recursive: true });
  const existingByLabel = await labelIndex(runner, tabId);

  const panes = new Map<string, StationPane>();
  let previousPaneId = ownPaneId;

  for (const [index, task] of stations.entries()) {
    const pane = await resolveStationPane({
      runner,
      task,
      logDir,
      timestamp,
      targetPaneId: previousPaneId,
      direction: directionOf(index),
      existingPaneId: existingByLabel.get(task),
    });
    if (pane === undefined) return undefined;

    panes.set(task, pane);
    previousPaneId = pane.paneId;
  }

  return floorViewOf(panes, runner);
}

/** The first station splits right off the caller's own pane; every following one splits down from the last. */
function directionOf(stationIndex: number): "right" | "down" {
  return stationIndex === 0 ? "right" : "down";
}

function floorViewOf(panes: ReadonlyMap<string, StationPane>, runner: FloorRunner): FloorView {
  return {
    observe: (event) => observeEvent(event, panes, runner),
    settle: () => settleAll(panes, runner),
  };
}

function settleAll(panes: ReadonlyMap<string, StationPane>, runner: FloorRunner): void {
  for (const pane of panes.values()) report(pane, runner, "idle");
}

/** The pane id of every existing pane in `tabId`, keyed by label — the reuse-by-label index. */
async function labelIndex(
  runner: FloorRunner,
  tabId: string
): Promise<ReadonlyMap<string, string>> {
  const panes = await runner.listPanes(tabId);
  const labeled = panes.filter(
    (pane): pane is FloorPane & { readonly label: string } => pane.label !== undefined
  );
  return new Map(labeled.map((pane) => [pane.label, pane.paneId]));
}

interface ResolveStationPaneInput {
  readonly runner: FloorRunner;
  readonly task: string;
  readonly logDir: string;
  readonly timestamp: string;
  readonly targetPaneId: string;
  readonly direction: "right" | "down";
  readonly existingPaneId: string | undefined;
}

/**
 * A station's pane, reused by label or freshly split, with its logfile
 * created (never truncated — history accumulates across runs) and stamped
 * with this run's separator line.
 */
async function resolveStationPane(
  input: ResolveStationPaneInput
): Promise<StationPane | undefined> {
  const { runner, task, logDir, timestamp, targetPaneId, direction, existingPaneId } = input;
  const logPath = join(logDir, `${task}.log`);
  closeSync(openSync(logPath, "a"));

  const paneId =
    existingPaneId ?? (await createStationPane({ runner, targetPaneId, direction, task, logPath }));
  if (paneId === undefined) return undefined;

  appendFileSync(logPath, `\n── run ${timestamp} ──\n`);
  return { paneId, task, logPath, lastState: undefined, seq: 0 };
}

interface CreateStationPaneInput {
  readonly runner: FloorRunner;
  readonly targetPaneId: string;
  readonly direction: "right" | "down";
  readonly task: string;
  readonly logPath: string;
}

/** Splits a fresh pane for a station with no existing labeled pane in this tab, and starts it tailing `logPath`. */
async function createStationPane(input: CreateStationPaneInput): Promise<string | undefined> {
  const { runner, targetPaneId, direction, task, logPath } = input;
  const paneId = await runner.split(targetPaneId, direction);
  if (paneId === undefined) return undefined;

  const started = await runner.start(paneId, `tail -n +1 -F ${shellQuote(logPath)}`);
  const renamed = await runner.rename(paneId, task);
  return started && renamed ? paneId : undefined;
}

interface StationPane {
  readonly paneId: string;
  readonly task: string;
  readonly logPath: string;
  lastState: FloorPaneState | undefined;
  seq: number;
}

/** The per-pane state each event type implies; `undefined` leaves the pane's state unchanged. */
const STATE_FOR: {
  readonly [T in Machine.RunEvent["type"]]: (
    event: Extract<Machine.RunEvent, { type: T }>
  ) => FloorPaneState | undefined;
} = {
  invoke: (event) => (event.interactive === true ? "blocked" : "working"),
  activity: () => "working",
  complete: () => "idle",
  error: () => undefined,
  retry: () => undefined,
  transition: () => undefined,
};

/** The per-pane state one run event implies; exported so the renderer's pure logic is directly testable. */
export function stateFor(event: Machine.RunEvent): FloorPaneState | undefined {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminated dispatch, mirrors core's observer.ts
  return (STATE_FOR[event.type] as (event: Machine.RunEvent) => FloorPaneState | undefined)(event);
}

function taskOf(event: Machine.RunEvent): string | undefined {
  return "task" in event ? event.task : undefined;
}

function observeEvent(
  event: Machine.RunEvent,
  panes: ReadonlyMap<string, StationPane>,
  runner: FloorRunner
): void {
  const task = taskOf(event);
  if (task === undefined) return;
  const pane = panes.get(task);
  if (pane === undefined) return;

  const lines = renderLine(event);
  if (lines.length > 0) appendFileSync(pane.logPath, `${lines.join("\n")}\n`);

  const state = stateFor(event);
  if (state !== undefined) report(pane, runner, state);
}

function report(pane: StationPane, runner: FloorRunner, state: FloorPaneState): void {
  if (state === pane.lastState) return;
  pane.lastState = state;
  pane.seq += 1;
  void runner.reportAgent(pane.paneId, pane.task, state, pane.seq);
}

const OUTPUT_LINE_CAP = 40;

/**
 * Ambitious per-station narration for a dedicated pane: no task·actor
 * prefixes (the pane's label already carries identity), a blank line
 * separating invocations, and a `complete` footer with the station's
 * pretty-printed structured output — the pane's product.
 */
const RENDER_LINE: {
  readonly [T in Machine.RunEvent["type"]]: (
    event: Extract<Machine.RunEvent, { type: T }>
  ) => readonly string[];
} = {
  invoke: (event) => [`\n▸ ${event.actor}${event.replayed === true ? " (replayed)" : ""}`],
  activity: (event) => [`  ${event.detail}`],
  retry: (event) => [`  ↻ retry #${event.attempt}`],
  complete: (event) => completeLines(event),
  error: (event) => [`✗ ${errorMessage(event.error)}`],
  transition: () => [],
};

/** One station log's worth of lines for a single run event; exported so the renderer's pure logic is directly testable. */
export function renderLine(event: Machine.RunEvent): readonly string[] {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminated dispatch, mirrors core's observer.ts
  return (RENDER_LINE[event.type] as (event: Machine.RunEvent) => readonly string[])(event);
}

function completeLines(event: Extract<Machine.RunEvent, { type: "complete" }>): readonly string[] {
  const duration = `${(event.durationMs / 1000).toFixed(1)}s`;
  const lines = [`✓ ${event.outcome} · ${duration}`];
  // JSON.stringify's lib types claim `string`, but a value of `unknown` output
  // that's `undefined`/a function/a symbol makes it actually return `undefined`.
  const pretty: string | undefined = JSON.stringify(event.output, null, 2);
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- see above; a real runtime case, not dead code
  if (pretty === undefined) return lines;

  const outputLines = pretty.split("\n").map((line) => `  ${line}`);
  if (outputLines.length <= OUTPUT_LINE_CAP) return [...lines, ...outputLines];

  return [...lines, ...outputLines.slice(0, OUTPUT_LINE_CAP), "  … (truncated, see --record)"];
}

/** Wraps `text` in single quotes for a POSIX shell, escaping embedded single quotes. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

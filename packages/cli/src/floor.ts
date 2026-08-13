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

/**
 * How the floor composes itself inside the tab. `"line"` — the default —
 * splits a single companion pane that follows the whole run, every station's
 * narration in one readable column (the right call on small screens, where a
 * grid's panes are too short to read). `"grid"` splits one pane per station,
 * a standing workspace for screens with room. `"off"` disables the floor
 * entirely while keeping the run-level state reporter.
 */
export type FloorMode = "line" | "grid" | "off";

/** The label (and log name) of the single companion pane in `"line"` mode. */
const LINE_PANE = "line";

export interface FloorOptions {
  readonly machine: Machine.Any;
  readonly cwd: string;
  /** This run's timestamp (`runTimestamp()`); stamps each station log's separator line. */
  readonly timestamp: string;
  readonly tabId: string;
  readonly runner: FloorRunner;
  readonly ownPaneId: string;
  /** `"line"` or `"grid"` — `"off"` never reaches `buildFloor`; the caller gates it. */
  readonly mode: Exclude<FloorMode, "off">;
  readonly warn: (line: string) => void;
}

/**
 * Builds the floor view for the current tab. In `"grid"` mode, each station
 * gets its own pane: reused when a pane in `tabId` already carries the task
 * name as its label, or freshly split off `ownPaneId` (the first split
 * right, every following one down from the station before it — a plain
 * deterministic stack, not a pretty layout) and started tailing its logfile.
 * In `"line"` mode a single companion pane (labeled `"line"`) is resolved
 * the same way and every station narrates into it. Either way, appends a
 * separator line to each log marking where this run's narration begins.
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
  const { machine, cwd, tabId, runner, mode } = options;
  const stations = stationsOf(machine);
  if (stations.length === 0) return undefined;

  const logDir = floorTabDir(cwd, tabId);
  mkdirSync(logDir, { recursive: true });
  const existingByLabel = await labelIndex(runner, tabId);

  return mode === "line"
    ? lineFloor(options, stations, logDir, existingByLabel)
    : gridFloor(options, stations, logDir, existingByLabel);
}

/** The single companion pane every station narrates into. */
async function lineFloor(
  options: FloorOptions,
  stations: readonly string[],
  logDir: string,
  existingByLabel: ReadonlyMap<string, string>
): Promise<FloorView | undefined> {
  const pane = await resolveStationPane({
    runner: options.runner,
    task: LINE_PANE,
    logDir,
    timestamp: options.timestamp,
    targetPaneId: options.ownPaneId,
    direction: "right",
    existingPaneId: existingByLabel.get(LINE_PANE),
  });
  if (pane === undefined) return undefined;
  return floorViewOf(new Map(stations.map((task) => [task, pane])), options.runner, true);
}

/** One pane per station, capped, stacked deterministically off the caller's pane. */
async function gridFloor(
  options: FloorOptions,
  allStations: readonly string[],
  logDir: string,
  existingByLabel: ReadonlyMap<string, string>
): Promise<FloorView | undefined> {
  const stations = cappedStations(allStations, options.warn);
  const panes = new Map<string, StationPane>();
  let previousPaneId = options.ownPaneId;

  for (const [index, task] of stations.entries()) {
    const pane = await resolveStationPane({
      runner: options.runner,
      task,
      logDir,
      timestamp: options.timestamp,
      targetPaneId: previousPaneId,
      direction: directionOf(index),
      existingPaneId: existingByLabel.get(task),
    });
    if (pane === undefined) return undefined;

    panes.set(task, pane);
    previousPaneId = pane.paneId;
  }

  return floorViewOf(panes, options.runner, false);
}

/** The first station splits right off the caller's own pane; every following one splits down from the last. */
function directionOf(stationIndex: number): "right" | "down" {
  return stationIndex === 0 ? "right" : "down";
}

function floorViewOf(
  panes: ReadonlyMap<string, StationPane>,
  runner: FloorRunner,
  withStation: boolean
): FloorView {
  return {
    observe: (event) => observeEvent(event, panes, runner, withStation),
    settle: () => settleAll(panes, runner),
  };
}

function settleAll(panes: ReadonlyMap<string, StationPane>, runner: FloorRunner): void {
  // In line mode every station maps to the one companion pane — settle each pane once.
  for (const pane of new Set(panes.values())) report(pane, runner, pane.label, "idle");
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

  appendFileSync(logPath, `\n${runSeparator(timestamp)}\n`);
  return { paneId, label: task, logPath, lastKey: undefined, seq: 0 };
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
  readonly label: string;
  readonly logPath: string;
  /** The last `agent:state` pair reported, for dedupe — the agent varies per event in line mode. */
  lastKey: string | undefined;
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
  runner: FloorRunner,
  withStation: boolean
): void {
  const task = taskOf(event);
  if (task === undefined) return;
  const pane = panes.get(task);
  if (pane === undefined) return;

  const lines = renderLine(event, withStation);
  if (lines.length > 0) appendFileSync(pane.logPath, `${lines.join("\n")}\n`);

  const state = stateFor(event);
  if (state !== undefined) report(pane, runner, task, state);
}

/** Reports `agent`/`state` on a pane's herdr status, deduped against the last pair sent. */
function report(
  pane: StationPane,
  runner: FloorRunner,
  agent: string,
  state: FloorPaneState
): void {
  const key = `${agent}:${state}`;
  if (key === pane.lastKey) return;
  pane.lastKey = key;
  pane.seq += 1;
  void runner.reportAgent(pane.paneId, agent, state, pane.seq);
}

const OUTPUT_LINE_CAP = 40;

/**
 * The floor logs are written for exactly one consumer — a `tail -F` running
 * inside a herdr pane, which is a real terminal — so lines carry ANSI
 * styling for depth: bold actor headers, green/red outcomes, dim
 * chrome (durations, separators, truncation markers), cyan field labels.
 */
const CSI = "\u001b[";

function paint(code: string, text: string): string {
  return `${CSI}${code}m${text}${CSI}0m`;
}

const dim = (text: string): string => paint("2", text);
const bold = (text: string): string => paint("1", text);
const green = (text: string): string => paint("32", text);
const red = (text: string): string => paint("31", text);
const yellow = (text: string): string => paint("33", text);
const cyan = (text: string): string => paint("36", text);

/** The separator line stamped into a station log at the start of each run. */
function runSeparator(timestamp: string): string {
  return dim(`── run ${timestamp} ──`);
}

/**
 * Ambitious per-station narration for a dedicated pane: no task·actor
 * prefixes (the pane's label already carries identity), a blank line
 * separating invocations, and a `complete` footer with the station's
 * structured output rendered as readable fields — the pane's product —
 * rather than raw JSON.
 */
const RENDER_LINE: {
  readonly [T in Machine.RunEvent["type"]]: (
    event: Extract<Machine.RunEvent, { type: T }>
  ) => readonly string[];
} = {
  invoke: () => [],
  activity: (event) => [`  ${event.detail}`],
  retry: (event) => [`  ${yellow(`↻ retry #${event.attempt}`)}`],
  complete: (event) => completeLines(event),
  error: (event) => [red(`✗ ${errorMessage(event.error)}`)],
  transition: () => [],
};

/**
 * One station log's worth of lines for a single run event; exported so the
 * renderer's pure logic is directly testable. `withStation` prefixes invoke
 * headers with the station name — the line pane hosts every station, so its
 * headers carry the identity a dedicated pane gets from its label.
 */
export function renderLine(event: Machine.RunEvent, withStation = false): readonly string[] {
  if (event.type === "invoke") {
    const identity = withStation ? `▸ ${event.task} · ${event.actor}` : `▸ ${event.actor}`;
    return [`\n${bold(identity)}${event.replayed === true ? dim(" (replayed)") : ""}`];
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- discriminated dispatch, mirrors core's observer.ts
  return (RENDER_LINE[event.type] as (event: Machine.RunEvent) => readonly string[])(event);
}

function completeLines(event: Extract<Machine.RunEvent, { type: "complete" }>): readonly string[] {
  const header = `${green(`✓ ${event.outcome}`)} ${dim(`· ${(event.durationMs / 1000).toFixed(1)}s`)}`;
  const body = outputBody(event.output);
  if (body.length <= OUTPUT_LINE_CAP) return [header, ...body];

  return [header, ...body.slice(0, OUTPUT_LINE_CAP), `  ${dim("… (truncated, see --record)")}`];
}

/**
 * A station output's field lines. The `outcome` field is dropped — the ✓
 * header already carries it — and the rest renders as `key: value` fields,
 * arrays as bullets, nested records indented: the shape a human reads, not
 * the JSON the machine validated.
 */
function outputBody(output: unknown): readonly string[] {
  if (output === undefined) return [];
  if (isRecord(output)) {
    const { outcome: _outcome, ...rest } = output;
    return renderRecord(rest, "  ");
  }
  return renderValue(output, "  ");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function renderValue(value: unknown, indent: string): readonly string[] {
  if (Array.isArray(value)) return renderArray(value, indent);
  if (isRecord(value)) return renderRecord(value, indent);
  return inlineText(value)
    .split("\n")
    .map((line) => `${indent}${line}`);
}

function renderRecord(value: Record<string, unknown>, indent: string): readonly string[] {
  return Object.entries(value).flatMap(([key, item]) => renderField(key, item, indent));
}

function renderField(key: string, item: unknown, indent: string): readonly string[] {
  const label = `${indent}${cyan(`${key}:`)}`;
  if (isInline(item)) return [`${label} ${inlineText(item)}`];
  return [label, ...renderValue(item, `${indent}  `)];
}

function renderArray(items: readonly unknown[], indent: string): readonly string[] {
  if (items.length === 0) return [`${indent}${dim("(none)")}`];
  return items.flatMap((item) => bulleted(item, indent));
}

function bulleted(item: unknown, indent: string): readonly string[] {
  const [first = "", ...rest] = isInline(item) ? [inlineText(item)] : renderValue(item, "");
  return [`${indent}- ${first}`, ...rest.map((line) => `${indent}  ${line}`)];
}

/** A value that fits after its label on one line: any non-container without a newline. */
function isInline(item: unknown): boolean {
  if (typeof item === "string") return !item.includes("\n");
  return !Array.isArray(item) && !isRecord(item);
}

function inlineText(item: unknown): string {
  if (typeof item === "string") return item;
  // JSON.stringify's lib types claim `string`, but `undefined`/functions/symbols make it return `undefined`.
  // oxlint-disable-next-line typescript/no-unnecessary-condition -- see above; a real runtime case, not dead code
  return JSON.stringify(item) ?? String(item);
}

/** Wraps `text` in single quotes for a POSIX shell, escaping embedded single quotes. */
function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

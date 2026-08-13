# Running Veyor inside herdr

[herdr](https://herdr.dev) is a terminal workspace manager for coding
agents: panes per agent, a sidebar showing working/blocked/done, session
persistence.

`veyor run` reports its own pane status to herdr natively — zero setup.
Every pane herdr manages carries `HERDR_PANE_ID` and `HERDR_SOCKET_PATH` in
its environment; when both are present, `veyor run` opens herdr's unix
socket and calls `pane.report_agent` as the run progresses, so the sidebar
tracks the run directly instead of guessing from the screen:

| herdr state | when veyor reports it                                                                              |
| ----------- | -------------------------------------------------------------------------------------------------- |
| working     | the run starts, and on every non-interactive event (invoke, activity, complete, retry, transition) |
| blocked     | a `prompt()` station invokes — the run is waiting on a human at the terminal                       |
| idle        | the run settles, on both success and failure                                                       |

Nothing to install: just run `veyor run` inside a herdr pane —

```sh
herdr agent start veyor --env HERDR_AGENT=veyor -- veyor run "task" --assembly llm
```

A run outside a herdr pane (missing env vars) or a herdr socket that isn't
listening behaves identically either way — the reporter is a fire-and-forget
side channel, and any failure to reach it is silent.

Only `veyor run` reports; `veyor simulate` and `veyor inspect` don't touch
the socket.

## Floor view

Beyond pane status, a `veyor run` launched inside herdr can build out a
whole workspace: one pane per station (non-sink task), each tailing that
station's own narration — invocations, activity, retries, and its final
structured output — live, as the run produces it. Your own pane stays the
orchestrator: header/footer, heartbeat, and anywhere a `prompt()` station
needs your input.

```sh
herdr agent start veyor --env HERDR_AGENT=veyor -- veyor run "task" --assembly llm
```

That's the same launch line as plain pane reporting — the floor view is
automatic, not a separate opt-in.

### Modes: line (default), grid, off

`--floor` picks the composition. The default, **`line`**, splits a single
companion pane (labeled `line`, log `line.log`) that follows the whole
run — every station's narration in one readable column, invoke headers
carrying the station name (`▸ implement · luna`). On a small screen this
is the difference between one readable pane and a grid of unreadable
slivers. The pane's herdr agent status tracks the _current_ station: its
agent name is the station working right now, `blocked` when a `prompt()`
station waits on you.

**`--floor grid`** is the standing workspace: one pane per station,
described in the rest of this section — the right call when the screen
has room and you want to dip into stations independently.

**`--floor off`** builds no panes at all while keeping the run-level
status reporter.

### Activation gate

The floor view is stricter than pane-status reporting. It only builds when
**all** of these hold:

- herdr's pane env is present (`HERDR_PANE_ID`, `HERDR_SOCKET_PATH`, and
  `HERDR_TAB_ID` — herdr injects all three into every pane it manages);
- the process's stderr is an actual terminal (`isTTY`) — a floor view
  nobody can look at (piped output, a non-interactive embedder) is just
  clutter;
- `--json` wasn't passed;
- `--no-herdr` wasn't passed.

The run-level pane-status reporter above has none of these extra
conditions — it stays active on herdr's pane env alone, TTY or not,
`--json` or not, since it's an invisible side channel rather than
something rendered for a human to read. `--no-herdr` disables both.

### One workspace per tab, not per run

Station panes and logs are scoped to the herdr **tab** the run executes in,
not to a single run. Each station's logfile lives at
`.veyor/floor/<tab id>/<task>.log` in the working directory; each pane is
labeled with its task name. Re-running `veyor run` in the same tab reuses
the same panes — discovered by matching each pane's label, never tracked
on disk — and appends to the same logs behind a separator line
(`── run <timestamp> ──`), so the workspace accumulates history across
runs instead of spawning a fresh grid every time. A resumed run
(`--resume`) appends its replayed events the same as any other run.

In grid mode, panes are laid out deterministically, not prettily: the
first station splits right off your own pane, and each following station
splits down from the station before it, building a vertical stack. Above
8 non-sink tasks the cap kicks in — panes are built for only the first 8
(in declaration order), and a single orchestrator stderr line names the
count and points at `--no-herdr`. Line mode has no cap — it's one pane
regardless of station count.

### Stopping, and what survives

**Ctrl-C in your own pane is the graceful stop** — it's where the run
process lives. Station panes are independent `tail -F` processes, though:
closing veyor's process does **not** tear the floor view down. The panes
stay open, still tailing; the logs stay on disk. That's deliberate — the
workspace is the run's inspectable record, not a throwaway view.

Because of that, launch veyor from a shell inside its own pane rather than
as the pane's sole command — when the run finishes (or you Ctrl-C it) you
land back at a prompt in the same pane instead of a dead one, ready to
either re-run (shell history) or resume.

A future `veyor floor` command to rebuild a workspace from an already
populated `.veyor/floor/<tab id>/` (after panes were closed, or in a fresh
tab) is planned but not implemented yet.

### Auto-record and resume

While the floor view is active and `--record` wasn't passed, the run
auto-records to `.veyor/runs/<timestamp>.ndjson` (the same NDJSON format
`--record` writes) — one stderr line at the start names the file. If the
run doesn't reach a sink (it fails), a resume hint prints on stderr:

```
resume: veyor run --resume last ...
```

(`--resume <path> ...` instead, when the record was an explicit `--record`
rather than the auto-record.) `--resume` also accepts the literal value
`last`, which resolves to the most recently modified `.ndjson` file in
`.veyor/runs/` — so the hint above is directly copy-pasteable without
hunting for the timestamped filename.

## Reference: the screen-detection manifest

Before native reporting, `integrations/herdr/veyor.toml` took the other
approach: a screen-detection manifest mapping Veyor's terminal vocabulary
(event glyphs, the `> ` prompt readline, the `■ ... in ...` settle footer)
onto herdr's agent states, evaluated against herdr's own detection engine.
It's kept as a reference and fallback — for herdr versions or embedding
contexts where the socket isn't available — but native reporting supersedes
it for veyor >= the release that shipped this doc.

The manifest is validated (`integrations/herdr/verify.sh` evaluates its
rules against the fixture buffers in `integrations/herdr/fixtures/` via
`herdr agent explain --file`; all five states classify correctly) but
inert: herdr 0.7.4 only loads agent-detection overrides for ids in its
known catalog, so the `veyor` id is ignored until herdr accepts custom ids
(or a veyor manifest lands in its catalog at `herdr.dev/agent-detection`).
If you still want it — e.g. targeting an older veyor — install it the same
way as before:

```sh
cp integrations/herdr/veyor.toml ~/.config/herdr/agent-detection/veyor.toml
```

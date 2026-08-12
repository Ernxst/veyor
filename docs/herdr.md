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

# Running Veyor inside herdr

[herdr](https://herdr.dev) is a terminal workspace manager for coding
agents: panes per agent, a sidebar showing working/blocked/done, session
persistence. `veyor run` needs nothing special to _run_ in a herdr pane —
narration streams to the terminal and `prompt()` stations read from a real
TTY, so "waiting on the human" is a terminal waiting for input.

`integrations/herdr/veyor.toml` adds the rich part: a screen-detection
manifest mapping Veyor's terminal vocabulary onto herdr's agent states —

| herdr state | Veyor evidence                                                                                                                  |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| working     | event glyphs (`▸` invoke, `·` activity, `✓`/`→`/`↻`), the `still running (…)` heartbeat, the `▶` run header                     |
| blocked     | a `prompt()` readline (`> ` as the last line, with `accept or reject?` / `continue or abandon?` / a `1)` options list above it) |
| idle        | the `■ <sink> in <duration>` settle footer                                                                                      |

## Install

```sh
cp integrations/herdr/veyor.toml ~/.config/herdr/agent-detection/veyor.toml
herdr agent start veyor --env HERDR_AGENT=veyor -- veyor run "task" --assembly llm
```

## Current limitation

herdr 0.7.4 only loads agent-detection overrides for ids in its known
catalog, so the `veyor` id is ignored until herdr accepts custom ids (or a
veyor manifest lands in its catalog at `herdr.dev/agent-detection`). The
rules themselves are verified: `integrations/herdr/verify.sh` evaluates
them against the fixture buffers in `integrations/herdr/fixtures/` via
`herdr agent explain --file` (inside a config sandbox, borrowing a catalog
id for evaluation only) — all five states classify correctly. When custom
ids work, the manifest is ready as-is; upstreaming it to herdr's catalog is
the other route and the file is exactly what that contribution needs.

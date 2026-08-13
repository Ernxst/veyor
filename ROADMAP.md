# Roadmap

Ordered intent, not promises. Scope is forced by what the delivery
factory needs (see `CONTEXT.md`).

## In flight

- **herdr floor view** — one standing pane per station in a herdr tab,
  tab-scoped logs and pane reuse, per-station renderer, auto-record +
  `--resume last`, gated to interactive terminals. (`docs/herdr.md`)

## Next

- **State-model review** (`docs/state-model.md`) — gates the next core
  cycle. Then, in order: scene record + meters (deletes the most
  consumer code), transition payloads, input/context split, backlog
  subpath (`@veyorhq/core/backlog` + per-vendor `ItemFields`).
- **Release cut** — the entire unreleased batch (three new actors,
  Worker/preset grammar, adapter unification, subprocess substrate,
  herdr) ships as one version.
- **First run in anger** — the first production factory against a real
  repository. Watch: the cheap implementer rungs' structured-output
  failure and escalation rates, and whether the brief tames replan cost.
- **Effect v4 RC migration** — v4 entered RC (2026-08-13); move the
  exact-pinned betas to the RC line, then widen ranges at stable and
  retire the "betas break between betas" caution.

## Later

- **Outcome-coverage validator** — construction-time "every emittable
  outcome has a route" check (accepted in principle; explicitly not an
  ergonomics fix).
- **`veyor floor`** — rebuild a closed floor from existing tab logs.
- **`@veyorhq/opentui`** — schema-derived interactive prompt forms (the
  CLI already derives flags from the same JSON schema; forms are the
  same move at another surface).
- **`factory()` — a machine as an actor** — machine-invoking-machine,
  framed as a worker constructor. Needs the state-model design first.
- **`@veyorhq/pi`** — a pi worker constructor driving the pi agent
  harness CLI, joining the adapter family on the shared subprocess
  substrate (`Worker<PiOptions>`, shared errors, `timeoutMs`).
- **`poll()` consumers** — CI-wait / deploy-wait stations once a real
  factory demands them (the combinator is shipped).
- **Run profiles** — named arg bundles in `veyor.config` +
  `--save-profile` ("profile", not "preset" — preset means workers).
- **Static blueprint rendering** — `veyor inspect --open`/`--html`;
  the live view is a coloring pass over it.
- **Usage and cost rollup** — workers already narrate token/cost usage;
  aggregate it per run and per station (a natural meter once the state
  model lands), surfaced in the run footer and `simulate` output.
- **Calibrate verification cadence from run history** — the risk-budget
  weights (`riskPoints`, verify threshold) are ordering priors today;
  fit them to observed verify-failure rates once real run records
  accumulate.
- **Trusted publishing (OIDC)** — retire the npm token.
- **Replay limitation** — cross-assignment retry escalation diverges on
  replay; revisit with the meters/payload work.

## Someday / speculative

- herdr catalog upstream (nicety — native reporting already covers
  consumers).
- `http()`-backed stations, `mcp()` workers — on first consumer.
- Parallel stations — concurrent independent stations on one line
  (today's machine is sequential by design; the floor view, record
  format, and meters were all shaped to survive this arriving).
- A proper documentation site.
- Dogfooding: a Veyor factory delivering Veyor — only after real
  deliveries elsewhere.
- Agent-harness embedding — Veyor as a native capability of an agent
  harness (today's harness CLIs are Veyor's workers; this inverts it).
  Do not build speculatively.

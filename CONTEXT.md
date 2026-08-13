# Context

Orientation and decision ledger — the _why_ behind the code, for anyone
(human or agent) picking up work here. Deeper design lives in `docs/`;
this file records what was decided and what it would take to reopen it.

## What Veyor is for

Veyor exists to define factories that autonomously deliver real
software — the validation target is a heavily-spec'd project with a
deterministic quality gate. Scope decisions are forced by what a real
delivery factory needs — never by library completeness. Dogfooding Veyor
on Veyor comes later, deliberately, after a factory has delivered real
backlog items elsewhere.

## Architecture principles

- **The blueprint is data.** `machine()` builds a frozen, validated
  description; the compiler runs it, `inspect` draws it, `simulate`
  explores it, the record replays it. Every feature must keep the
  description a value, not a process.
- **The API grammar** (`docs/api-grammar.md`) binds all public surface:
  factory functions returning frozen data, identity-positional +
  options-record signatures, no fluent/OOP, stable slot vocabulary,
  extension by wrapping, inference-only call sites. `impl.run` is the one
  sanctioned method.
- **Judgment vs policy**: model-backed actors only where judgment exists;
  mechanical steps are `deterministic()`/`command()`. Quality is a graph
  property (unconditional review), loops are bounded, exhaustion is
  evidence routed to triage.
- **Effect is internal.** Promises at the boundary, Standard Schema at
  contract seams; internally Effect is _the_ runtime model — one,
  coherent, no hand-rolled lifecycle machinery beside it.
- **One-shot run contract.** `veyor run` is a function: args in, result
  JSON on stdout, exit code, done. Agent callers and scripts depend on
  it; no feature may turn the CLI into a resident host process.
- **Vocabulary earns its place.** A combinator ships when the docs teach
  a pattern core cannot express. Speculative vocabulary waits for a
  consumer.

## Decisions (and what would reopen them)

| Decision                                             | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Reopens if                                                                                                          |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Actors return Promises, not Effects                  | The actor is the extension point; a plain async function is the shallowest contract. Effect stays a provider detail.                                                                                                                                                                                                                                                                                                                                                         | A second genuine consumer of Effect-shaped actors appears (e.g. core-level structured concurrency).                 |
| Explicit transitions; wildcard routing rejected      | Routing must be readable per station; wildcards make edges non-local. The missing-route risk is better served by a construction-time outcome-coverage validator (acceptable, unbuilt).                                                                                                                                                                                                                                                                                       | Never, likely.                                                                                                      |
| Context stays named `context`                        | `state` collides with the state-machine node concept (XState made the same call). Post-purification context is genuinely "circumstances a station works within".                                                                                                                                                                                                                                                                                                             | The purified context still reads wrong; then the candidate is factory-native (`traveler`/`workpiece`), not `state`. |
| State model: input / context / meters / payload      | Context was a bag holding four kinds of state with different writers. Design in `docs/state-model.md` (awaiting review).                                                                                                                                                                                                                                                                                                                                                     | —                                                                                                                   |
| No implicit built-in meters                          | Everything declared; core ships prefab meter _values_ (`retries`). Undeclared meter reads are type errors.                                                                                                                                                                                                                                                                                                                                                                   | —                                                                                                                   |
| Backlog ships in core as a subpath                   | The dependency-ordered work queue is delivery-factory infrastructure, not one factory's domain. Subpath (like `./actors`), never a separate package; per-vendor `ItemFields` fragments mirror the schema adapters.                                                                                                                                                                                                                                                           | —                                                                                                                   |
| TUI retired                                          | The herdr floor view supersedes it; herdr supplies persistence/attach/notifications a TUI would rebuild worse.                                                                                                                                                                                                                                                                                                                                                               | A need appears that genuinely cannot be a herdr pane.                                                               |
| herdr: native socket reporting, not screen manifests | herdr ignores manifest overrides for non-catalog ids (probed conclusively); `pane.report_agent` accepts custom agents and is the authoritative tier. Manifest kept as reference (`integrations/herdr/`).                                                                                                                                                                                                                                                                     | herdr honors custom manifest ids (then the manifest is a fallback for old veyor versions).                          |
| Floor view is scenery, not UI                        | Veyor ships zero UI code: splits requested from herdr, text tailed by plain `tail`, states over the socket. Panes/logs are tab-scoped and survive veyor's exit. Persistent-REPL input rejected — the launching shell is the persistent input. Renderer principle: the one-stream view compresses because everything competes for one reader's attention; a dedicated pane renders maximal detail because attention is opt-in. Events are written once, rendered per surface. |
| Floor defaults to one line pane, not the grid        | On a 13" screen the 8-pane grid renders unreadable slivers; the default is a single companion pane following the current station (`--floor line`), with the grid opt-in (`--floor grid`) for screens with room and `--floor off` to disable.                                                                                                                                                                                                                                 | —                                                                                                                   |
| Cross-vendor review in the example roster            | Reviewers on Claude, implementers on Codex — independent judgment by construction. Reviewers/verifiers also never receive the planner's `brief` (worldview independence).                                                                                                                                                                                                                                                                                                    | —                                                                                                                   |
| Discovery carried via brief + workspace notes        | Fresh CLI agents lose exploration; the brief rides machine context (replayable), notes ride the workspace (cross-run). Session affinity (`--resume` of worker CLIs) rejected: breaks invocation-as-function-of-input, which record/replay needs.                                                                                                                                                                                                                             | —                                                                                                                   |

## Terminology

Factory floor language throughout: **blueprint** (the machine), **station**
(task), **worker** (actor implementation), **assembly** (blueprint +
workers), **the line** (a run), **WIP/backlog** (work items), **brief**
(durable repo facts in context), **meters** (folds over run events),
**the floor** (the standing grid of per-station herdr panes), **your
pane** (the terminal `veyor run` executes in — nothing special).

## Operational notes

- Pre-commit (lefthook) validates staged file versions against unstaged
  neighbors: entangled changes must be committed together.
- The full gate: `bun run typecheck && bun run lint && bun run test &&
bun run knip` (+ `lint:dependencies`, `lint:monorepo`, per-package
  `build` with attw/publint on export-map changes).
- Effect is pinned to exact beta versions; betas break APIs between
  betas. Widen only when v4 is stable.

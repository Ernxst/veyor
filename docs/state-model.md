# The state model of a Veyor machine

Status: **design for review** — nothing here is implemented. Ratified rulings
are marked; open questions are at the end.

## Diagnosis

A machine's context currently conflates four kinds of state with different
writers and lifetimes. In the software-factory example:

| Kind               | Fields today                                                     | One writer                                     |
| ------------------ | ---------------------------------------------------------------- | ---------------------------------------------- |
| Run input          | `input.prompt`, `input.files`                                    | the caller, once                               |
| Domain aggregate   | `backlog`, `brief`, `spendBudget`                                | station updates                                |
| Mechanics          | `spend`, `wip.*`, `unverifiedRisk`, `reviewHistory`, `decisions` | the event stream (hand-mirrored)               |
| Messages in flight | `pendingQuestion`, most of `findings`                            | the routing output (laundered through context) |

Everything in rows three and four is a fold over information the machine
already possesses. Consumers hand-thread it through every `update` because
guards and inputs can only read context. That is why the example's schema.ts
accumulated ~18 helper functions: they maintain state that should not exist
as context.

The design gives each kind its own home. Context keeps its name (ruling:
"state" collides with the state-machine node concept; the purified context
is genuinely "the circumstances a station works within").

## The scene

Every behavior slot receives **one record** — the scene — and destructures
what it needs. This also fixes a latent inconsistency: `transition`'s `when`
currently takes bare context while `assign`'s takes a record.

| Slot                | Scene fields                          |
| ------------------- | ------------------------------------- |
| assignment `when`   | `{ input, context, meters, payload }` |
| assignment `input`  | `{ input, context, meters, payload }` |
| assignment `update` | `{ input, context, meters, output }`  |
| transition `when`   | `{ input, context, meters, output }`  |

Vocabulary: `output` is what this station just produced; `payload` is what
routed in. Two words, two directions.

`Task.ExecutionMeta` is deleted: `meta.retryCount` was the prototype meter
(run-mechanics core tracked because hand-threading it was absurd), and the
generalization absorbs it — retry count is a fold over the `transition`/
`retry` events the machine already emits. Core ships it as a **prefab meter
value** (`retries` from the meters module) that consumers declare like any
other; there are no implicit built-in meters. Declared-or-absent means a
guard reading an undeclared meter is a type error, `inspect` shows exactly
the declared meters, and transition guards can finally read retries (the
old `meta` was assignment-only, an asymmetry nobody chose).

## `input` — the run's parameters

Declared with its own schema on the definition, immutable, visible to every
slot as `scene.input`. Context stops nesting an `input` field.

```ts
machine({
  id: "software-delivery-factory",
  input: Schema.RunInput,      // { prompt, files }
  context: Schema.Context,     // { backlog, brief, spendBudget }
  ...
})
```

## `meters` — folds over the run's events

A meter is a named pure fold over `Machine.RunEvent` — the same event type
observers and the `--record` file already use. Declared as an array
(ruling), name-first like every other named citizen:

```ts
meters: [
  meter("spend", 0, (n, e) =>
    e.type === "complete" && METERED.has(e.actor) ? n + 1 : n),

  // a window is just a fold that resets itself — no scoping feature
  meter("attempts", 0, (n, e) => {
    if (e.type === "complete" && e.task === "select") return 0;
    return e.type === "complete" && e.outcome === "changesRequested" ? n + 1 : n;
  }),

  // meters are not only counters: logs and ids are folds too
  meter("decisions", [], (log, e) => ...),
  meter("current", undefined, (id, e) => ...),
]
```

Properties: meters have exactly one writer (the event stream); guards and
projections read snapshots; updates may read but never write them; replay
and `--resume` recompute them from the recorded events, so counters can
never desync from history; every meter is a natural `simulate` aggregate.

Applied to the example, these all stop being context: `spend`, `attempts`,
`itemSpend`, `reworked`, `unverifiedRisk`, `reviewHistory`, `decisions`,
and the current-item id — `wip` disappears entirely, along with `charge`,
`chargeItem`, `openWip`, `updateWip`, and the `metered:` threading.

## `payload` — the output rides the edge

A transition routes on an outcome literal but currently drops the output's
other fields; any data that must travel an edge gets laundered through
context (`pendingQuestion`, `findings`). Instead, the routed-to station's
slots see the routing invocation's full output as `payload`:

```ts
task(
  "ask-user",
  assign(actors.AskUserQuestion, {
    input: ({ payload }) => ({ question: payload.question }),
    update: ({ context, input, output }) => ({
      ...context,
      decisions: [...context.decisions, { question: input.question, answer: output.answer }],
    }),
  })
);
```

`raise()`, `pendingQuestion`, and the stash-and-delete ritual disappear;
review's findings ride the `changesRequested` edge straight into refine's
input. Payloads are derivable from recorded `complete` events, so replay
and resume are unaffected. The initial task's payload is `undefined`.

Typing: a task's payload is the union, over its incoming edges, of the
source station's output narrowed by that edge's `on` literal — statically
known because the description is data.

## `backlog` — the shipped aggregate

Every helper that survives the purification operates on one data structure:
the dependency-ordered work queue. That is delivery-factory infrastructure,
not any one factory's domain, so core ships it (`@veyorhq/core/backlog`):

- `item(...)` — Item schema factory, generic over extra fields (a factory's
  `complexity`/`risk` ride along typed), `pending/integrated/deferred`
  lifecycle built in.
- `ready(backlog)` / `unreachable(backlog)` — graph queries, including the
  deferral cascade.
- `integrate(backlog, id)`, `defer(backlog, id)`, `amend(backlog, planned)`
  (the preserve-integrated replan fold), `split(backlog, id, fragments)`
  with the id/dependency-integrity rules.

The operations are structural — generic over the consumer's item type — so
core never dictates a schema vendor. Vendor-specific `ItemFields` fragments
ship per vendor, mirroring the existing schema-adapter entry points:
`@veyorhq/core/backlog` is vendor-free (structural `Item<Extra>` type, one
source of truth for the status literals, all operations);
`@veyorhq/core/backlog/{effect,valibot,typebox}` each export that vendor's
composable field fragment. Consumers on other vendors hand-write the five
documented fields — the ops accept anything structurally conforming:

```ts
const Item = Schema.Struct({
  ...Backlog.ItemFields.fields,
  complexity: Schema.Literals(["complex", "standard", "trivial"]),
  risk: Schema.Literals(["critical", "high", "medium", "low"]),
});

// selector policy, whole thing:
const ready = Backlog.ready(input.backlog);
if (ready.length > 0) return { outcome: "selected", itemId: ready[0].id };
return Backlog.unreachable(input.backlog).size > 0
  ? { outcome: "inconsistent", reason: "pending items depend on deferred work" }
  : { outcome: "exhausted" };

// station updates become named domain operations:
update: ({ context, meters }) => ({
  ...context,
  backlog: Backlog.integrate(context.backlog, meters.current),
});
```

`split` keeps today's integrity rules (last fragment inherits the original
id so dependents stay valid; fragments chain in order). Statuses stay plain
literals to filter on — no `isPending` wrapper zoo.

## End state for a consumer

The example's hand-written model becomes: the input struct, a three-field
context struct, `gateTier` (one line of genuine policy), and inline lookup
literals. schema.ts is schemas. Of nine `update` functions, five are
omitted entirely; the survivors each perform one domain fold.

## Open questions

1. **Typed outputs inside folds.** `e.output` is `unknown` on `RunEvent`.
   The `decisions`/`current` meters reach into outputs, so this is the
   most common meter shape. Options: a task-scoped helper with inferred
   output types (`onComplete("ask-user", (log, output) => ...)`) vs an
   honest cast. The helper is more grammar; leaning helper.
2. **Payload inference cliff.** Union-narrowing across edges will be the
   hardest types in the library. Fallback if a blueprint produces
   incomprehensible errors: `payload: unknown` on tasks with heterogeneous
   incoming edges, rather than a wrong-but-precise type.
3. **Does `update` see `payload`?** Current lean: no — payload is for
   projections, output is for folds — but the triage station may want its
   routing evidence in the update.
4. **CLI arg mapping.** Args currently dot-path into context; with input
   split out, `ArgSpec` needs two roots (`--task` → input, `--budget` →
   context's initial value).
5. **Run signature.** `run({ input, context? })` with context defaulting
   via schema, vs an `init: (input) => context` derivation on the
   definition. Leaning the former.
6. **Backlog extensibility.** The Item generic must let factories attach
   arbitrary typed fields without ceremony; if that fights inference, the
   module ships as functions over a structural item shape instead of a
   sealed type.

## Sequencing

After the consistency batch lands: scene unification + meters first (they
delete the most consumer code), payloads second, input split third, backlog
module last (it is additive and independent).

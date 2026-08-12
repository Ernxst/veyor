# The Veyor API grammar

Veyor is an embedded modeling language whose sentences are data: factory
functions take plain records and return frozen descriptions that other
things consume — the compiler runs them, `inspect` draws them, `simulate`
explores them, the record replays them. Every rule below serves that
commitment. New API must satisfy all seven; PRs are held to this document.

## The seven rules

1. **Every noun is a factory function returning frozen data.** Lowercase
   noun name (`machine`, `task`, `actor`, `meter`), no classes, no `new`,
   no `this`, no inheritance on the surface. If a concept always returns
   the same value, ship the value (`question`, not `question()`).
2. **Identity positional, configuration in one trailing record.**
   `transition(from, to, { on, when })`. Variadic tails only for
   homogeneous children (`task(name, ...assignments)`,
   `assemble(machine, ...workers)`).
3. **No chaining, ever.** No fluent methods, no builders, no
   accumulate-then-build. A description must read top-to-bottom as one
   order-independent, diffable literal. Fluent turns the description into
   a process; ours must stay a value.
4. **Behavior slots are named pure functions with a stable vocabulary.**
   `when` = guard · `input` = projection · `update` = fold ·
   `result` = boundary mapper · `until` = stop condition. Reuse these
   words; a new slot name requires a new concept.
5. **Extension is wrapping, at most one curry level.**
   `poll(http(actor, ...), ...)` wraps values;
   `preset(worker, defaults)` is configure-then-apply. Never mutation,
   never subclassing, never `.extend()`. Dot-attached methods on
   functions are forbidden (this is how `.preset` died).
6. **Errors: authoring-time throws, invocation-time tagged values.**
   Construction throws a plain `Error` naming its subject
   (`machine "x": ...`) — an invalid description should not survive its
   definition site. Worker invocations reject with the exported tagged
   family (`WorkerTimeoutError`, `WorkerExecutionError`,
   `WorkerOutputError`) — interface + factory, discriminated on `_tag`,
   never exported classes.
7. **Inference does the typing.** Consumers never write a generic
   parameter or annotation to satisfy the library. Internal types may be
   gnarly (`Worker<Options>`'s conditional tuple, `PresetOptions`'s
   requiredness arithmetic) — that cost is core's, plain call sites are
   the payoff. When a precise type would produce incomprehensible errors
   at a call site, prefer the honest looser type.

## The sanctioned exception

`impl.run(context, options?)` is the one method on the surface: the
executable boundary between the data world and the runtime. One verb, on
the one object that _is_ runtime. Nothing else earns a method.

## Supporting policies

- **Worker constructors** are `Worker<Options>`-shaped: options extend
  `WorkerOptions` (`instructions`, `cwd`, `timeoutMs`), `model` lives in
  options, adapter-specific semantics are documented on the option
  fields. `timeoutMs` is a generous ceiling, not a deadline.
- **Effect is internal.** Promises at the boundary, Standard Schema at
  the contract seam. Internally Effect is _the_ runtime model — one,
  coherent; no parallel hand-rolled lifecycle machinery.
- **Boundary outcomes belong to the mapper.** A non-zero exit code or a
  non-2xx status is a domain signal handed to `result`, not an error.
  Only real failures (spawn/network, timeout, abort, contract mismatch)
  reject.
- **Exports:** every package has a root export; multi-surface packages
  add subpaths. Nothing public escapes JSDoc; load-bearing surfaces
  carry `@example`.
- **Vocabulary earns its place.** A combinator ships when the docs teach
  a pattern core cannot express — that gap is the signal (this is how
  `command`, `http`, `poll`, and `preset` arrived). Speculative
  vocabulary waits for a consumer.

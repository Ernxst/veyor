// @effect-diagnostics asyncFunction:off
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vitest";
import { deterministic } from "../actors/deterministic.ts";
import { schema } from "../lib/schema/effect.ts";
import { actor } from "./actor.ts";
import { assemble } from "./assemble.ts";
import { assign } from "./assignment.ts";
import { machine, type Machine } from "./machine.ts";
import { sink, task } from "./task.ts";
import { transition } from "./transition.ts";

const Empty = schema(Schema.Struct({}));

describe("assemble().run", () => {
  it("derives task input from context, folds output into context, and resolves at a sink", async () => {
    const Context = schema(
      Schema.Struct({ objective: Schema.String, summary: Schema.optional(Schema.String) })
    );

    const Planner = actor("planner", {
      context: Context,
      input: schema(Schema.Struct({ objective: Schema.String })),
      output: schema(Schema.Struct({ outcome: Schema.Literal("planned"), summary: Schema.String })),
    });

    const Blueprint = machine({
      id: "run-result",
      initial: "plan",
      context: Context,
      tasks: [
        task(
          "plan",
          assign(Planner, {
            input: (context) => ({ objective: context.objective }),
            update: ({ context, output }) => ({ ...context, summary: output.summary }),
          })
        ),
        sink("done"),
      ],
      transitions: [transition("plan", "done", { on: "planned" })],
    });

    const plan = vi.fn(({ input }: { input: { objective: string } }) => ({
      outcome: "planned" as const,
      summary: `Plan: ${input.objective}`,
    }));

    const result = await assemble(Blueprint, deterministic(Planner, plan)).run({
      objective: "ship",
    });

    expect(plan).toHaveBeenCalledTimes(1);
    expect(plan).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ input: { objective: "ship" } })
    );
    expect(result).toStrictEqual({
      task: "done",
      context: { objective: "ship", summary: "Plan: ship" },
    });
  });

  it("retries a failing task and re-selects assignments with the new retry count", async () => {
    const Context = schema(Schema.Struct({}));
    const Output = schema(Schema.Struct({ outcome: Schema.Literal("completed") }));

    const Junior = actor("junior", {
      context: Context,
      input: Empty,
      output: Output,
    });
    const Senior = actor("senior", {
      context: Context,
      input: Empty,
      output: Output,
    });

    const Blueprint = machine({
      id: "retry-escalation",
      initial: "work",
      context: Context,
      retries: 2,
      tasks: [
        task(
          "work",
          assign(Junior, { when: ({ meta }) => meta.retryCount === 0 }),
          assign(Senior, { when: ({ meta }) => meta.retryCount > 0 })
        ),
        sink("done"),
      ],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const junior = vi.fn().mockRejectedValueOnce(new Error("junior gave up"));
    const senior = vi.fn().mockReturnValueOnce({ outcome: "completed" as const });

    const result = await assemble(
      Blueprint,
      deterministic(Junior, junior),
      deterministic(Senior, senior)
    ).run({});

    expect(junior).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 0 } })
    );
    expect(senior).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 1 } })
    );
    expect(result.task).toBe("done");
  });

  it("retries with the original context and freshly derived input", async () => {
    const Context = schema(Schema.Struct({ objective: Schema.String }));
    const Worker = actor("worker", {
      context: Context,
      input: schema(Schema.Struct({ objective: Schema.String })),
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "retry-context",
      initial: "work",
      context: Context,
      retries: 1,
      tasks: [
        task(
          "work",
          assign(Worker, {
            input: (context) => ({ objective: context.objective }),
          })
        ),
        sink("done"),
      ],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const worker = vi
      .fn()
      .mockRejectedValueOnce(new Error("try again"))
      .mockReturnValueOnce({ outcome: "completed" as const });

    await expect(
      assemble(Blueprint, deterministic(Worker, worker)).run({ objective: "ship" })
    ).resolves.toMatchObject({ task: "done", context: { objective: "ship" } });

    expect(worker).toHaveBeenCalledTimes(2);
    expect(worker).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        context: { objective: "ship" },
        input: { objective: "ship" },
        meta: { retryCount: 0 },
      })
    );
    expect(worker).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        context: { objective: "ship" },
        input: { objective: "ship" },
        meta: { retryCount: 1 },
      })
    );
  });

  it("observes a failed attempt before its retry and successful completion", async () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "observed-retry",
      initial: "work",
      context: Context,
      retries: 1,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const worker = vi
      .fn()
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockReturnValueOnce({ outcome: "completed" as const });
    const observer = vi.fn();

    await assemble(Blueprint, deterministic(Worker, worker)).run({}, { observer });

    expect(worker).toHaveBeenCalledTimes(2);
    expect(worker).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 0 } })
    );
    expect(worker).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 1 } })
    );
    expect(observer).toHaveBeenCalledTimes(6);
    expect(observer).toHaveBeenNthCalledWith(1, { type: "invoke", task: "work", actor: "worker" });
    expect(observer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: "error",
        task: "work",
        actor: "worker",
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
        error: expect.any(Error),
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
        durationMs: expect.any(Number),
      })
    );
    expect(observer).toHaveBeenNthCalledWith(3, { type: "retry", task: "work", attempt: 1 });
    expect(observer).toHaveBeenNthCalledWith(4, { type: "invoke", task: "work", actor: "worker" });
    expect(observer).toHaveBeenNthCalledWith(
      5,
      expect.objectContaining({
        type: "complete",
        task: "work",
        actor: "worker",
        outcome: "completed",
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
        durationMs: expect.any(Number),
      })
    );
    expect(observer).toHaveBeenNthCalledWith(6, {
      type: "transition",
      from: "work",
      to: "done",
    });
  });

  it("rejects with the actor error once retries are exhausted", async () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "retry-exhaustion",
      initial: "work",
      context: Context,
      retries: 1,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const worker = vi.fn().mockRejectedValue(new Error("always broken"));

    await expect(assemble(Blueprint, deterministic(Worker, worker)).run({})).rejects.toThrow(
      "always broken"
    );
    expect(worker).toHaveBeenCalledTimes(2);
    expect(worker).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 0 } })
    );
    expect(worker).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 1 } })
    );
  });

  it("routes by declaration order through guards that see the updated context", async () => {
    const Context = schema(Schema.Struct({ attempts: Schema.Finite }));
    const Output = schema(Schema.Struct({ outcome: Schema.Literal("checked") }));

    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: Output,
    });

    const Blueprint = machine({
      id: "guarded-routing",
      initial: "work",
      context: Context,
      tasks: [
        task(
          "work",
          assign(Worker, {
            update: ({ context }) => ({ ...context, attempts: context.attempts + 1 }),
          })
        ),
        sink("retried"),
        sink("stalled"),
      ],
      transitions: [
        transition("work", "retried", {
          on: "checked",
          when: (context: { attempts: number }) => context.attempts < 2,
        }),
        transition("work", "stalled", { on: "checked" }),
      ],
    });

    const factory = assemble(
      Blueprint,
      deterministic(Worker, () => ({ outcome: "checked" as const }))
    );

    // The guard reads the post-update count: 0 → 1 stays under the bound…
    await expect(factory.run({ attempts: 0 })).resolves.toMatchObject({ task: "retried" });
    // …while 1 → 2 falls through to the unguarded fallback.
    await expect(factory.run({ attempts: 1 })).resolves.toMatchObject({ task: "stalled" });
  });

  it("streams run progress to the observer", async () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "observed",
      initial: "work",
      context: Context,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const worker = vi.fn().mockReturnValueOnce({ outcome: "completed" as const });
    const observer = vi.fn();
    await assemble(Blueprint, deterministic(Worker, worker)).run({}, { observer });

    expect(worker).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ context: {}, input: undefined, meta: { retryCount: 0 } })
    );
    expect(observer).toHaveBeenCalledTimes(3);
    expect(observer).toHaveBeenNthCalledWith(1, { type: "invoke", task: "work", actor: "worker" });
    expect(observer).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        type: "complete",
        task: "work",
        actor: "worker",
        outcome: "completed",
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- vitest asymmetric matcher
        durationMs: expect.any(Number),
      })
    );
    expect(observer).toHaveBeenNthCalledWith(3, {
      type: "transition",
      from: "work",
      to: "done",
    });
  });

  it("marks an interactive worker's invoke event, and leaves a deterministic one's bare", async () => {
    const Context = schema(Schema.Struct({}));
    const Output = schema(Schema.Struct({ outcome: Schema.Literal("completed") }));
    const Human = actor("human", { context: Context, input: Empty, output: Output });
    const Worker = actor("worker", { context: Context, input: Empty, output: Output });

    const Blueprint = machine({
      id: "interactive-marking",
      initial: "ask",
      context: Context,
      tasks: [task("ask", assign(Human)), task("work", assign(Worker)), sink("done")],
      transitions: [
        transition("ask", "work", { on: "completed" }),
        transition("work", "done", { on: "completed" }),
      ],
    });

    // The marker is data set by `prompt()`; simulated here without touching stdin
    // by spreading it onto a deterministic implementation, frozen as `prompt()` does.
    const human = deterministic(Human, () => ({ outcome: "completed" as const }));
    const interactiveHuman = Object.freeze({ ...human, interactive: true as const });
    const worker = deterministic(Worker, () => ({ outcome: "completed" as const }));

    const observer = vi.fn();
    await assemble(Blueprint, interactiveHuman, worker).run({}, { observer });

    expect(observer).toHaveBeenCalledTimes(6);
    expect(observer).toHaveBeenNthCalledWith(1, {
      type: "invoke",
      task: "ask",
      actor: "human",
      input: undefined,
      interactive: true,
    });
    expect(observer).toHaveBeenNthCalledWith(3, {
      type: "invoke",
      task: "work",
      actor: "worker",
      input: undefined,
    });
  });

  it("rejects when every matching transition's guard refuses", async () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "guard-exhaustion",
      initial: "work",
      context: Context,
      retries: 0,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed", when: () => false })],
    });

    const factory = assemble(
      Blueprint,
      deterministic(Worker, () => ({ outcome: "completed" as const }))
    );

    await expect(factory.run({})).rejects.toThrow(
      'Task "work" matched 1 transition(s) for outcome "completed", but every guard refused.'
    );
  });

  it("rejects when an outcome has no transition", async () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literals(["completed", "skipped"]) })),
    });

    const Blueprint = machine({
      id: "missing-transition",
      initial: "work",
      context: Context,
      retries: 0,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const factory = assemble(
      Blueprint,
      deterministic(Worker, () => ({ outcome: "skipped" as const }))
    );

    await expect(factory.run({})).rejects.toThrow(
      'Task "work" has no transition for outcome "skipped"'
    );
  });

  it("rejects a context that does not satisfy the machine contract", async () => {
    const Context = schema(Schema.Struct({ objective: Schema.String }));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "context-contract",
      initial: "work",
      context: Context,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    const factory = assemble(
      Blueprint,
      deterministic(Worker, () => ({ outcome: "completed" as const }))
    );

    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- intentionally invalid
    await expect(factory.run({} as { objective: string })).rejects.toThrow(
      'The context for "context-contract" does not match its schema'
    );
  });

  it("throws at assemble() time when an actor implementation is missing", () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
    });

    const Blueprint = machine({
      id: "incomplete-actors",
      initial: "work",
      context: Context,
      tasks: [task("work", assign(Worker)), sink("done")],
      transitions: [transition("work", "done", { on: "completed" })],
    });

    // The type-level `CompleteActors` check only guards typed callers; erase `assemble`'s
    // signature to exercise the runtime check that erased or plain-JS callers rely on.
    const erased = assemble as (machine: typeof Blueprint) => unknown;

    expect(() => erased(Blueprint)).toThrow(
      'machine "incomplete-actors": missing actor implementations: worker'
    );
  });

  it("rejects a replay whose recorded output violates the actor's output schema", async () => {
    const Context = schema(Schema.Struct({}));
    const Worker = actor("worker", {
      context: Context,
      input: Empty,
      output: schema(Schema.Struct({ outcome: Schema.Literal("completed"), value: Schema.Finite })),
    });

    const Blueprint = machine({
      id: "corrupt-replay",
      initial: "work",
      context: Context,
      retries: 0,
      tasks: [task("work", assign(Worker))],
      transitions: [],
    });

    const worker = vi.fn();
    const corrupted: Machine.RunEvent[] = [
      { type: "invoke", task: "work", actor: "worker", input: undefined },
      {
        type: "complete",
        task: "work",
        actor: "worker",
        outcome: "completed",
        output: { outcome: "completed", value: "not a number" },
        durationMs: 0,
      },
    ];

    await expect(
      assemble(Blueprint, deterministic(Worker, worker)).run({}, { replay: corrupted })
    ).rejects.toThrow('Replay record holds an invalid output for "work · worker"');
    expect(worker).not.toHaveBeenCalled();
  });
});

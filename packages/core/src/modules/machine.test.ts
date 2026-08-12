import * as Schema from "effect/Schema";
import { describe, expect, it } from "vitest";
import { schema } from "../lib/schema/effect.ts";
import { actor } from "./actor.ts";
import { assign } from "./assignment.ts";
import { machine } from "./machine.ts";
import { sink, task } from "./task.ts";
import { transition } from "./transition.ts";

const Empty = schema(Schema.Struct({}));

const Worker = actor("worker", {
  context: Empty,
  input: Empty,
  output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
});

const Other = actor("worker", {
  context: Empty,
  input: Empty,
  output: schema(Schema.Struct({ outcome: Schema.Literal("completed") })),
});

describe("machine", () => {
  it("constructs a machine whose tasks, initial state, and transitions are all consistent", () => {
    expect(() =>
      machine({
        id: "valid",
        initial: "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), sink("done")],
        transitions: [transition("work", "done", { on: "completed" })],
      })
    ).not.toThrow();
  });

  it("allows the same actor object to be assigned to more than one task", () => {
    expect(() =>
      machine({
        id: "shared-actor",
        initial: "first",
        context: Empty,
        tasks: [task("first", assign(Worker)), task("second", assign(Worker)), sink("done")],
        transitions: [
          transition("first", "second", { on: "completed" }),
          transition("second", "done", { on: "completed" }),
        ],
      })
    ).not.toThrow();
  });

  it("rejects duplicate task names", () => {
    expect(() =>
      machine({
        id: "dup-tasks",
        initial: "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), task("work", assign(Worker)), sink("done")],
        transitions: [transition("work", "done", { on: "completed" })],
      })
    ).toThrow('machine "dup-tasks": duplicate task name "work".');
  });

  it("rejects an initial that does not name a declared task", () => {
    expect(() =>
      machine({
        id: "bad-initial",
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- intentionally invalid
        initial: "missing" as "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), sink("done")],
        transitions: [transition("work", "done", { on: "completed" })],
      })
    ).toThrow('machine "bad-initial": initial "missing" does not name a declared task.');
  });

  it("rejects a transition whose from does not name a declared task", () => {
    expect(() =>
      machine({
        id: "bad-from",
        initial: "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), sink("done")],
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- intentionally invalid
        transitions: [transition("ghost" as "work", "done", { on: "completed" })],
      })
    ).toThrow('machine "bad-from": transition from "ghost" does not name a declared task.');
  });

  it("rejects a transition whose to does not name a declared task", () => {
    expect(() =>
      machine({
        id: "bad-to",
        initial: "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), sink("done")],
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- intentionally invalid
        transitions: [transition("work", "ghost" as "done", { on: "completed" })],
      })
    ).toThrow('machine "bad-to": transition to "ghost" does not name a declared task.');
  });

  it("rejects a transition leaving a sink task", () => {
    expect(() =>
      machine({
        id: "sink-exit",
        initial: "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), sink("done"), sink("other")],
        transitions: [
          transition("work", "done", { on: "completed" }),
          // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- intentionally invalid
          transition("done" as "work", "other", { on: "completed" }),
        ],
      })
    ).toThrow('machine "sink-exit": transition from "done" leaves a sink task.');
  });

  it("rejects two transitions sharing the same (from, on) pair", () => {
    expect(() =>
      machine({
        id: "ambiguous-route",
        initial: "work",
        context: Empty,
        tasks: [task("work", assign(Worker)), sink("done"), sink("other")],
        transitions: [
          transition("work", "done", { on: "completed" }),
          transition("work", "other", { on: "completed" }),
        ],
      })
    ).toThrow('machine "ambiguous-route": ambiguous transitions from "work" on "completed".');
  });

  it("rejects two different actor objects sharing the same name", () => {
    expect(() =>
      machine({
        id: "clashing-actors",
        initial: "first",
        context: Empty,
        tasks: [task("first", assign(Worker)), task("second", assign(Other)), sink("done")],
        transitions: [
          transition("first", "second", { on: "completed" }),
          transition("second", "done", { on: "completed" }),
        ],
      })
    ).toThrow('machine "clashing-actors": actor name "worker" is used by two different actors.');
  });
});

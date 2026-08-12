import * as Schema from "effect/Schema";
import { assertType, expectTypeOf, test } from "vitest";
import { schema } from "../lib/schema/effect.ts";
import { actor } from "../modules/actor.ts";
import { preset, type Worker } from "./worker.ts";

const Empty = schema(Schema.Struct({}));

const Reviewer = actor("reviewer", {
  input: Empty,
  output: schema(Schema.Struct({ outcome: Schema.Literal("done") })),
});

/** A fake worker constructor: one required option, one optional. */
declare const fakeWorker: Worker<{ effort: "low" | "high"; cwd?: string }>;

test("a worker with a required option must be called with options", () => {
  assertType(fakeWorker(Reviewer, { effort: "low" }));
  assertType(
    // @ts-expect-error -- `effort` is required; the constructor can't be called bare.
    fakeWorker(Reviewer)
  );
});

test("preset defaults make required keys optional, still overridable per call", () => {
  const presetWorker = preset(fakeWorker, { effort: "low" });

  expectTypeOf(presetWorker).toBeCallableWith(Reviewer);
  expectTypeOf(presetWorker).toBeCallableWith(Reviewer, { effort: "high" });
  expectTypeOf(presetWorker).toBeCallableWith(Reviewer, { cwd: "/repo" });
});

/** A fake worker constructor with two required options. */
declare const twoRequiredWorker: Worker<{ effort: "low" | "high"; model: string }>;

test("a preset that only covers one of several required options still requires the rest", () => {
  const presetWorker = preset(twoRequiredWorker, { effort: "low" });

  assertType(presetWorker(Reviewer, { model: "opus" }));
  assertType(
    // @ts-expect-error -- `model` is still required; `effort` alone was preset.
    presetWorker(Reviewer)
  );
});

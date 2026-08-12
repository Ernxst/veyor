// @effect-diagnostics asyncFunction:off globalTimers:off
import { actor, type Task } from "@veyorhq/core";
import { WorkerOutputError, WorkerTimeoutError } from "@veyorhq/core/actors";
import { schema } from "@veyorhq/core/schema/effect";
import { Effect, Layer, Schema, Stream } from "effect";
import { LanguageModel, Model } from "effect/unstable/ai";
import { describe, expect, it } from "vitest";
// oxlint-disable-next-line typescript/ban-ts-comment -- only errors under the node project, so expect-error is unusable
// @ts-ignore -- source is type-checked by the referenced app project
import { agent, type AgentOptions, type ModelLayer } from "../src/index.ts";

const Empty = schema(Schema.Struct({}));

const Writer = actor("writer", {
  input: Empty,
  output: schema(Schema.Struct({ outcome: Schema.String })),
});

function plainSchema<A>() {
  return {
    "~standard": {
      version: 1 as const,
      vendor: "test",
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- test stand-in schema
      validate: (value: unknown) => ({ value: value as A }),
      jsonSchema: { input: () => ({}), output: () => ({}) },
    },
  };
}

const NonEffectWorker = actor("worker", {
  input: plainSchema<{}>(),
  output: plainSchema<{ outcome: "completed" }>(),
});

/** Builds a `ModelLayer` whose `generateText` hook is fully controlled by the test. */
function fakeModel(
  generateText: Parameters<typeof LanguageModel.make>[0]["generateText"],
  providerName = "fake-provider"
): ModelLayer {
  return Layer.merge(
    Layer.effect(
      LanguageModel.LanguageModel,
      LanguageModel.make({ generateText, streamText: () => Stream.empty })
    ),
    Layer.succeed(Model.ProviderName, providerName)
  );
}

function taskInput(
  overrides: Partial<Task.Input<unknown, object>> = {}
): Task.Input<unknown, object> {
  return {
    context: undefined,
    input: {},
    meta: { retryCount: 0 },
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("agent", () => {
  it("rejects a worker whose output contract cannot be supplied to Effect AI, naming the actor", () => {
    expect(() =>
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the layer is never used; the throw happens first
      agent(NonEffectWorker, { model: {} as ModelLayer })
    ).toThrow('Actor "worker" must use an Effect Schema output contract');
  });

  it("accepts the new agent(actor, { model, instructions }) signature and runs to completion", async () => {
    const model = fakeModel(() =>
      Effect.succeed([{ type: "text" as const, text: JSON.stringify({ outcome: "done" }) }])
    );
    const options: AgentOptions = { model, instructions: "Be concise." };
    const worker = agent(Writer, options);

    await expect(worker.run(taskInput())).resolves.toStrictEqual({ outcome: "done" });
  });

  it("rejects with WorkerTimeoutError when the request exceeds timeoutMs", async () => {
    const model = fakeModel(() =>
      Effect.succeed([{ type: "text" as const, text: JSON.stringify({ outcome: "done" }) }]).pipe(
        Effect.delay(200)
      )
    );
    const worker = agent(Writer, { model, timeoutMs: 10 });

    await expect(worker.run(taskInput())).rejects.toStrictEqual(
      WorkerTimeoutError({ actor: "writer", timeoutMs: 10 })
    );
  });

  it("rejects with WorkerOutputError(phase: 'validation') when the response doesn't match the output contract", async () => {
    const model = fakeModel(() =>
      Effect.succeed([{ type: "text" as const, text: "not json {{{" }])
    );
    const worker = agent(Writer, { model });

    const failure: unknown = await worker.run(taskInput()).catch((error: unknown) => error);

    expect(failure).toMatchObject({
      _tag: "WorkerOutputError",
      actor: "writer",
      phase: "validation",
    });
    expect(WorkerOutputError({ actor: "writer", phase: "validation" }).message).toBe(
      'Worker "writer" output failed validation.'
    );
  });

  it("narrates the request start, response timing, and token usage through task.report", async () => {
    const model = fakeModel(() =>
      Effect.succeed([
        { type: "text" as const, text: JSON.stringify({ outcome: "done" }) },
        {
          type: "finish" as const,
          reason: "stop" as const,
          usage: { inputTokens: { total: 42 }, outputTokens: { total: 8 } },
        },
      ])
    );
    const worker = agent(Writer, { model });

    const lines: string[] = [];
    await worker.run(taskInput({ report: (detail) => lines.push(detail) }));

    expect(lines[0]).toBe("writer: requesting from fake-provider");
    expect(lines[1]).toMatch(/^writer: responded in \d+ms$/);
    expect(lines[2]).toBe("writer: usage: 42 in / 8 out tokens");
  });
});

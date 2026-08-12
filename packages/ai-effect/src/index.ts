import type { Worker, WorkerOptions } from "@veyorhq/core/actors";
import { WorkerExecutionError, WorkerOutputError, WorkerTimeoutError } from "@veyorhq/core/actors";
import { isEffectSchema } from "@veyorhq/core/schema/effect";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import { LanguageModel, Model, type Response } from "effect/unstable/ai";

/**
 * The Effect AI service layer `agent(...)` runs an actor's request through —
 * a language model bound to a provider, such as the layer `anthropic(...)`
 * or `openai(...)` returns.
 */
export type ModelLayer = Layer.Layer<
  LanguageModel.LanguageModel | Model.ProviderName,
  never,
  never
>;

/** Options accepted by {@link agent}. */
export interface AgentOptions extends Pick<WorkerOptions, "instructions" | "timeoutMs"> {
  /** The Effect AI model layer the request runs against, e.g. `anthropic("claude-opus-5")`. */
  readonly model: ModelLayer;
}

/** `AiError` reasons that mean the model's response didn't fit the actor's output contract. */
const VALIDATION_REASONS: ReadonlySet<string> = new Set([
  "InvalidOutputError",
  "StructuredOutputError",
  "UnsupportedSchemaError",
]);

const currentTimeMillis = Effect.clockWith((clock) =>
  Effect.succeed(clock.currentTimeMillisUnsafe())
);

/**
 * Binds an Effect AI language model to a Veyor actor: the model receives the
 * actor's input and must return a value matching the actor's output
 * contract, which must use the Effect Schema adapter from
 * `@veyorhq/core/schema/effect`.
 *
 * Narrates one line when the request starts, one when the response arrives
 * (with elapsed time), and — when the provider reports it — a token usage
 * line in the same `usage: <in> in / <out> out tokens` shape the CLI
 * adapters use.
 *
 * @example
 * ```ts
 * import { agent } from "@veyorhq/ai-effect";
 * import { anthropic } from "@veyorhq/anthropic/anthropic";
 *
 * const WriterImpl = agent(MyActor, {
 *   model: anthropic("claude-opus-5"),
 *   instructions: "Write a concise implementation plan.",
 * });
 * ```
 *
 * @example Sharing a model across actors with `preset`
 * ```ts
 * import { preset } from "@veyorhq/core/actors";
 * import { agent } from "@veyorhq/ai-effect";
 * import { openai } from "@veyorhq/openai/openai";
 *
 * const gpt5 = preset(agent, { model: openai("gpt-4o-mini") });
 * const WriterImpl = gpt5(MyActor, { instructions: "Be concise." });
 * ```
 */
export const agent: Worker<AgentOptions> = (actor, options) => {
  const output = actor.contract.Output;
  if (!isEffectSchema(output)) {
    throw new Error(
      `Actor "${actor.name}" must use an Effect Schema output contract to run through @veyorhq/ai-effect's agent().`
    );
  }

  return {
    ...actor,
    run: ({ input, signal, report }) => {
      const prompt = [options.instructions, JSON.stringify(input)].filter(Boolean).join("\n\n");

      const program = Effect.gen(function* () {
        const providerName = yield* Model.ProviderName;
        report?.(`${actor.name}: requesting from ${providerName}`);
        const startedAt = yield* currentTimeMillis;

        const response = yield* LanguageModel.generateObject({
          objectName: actor.name,
          prompt,
          schema: output,
        }).pipe(
          Effect.catchTag("AiError", (error) => Effect.fail(toWorkerError(actor.name, error)))
        );

        const elapsedMs = (yield* currentTimeMillis) - startedAt;
        report?.(`${actor.name}: responded in ${elapsedMs}ms`);
        reportUsage(actor.name, response.usage, report);

        return response.value;
      }).pipe(Effect.provide(options.model));

      const timeoutMs = options.timeoutMs;
      const bounded =
        timeoutMs === undefined
          ? program
          : program.pipe(
              Effect.timeoutOrElse({
                duration: timeoutMs,
                orElse: () => Effect.fail(WorkerTimeoutError({ actor: actor.name, timeoutMs })),
              })
            );

      return Effect.runPromise(bounded, { signal });
    },
  };
};

/** Maps an Effect AI failure onto core's tagged worker error family. */
function toWorkerError(actorName: string, error: { reason: { _tag: string }; message: string }) {
  return VALIDATION_REASONS.has(error.reason._tag)
    ? WorkerOutputError({ actor: actorName, phase: "validation", cause: error })
    : WorkerExecutionError({ actor: actorName, detail: error.message });
}

/** Renders a token count the same way the CLI adapters do, e.g. `1234` -> `"1.2k"`. */
function formatTokenCount(tokens: number): string {
  return tokens >= 1000 ? `${(tokens / 1000).toFixed(1)}k` : String(tokens);
}

/**
 * Reports the request's token usage in the same `usage: <in> in / <out> out
 * tokens` shape the CLI adapters report, if `report` and both token totals
 * are present — Effect AI doesn't guarantee every provider populates them.
 */
function reportUsage(
  actorName: string,
  usage: Response.Usage,
  report: ((detail: string, data?: unknown) => void) | undefined
): void {
  if (report === undefined) return;
  const inputTokens = usage.inputTokens.total;
  const outputTokens = usage.outputTokens.total;
  if (inputTokens === undefined || outputTokens === undefined) return;
  report(
    `${actorName}: usage: ${formatTokenCount(inputTokens)} in / ${formatTokenCount(outputTokens)} out tokens`,
    usage
  );
}

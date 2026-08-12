import * as Data from "effect/Data";
import * as Effect from "effect/Effect";
import { validate } from "../lib/schema/validate.ts";
import type { Promisable } from "../lib/types.ts";
import type { Actor } from "../modules/actor.ts";

export interface PollOptions<A extends Actor.Any> {
  /** Stop when true of the inner output. */
  readonly until: (output: Actor.OutputOf<A>) => boolean;
  /** Abortable wait between attempts. */
  readonly intervalMs: number;
  /** Required wall-clock ceiling across all attempts. */
  readonly timeoutMs: number;
  /** Optional domain outcome for "still not done at the ceiling" — validated against the contract. Default: reject with a ceiling error naming the actor. */
  readonly onTimeout?: () => Promisable<unknown>;
}

class PollCeilingError extends Data.TaggedError("PollCeilingError")<{
  readonly actor: string;
  readonly timeoutMs: number;
}> {
  override get message(): string {
    return `Poll actor "${this.actor}" did not settle within its ${this.timeoutMs}ms ceiling.`;
  }
}

/** Wraps a rejection from `inner.run` or `onTimeout` so it can travel the Effect error channel typed, unchanged. */
class PollWrappedError extends Data.TaggedError("PollWrappedError")<{ readonly cause: unknown }> {
  override get message(): string {
    return this.cause instanceof Error ? this.cause.message : String(this.cause);
  }
}

const currentTimeMillis = Effect.clockWith((clock) =>
  Effect.succeed(clock.currentTimeMillisUnsafe())
);

/** Repeatedly runs `inner`, stopping once `until` accepts an output or the ceiling is exceeded. */
export function poll<A extends Actor.Any>(
  inner: Actor.ImplementationOf<A>,
  options: PollOptions<A>
): Actor.ImplementationOf<A> {
  return {
    ...inner,
    run(task) {
      const program = Effect.gen(function* () {
        const startedAt = yield* currentTimeMillis;

        for (;;) {
          const output: Actor.OutputOf<A> = yield* Effect.tryPromise({
            try: () => inner.run(task),
            catch: (cause) => new PollWrappedError({ cause }),
          });
          if (options.until(output)) return output;

          const elapsedMs = (yield* currentTimeMillis) - startedAt;
          task.report?.(`not ready; retrying in ${options.intervalMs}ms (${elapsedMs}ms elapsed)`);
          yield* Effect.sleep(options.intervalMs);
        }
      });

      const timeoutMs = options.timeoutMs;
      const onTimeout = options.onTimeout;
      const bounded = program.pipe(
        Effect.timeoutOrElse({
          duration: timeoutMs,
          orElse: () => new PollCeilingError({ actor: inner.name, timeoutMs }),
        })
      );

      const withFallback =
        onTimeout === undefined
          ? bounded
          : bounded.pipe(
              Effect.catchTag("PollCeilingError", () =>
                Effect.tryPromise({
                  try: () => resolveFallback(inner, onTimeout),
                  catch: (cause) => new PollWrappedError({ cause }),
                })
              )
            );

      return Effect.runPromise(withFallback, { signal: task.signal }).catch((error: unknown) => {
        if (task.signal.aborted) throw new Error(`Poll actor "${inner.name}" was aborted.`);
        throw error instanceof PollWrappedError ? error.cause : error;
      });
    },
  };
}

// @effect-diagnostics-next-line asyncFunction:off
async function resolveFallback<A extends Actor.Any>(
  inner: Actor.ImplementationOf<A>,
  onTimeout: () => Promisable<unknown>
): Promise<Actor.OutputOf<A>> {
  const raw = await onTimeout();
  return await validate(inner.contract.Output, raw, "poll timeout output", inner.name);
}

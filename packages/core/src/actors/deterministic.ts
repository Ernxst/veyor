import { validate } from "../lib/schema/validate.ts";
import type { Promisable } from "../lib/types.ts";
import type { Actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";

/**
 * A worker constructor that runs a plain function against the task — for
 * fixtures, tests, and non-agentic logic that needs no process or network.
 *
 * @example
 * ```ts
 * const gate = deterministic(SizeGate, (task) => ({
 *   outcome: task.input.lines < 500 ? "passed" : "failed",
 * }));
 * ```
 */
export function deterministic<A extends Actor.Any, const Output extends Actor.OutputOf<A>>(
  actor: A,
  run: (task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>) => Output
): Actor.ImplementationOf<A>;

export function deterministic<A extends Actor.Any, const Output extends Actor.OutputOf<A>>(
  actor: A,
  run: (task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>) => PromiseLike<Output>
): Actor.ImplementationOf<A>;

export function deterministic<A extends Actor.Any>(
  actor: A,
  run: (task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>) => Promisable<Actor.OutputOf<A>>
): Actor.ImplementationOf<A> {
  return Object.freeze({
    ...actor,
    // @effect-diagnostics-next-line asyncFunction:off
    async run(task) {
      const raw = await run(task);
      return await validate(actor.contract.Output, raw, {
        label: "deterministic output",
        subject: actor.name,
      });
    },
  });
}

import { Kind, Meta } from "../lib/types.ts";
import type { Actor } from "./actor.ts";
import type { Task } from "./task.ts";

/** Binds an actor to a task: when it's eligible, what input it receives, how its output folds into context. */
export interface Assignment<A extends Actor.Any = Actor.Any, Context = unknown> {
  readonly [Kind]: "Assignment";
  readonly [Meta]: { Context: Context };
  readonly actor: A;
  /** Whether this assignment is eligible for the current task input; only consulted when a task has several. */
  readonly when: (task: Task.Input<Context, Actor.InputOf<A>>) => boolean;
  /** Derives the actor's input from context. */
  readonly input: (context: Context) => Actor.InputOf<A>;
  /** Folds the actor's output (and the input/context it ran against) into the next context. */
  readonly update: (step: Assignment.Step<Context, Actor.InputOf<A>, Actor.OutputOf<A>>) => Context;
}

export declare namespace Assignment {
  /** Contract-erased view of an assignment; what compilers work against. */
  export interface Any {
    readonly [Kind]: "Assignment";
    // oxlint-disable-next-line typescript/no-explicit-any
    readonly [Meta]: { Context: any };
    readonly actor: Actor.Any;
    // oxlint-disable-next-line typescript/no-explicit-any
    readonly when: (task: Task.Input<any, any>) => boolean;
    // oxlint-disable-next-line typescript/no-explicit-any
    readonly input: (context: any) => unknown;
    // oxlint-disable-next-line typescript/no-explicit-any
    readonly update: (step: Step<any, any, any>) => unknown;
  }

  export type ContextOf<A extends Assignment> = Actor.ContextOf<A["actor"]>;
  export type ActorsOf<A extends readonly Any[]> = readonly A[number]["actor"][];

  /** What `update` sees: the context and input a completed invocation ran against, plus its output. */
  export interface Step<Context, Input, Output> {
    readonly context: Context;
    readonly input: Input;
    readonly output: Output;
  }

  /** Optional overrides for `assign`; each defaults to always-eligible, no input, and unchanged context. */
  export interface Options<A extends Actor.Any> {
    readonly when?: (task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>) => boolean;
    readonly input?: (context: Actor.ContextOf<A>) => Actor.InputOf<A>;
    readonly update?: (
      step: Step<Actor.ContextOf<A>, Actor.InputOf<A>, Actor.OutputOf<A>>
    ) => Actor.ContextOf<A>;
  }
}

const alwaysEnabled = () => true;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- actors without input receive undefined
const noInput = () => undefined as never;
const keepContext = <Context>({ context }: { context: Context }): Context => context;

/**
 * Assigns an actor to a task. Give several assignments the same task to model
 * tiers (e.g. a cheap worker with an escalation): the first whose `when`
 * accepts the current input wins.
 *
 * @example
 * ```ts
 * task("review",
 *   assign(JuniorReviewer, { when: ({ meta }) => meta.retryCount === 0 }),
 *   assign(SeniorReviewer, { when: ({ meta }) => meta.retryCount > 0 })
 * );
 * ```
 */
export function assign<const A extends Actor.Any>(
  actor: A,
  options: Assignment.Options<A> = {}
): Assignment<A, Actor.ContextOf<A>> {
  const { when, input, update } = options;
  return Object.freeze({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    [Meta]: {} as unknown as { Context: Actor.ContextOf<A> },
    [Kind]: "Assignment" as const,
    actor,
    when: when ?? alwaysEnabled,
    input: input ?? noInput,
    update: update ?? keepContext,
  } satisfies Assignment<A, Actor.ContextOf<A>>);
}

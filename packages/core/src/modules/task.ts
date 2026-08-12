import { Kind, Meta } from "../lib/types.ts";
import type { Actor } from "./actor.ts";
import type { Assignment } from "./assignment.ts";

const Sink: unique symbol = Symbol.for("Veyor.Sink");

// TODO: support a machine calling itself to build a real factory
/** A named state in a machine, with the actor assignment(s) eligible to run there. */
export interface Task<
  Name extends string = string,
  Context = unknown,
  Assignments extends readonly Assignment.Any[] = readonly Assignment.Any[],
> {
  readonly [Kind]: "Task";
  readonly [Meta]: { Context: Context };
  readonly name: Name;
  readonly assignments: Assignments;
}

/** A terminal task: no assignments, no outgoing transitions — a machine run ends here. */
// oxlint-disable-next-line typescript/no-explicit-any -- ctx doesn't need to match against machine as it has no actor
export interface Sink<Name extends string = string, Context = any> extends Task<
  Name,
  Context,
  readonly []
> {
  readonly [Sink]: true;
}

export declare namespace Task {
  // oxlint-disable-next-line typescript/no-explicit-any
  export type Any = Task<string, any, readonly Assignment.Any[]>;
  export type Status = "completed" | "failed" | "cancelled";

  export type NamesOf<Tasks extends readonly Any[]> = Tasks[number]["name"];

  export type SinkNamesOf<Tasks extends readonly Any[]> = Extract<
    Tasks[number],
    { readonly [Sink]: true }
  >["name"];

  export type ActorsOf<Tasks extends readonly Any[]> = Assignment.ActorsOf<
    Tasks[number]["assignments"]
  >;
  export type OutcomesOf<T extends Any> = Actor.OutcomeOf<T["assignments"][number]["actor"]>;

  /** How many times the current task invocation has already been retried after a failure. */
  export interface ExecutionMeta {
    readonly retryCount: number;
  }

  /** What a worker's `run` receives: the derived input, live context, and this invocation's plumbing. */
  export interface Input<Context, Input> {
    readonly meta: ExecutionMeta;
    readonly context: Context;
    readonly input: Input;
    readonly signal: AbortSignal;
    /**
     * Narrates progress from inside the invocation — tool runs, edits,
     * thinking — to the run's observer as `activity` events. Optional:
     * deterministic workers stay silent; agentic adapters should report.
     */
    readonly report?: (detail: string, data?: unknown) => void;
  }
}

/**
 * Declares a task: a named state plus the actor assignment(s) that can run
 * there. Pass several assignments to model tiers — the first eligible one
 * (per its `when`) runs.
 *
 * @example
 * ```ts
 * task("review", assign(Reviewer));
 * ```
 */
export function task<
  const Name extends string,
  const Assignments extends readonly Assignment.Any[],
>(
  name: Name,
  ...actors: Assignments
): Task<Name, Assignment.ContextOf<Assignments[number]>, Assignments> {
  return Object.freeze({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    [Meta]: {} as unknown as { Context: Assignment.ContextOf<Assignments[number]> },
    [Kind]: "Task" as const,
    name,
    assignments: actors,
  } satisfies Task<Name, Assignment.ContextOf<Assignments[number]>, Assignments>);
}

/** Declares a sink: a terminal task with no assignments and no outgoing transitions. */
export function sink<const Name extends string>(name: Name): Sink<Name> {
  return Object.freeze({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    [Meta]: {} as unknown as { Context: never },
    [Kind]: "Task" as const,
    [Sink]: true,
    name,
    assignments: [],
  } satisfies Sink<Name>);
}

/** Whether a task is a sink (terminal, no assignments). */
export function isSink(task: Task.Any): task is Sink {
  return Sink in task;
}

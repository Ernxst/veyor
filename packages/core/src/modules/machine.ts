import type { StandardSchemaV1 } from "@standard-schema/spec";
import { getJsonSchema, type VeyorSchema } from "../lib/schema/index.ts";
import { Kind, Meta } from "../lib/types.ts";
import type { Actor } from "./actor.ts";
import { isSink, type Task } from "./task.ts";
import type { Transition } from "./transition.ts";

// TODO: prevent duplicate tasks and transitions at the type level
/** A compiled blueprint: tasks, the transitions between them, and the actors they need implementations for. */
export interface Machine<
  Context,
  Tasks extends readonly Task<string, Context>[],
  Initial extends Task.NamesOf<Tasks>,
  Transitions extends Transition.From<Tasks>,
> {
  readonly [Kind]: "Machine";
  readonly [Meta]: { Context: Context };
  readonly id: string;
  readonly initial: Initial;
  readonly tasks: Tasks;
  readonly transitions: Transitions;
  readonly retries: number;
  readonly actors: Task.ActorsOf<Tasks>;
  readonly contract: {
    readonly Context: VeyorSchema<unknown, Context>;
  };
}

export declare namespace Machine {
  /** Contract-erased view of a machine; what compilers work against. */
  export interface Any {
    readonly [Kind]: "Machine";
    // oxlint-disable-next-line typescript/no-explicit-any
    readonly [Meta]: { Context: any };
    readonly id: string;
    readonly initial: string;
    readonly tasks: readonly Task.Any[];
    readonly transitions: readonly Transition.Any[];
    readonly retries: number;
    readonly actors: readonly Actor.Any[];
    readonly contract: {
      readonly Context: VeyorSchema;
    };
  }

  export type ContextOf<M extends Any> = M[typeof Meta]["Context"];

  /** The shape `machine(...)` accepts: everything needed to compile and validate a blueprint. */
  export interface Definition<
    Context,
    Tasks extends readonly Task<string, Context>[],
    Initial extends Task.NamesOf<Tasks>,
    Transitions extends Transition.From<Tasks>,
  > {
    readonly id: string;
    readonly initial: Initial;
    readonly tasks: Tasks;
    readonly transitions: Transitions;
    /**
     * The context contract. Must be JSON-Schema-capable: natively capable
     * schemas and known vendors (valibot, typebox) are accepted raw and
     * upgraded on construction; others come through a schema adapter.
     */
    readonly context: StandardSchemaV1<unknown, Context>;
    /** How many times a failed task invocation is retried before the run fails. */
    readonly retries?: number;
  }

  /** A machine bound to its actor implementations — what `assemble` returns; `run` executes one pass. */
  export interface Impl<M extends Any> {
    readonly def: M;
    run(
      context: ContextOf<M>,
      options?: RunOptions
    ): Promise<Result<ContextOf<M>, Task.SinkNamesOf<M["tasks"]>>>;
  }

  export interface RunOptions {
    /** Receives progress events as the machine runs; the first slice of run history. */
    readonly observer?: (event: RunEvent) => void;
    /**
     * Events recorded from an earlier run of the same machine over the same
     * initial context. Invocations covered by the record return their
     * recorded outputs instead of running workers (re-emitted to the
     * observer with `replayed: true`); the first invocation past the record
     * runs live. A record that names a different actor than the machine
     * selects — a changed blueprint, or an original run whose retries
     * escalated across assignments — fails the run rather than replaying
     * wrong outputs.
     */
    readonly replay?: readonly RunEvent[];
  }

  export type RunEvent =
    | {
        readonly type: "invoke";
        readonly task: string;
        readonly actor: string;
        /** The invocation input derived from context by the assignment. */
        readonly input: unknown;
        /** Set when the concrete implementation is `interactive` — waiting on a human, not running unattended. */
        readonly interactive?: true;
        readonly replayed?: true;
      }
    | {
        /** Worker-reported progress from inside a running invocation. */
        readonly type: "activity";
        readonly task: string;
        readonly actor: string;
        readonly detail: string;
        readonly data?: unknown;
      }
    | {
        readonly type: "complete";
        readonly task: string;
        readonly actor: string;
        readonly outcome: string;
        /** The validated output the machine folded into context. */
        readonly output: unknown;
        readonly durationMs: number;
        readonly replayed?: true;
      }
    | {
        readonly type: "error";
        readonly task: string;
        readonly actor: string;
        readonly error: unknown;
        readonly durationMs: number;
      }
    | { readonly type: "retry"; readonly task: string; readonly attempt: number }
    | { readonly type: "transition"; readonly from: string; readonly to: string };

  /** Where a run finished: the sink task it landed on, and the final context. */
  export interface Result<Context, Sink extends string = string> {
    readonly task: Sink;
    readonly context: Context;
  }
}

/** A task name declared more than once collides silently in lookups keyed by name. */
function ensureUniqueTasks(id: string, tasks: readonly Task.Any[]): void {
  const seen = new Set<string>();
  for (const t of tasks) {
    if (seen.has(t.name)) {
      throw new Error(`machine "${id}": duplicate task name "${t.name}".`);
    }

    seen.add(t.name);
  }
}

function ensureValidInitial(id: string, initial: string, tasks: readonly Task.Any[]): void {
  if (!tasks.some((t) => t.name === initial)) {
    throw new Error(`machine "${id}": initial "${initial}" does not name a declared task.`);
  }
}

/** A transition endpoint that doesn't name a declared task, or that leaves a sink, is invalid. */
function ensureValidEndpoints(
  id: string,
  t: Transition.Any,
  names: ReadonlySet<string>,
  sinks: ReadonlySet<string>
): void {
  if (!names.has(t.from)) {
    throw new Error(`machine "${id}": transition from "${t.from}" does not name a declared task.`);
  }

  if (!names.has(t.to)) {
    throw new Error(`machine "${id}": transition to "${t.to}" does not name a declared task.`);
  }

  if (sinks.has(t.from)) {
    throw new Error(`machine "${id}": transition from "${t.from}" leaves a sink task.`);
  }
}

/**
 * Two *unconditional* transitions racing the same (from, on) pair leave the
 * route ambiguous -- no guard exists to prefer one over the other. A guarded
 * transition followed by an unguarded fallback on the same (from, on) is the
 * intended way to route by context, so it is left alone.
 */
function ensureUnambiguousRoute(
  id: string,
  t: Transition.Any,
  unconditionalRoutes: Set<string>
): void {
  if (t.when !== undefined) return;

  const route = t.from + "\0" + t.on;
  if (unconditionalRoutes.has(route)) {
    throw new Error(`machine "${id}": ambiguous transitions from "${t.from}" on "${t.on}".`);
  }

  unconditionalRoutes.add(route);
}

function ensureValidTransitions(
  id: string,
  tasks: readonly Task.Any[],
  transitions: readonly Transition.Any[]
): void {
  const names = new Set(tasks.map((t) => t.name));
  const sinks = new Set(tasks.filter(isSink).map((t) => t.name));
  const unconditionalRoutes = new Set<string>();

  for (const t of transitions) {
    ensureValidEndpoints(id, t, names, sinks);
    ensureUnambiguousRoute(id, t, unconditionalRoutes);
  }
}

/** Registers an actor by name, throwing if a different actor object already claimed that name. */
function registerActorName(id: string, byName: Map<string, Actor.Any>, actor: Actor.Any): void {
  const existing = byName.get(actor.name);
  if (existing === undefined) {
    byName.set(actor.name, actor);
  } else if (existing !== actor) {
    throw new Error(`machine "${id}": actor name "${actor.name}" is used by two different actors.`);
  }
}

/** The same actor object assigned to several tasks is fine; two different actors sharing a name is not. */
function ensureConsistentActorNames(id: string, tasks: readonly Task.Any[]): void {
  const byName = new Map<string, Actor.Any>();
  for (const t of tasks) {
    for (const assignment of t.assignments) {
      registerActorName(id, byName, assignment.actor);
    }
  }
}

function ensureValid(
  id: string,
  initial: string,
  tasks: readonly Task.Any[],
  transitions: readonly Transition.Any[]
): void {
  ensureUniqueTasks(id, tasks);
  ensureValidInitial(id, initial, tasks);
  ensureValidTransitions(id, tasks, transitions);
  ensureConsistentActorNames(id, tasks);
}

/**
 * Declares a machine: tasks, the transitions between them, and the context
 * contract they share. Validates task names, transition endpoints, and actor
 * name collisions at definition time — throws on a malformed blueprint.
 * Bind actor implementations with `assemble` before running it.
 *
 * @example
 * ```ts
 * const Blueprint = machine({
 *   id: "review",
 *   initial: "work",
 *   context: schema(Schema.Struct({ diff: Schema.String })),
 *   tasks: [task("work", assign(Reviewer)), sink("done")],
 *   transitions: [transition("work", "done", { on: "approved" })],
 * });
 * ```
 */
export function machine<
  Context,
  const Tasks extends readonly Task<string, Context>[],
  const Initial extends Task.NamesOf<Tasks>,
  const Transitions extends Transition.From<Tasks>,
>(
  definition: Machine.Definition<Context, Tasks, Initial, Transitions>
): Machine<Context, Tasks, Initial, Transitions> {
  ensureValid(definition.id, definition.initial, definition.tasks, definition.transitions);

  return Object.freeze({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    [Meta]: {} as unknown as { Context: Context },
    [Kind]: "Machine" as const,
    id: definition.id,
    initial: definition.initial,
    tasks: definition.tasks,
    transitions: definition.transitions,
    retries: definition.retries ?? 2,
    actors: definition.tasks.flatMap((t) => t.assignments.map((a) => a.actor)),
    contract: Object.freeze({ Context: getJsonSchema(definition.context) }),
  } satisfies Machine<Context, Tasks, Initial, Transitions>);
}

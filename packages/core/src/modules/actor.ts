import type { StandardSchemaV1 } from "@standard-schema/spec";
import { getJsonSchema, type VeyorSchema } from "../lib/schema/index.ts";
import { Kind, Meta } from "../lib/types.ts";
import type { Task } from "./task.ts";

/** A role in a machine — a name plus the contracts its implementation must honor; no `run` behavior yet. */
export interface Actor<
  Name extends string = string,
  Context = unknown,
  Input = unknown,
  Output extends Actor.Result = Actor.Result,
> {
  readonly [Kind]: "Actor";
  readonly [Meta]: { Context: Context; Input: Input; Output: Output };
  readonly name: Name;
  readonly contract: {
    readonly Context: VeyorSchema<unknown, Context> | undefined;
    readonly Input: VeyorSchema<unknown, Input>;
    readonly Output: VeyorSchema<unknown, Output>;
  };
}

export declare namespace Actor {
  // oxlint-disable-next-line typescript/no-explicit-any
  export type Any = Actor<string, any, any, any>;
  export type ContextOf<A extends Any> = A[typeof Meta]["Context"];
  export type InputOf<A extends Any> = A[typeof Meta]["Input"];
  export type OutputOf<A extends Any> = A[typeof Meta]["Output"];
  export type OutcomeOf<A extends Actor.Any> = Actor.OutputOf<A>["outcome"];

  /** The minimum shape of an actor's output: every result names the outcome a transition routes on. */
  export interface Result<Outcome extends string = string> {
    readonly outcome: Outcome;
  }

  /** An actor bound to a concrete `run` — what worker constructors (`command`, `http`, `deterministic`, ...) produce. */
  export interface Impl<
    Name extends string = string,
    Context = unknown,
    Input = unknown,
    Output extends Actor.Result = Actor.Result,
  > extends Actor<Name, Context, Input, Output> {
    readonly run: (task: Task.Input<Context, Input>) => Promise<Output>;
    /** Flags a worker that waits on a human at a terminal (e.g. `prompt()`), rather than running unattended. */
    readonly interactive?: true;
  }

  /** Maps a tuple of actor declarations to the tuple of implementations `assemble` expects. */
  export type ImplementationsOf<Actors extends readonly Any[]> = Actors[number] extends infer A
    ? A extends Any
      ? ImplementationOf<A>
      : never
    : never;

  /** The implementations argument shape `assemble` accepts for a machine's declared actors. */
  export type Assemble<Actors extends readonly Any[]> = readonly ImplementationsOf<Actors>[];

  /** The implementation type for a single actor declaration. */
  export type ImplementationOf<A extends Any> = Actor.Impl<
    A["name"],
    ContextOf<A>,
    InputOf<A>,
    OutputOf<A>
  >;
}

/**
 * Declares an actor: a name plus input/output/context contracts. Bind it to
 * behavior with a worker constructor (`command`, `http`, `deterministic`, ...)
 * before assigning it to a task.
 *
 * @example
 * ```ts
 * const Reviewer = actor("reviewer", {
 *   input: schema(Schema.Struct({ diff: Schema.String })),
 *   output: schema(Schema.Struct({ outcome: Schema.Literals(["approved", "rejected"]) })),
 * });
 * ```
 */
export function actor<
  const Name extends string,
  Input,
  Output extends Actor.Result,
  Context = unknown,
>(
  name: Name,
  contract: {
    input: StandardSchemaV1<unknown, Input>;
    output: StandardSchemaV1<unknown, Output>;
    context?: StandardSchemaV1<unknown, Context>;
  }
): Actor<Name, Context, Input, Output> {
  return Object.freeze({
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    [Meta]: {} as unknown as {
      Context: Context;
      Input: Input;
      Output: Output;
    },
    [Kind]: "Actor" as const,
    name,
    contract: Object.freeze({
      Context: contract.context === undefined ? undefined : getJsonSchema(contract.context),
      Input: getJsonSchema(contract.input),
      Output: getJsonSchema(contract.output),
    }),
  } satisfies Actor<Name, Context, Input, Output>);
}

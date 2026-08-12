import type { Actor } from "../modules/actor.ts";

/** Options every worker constructor shares; adapter options extend this. */
export interface WorkerOptions {
  /** Appended system-level guidance for the worker. */
  readonly instructions?: string;
  /** Working directory the worker operates in. */
  readonly cwd?: string;
  /** Generous wall-clock ceiling, not a deadline: the invocation is killed and rejects when exceeded. */
  readonly timeoutMs?: number;
}

/** A worker constructor: binds an actor to a concrete implementation. */
export interface Worker<in out Options> {
  <A extends Actor.Any>(
    actor: A,
    ...args: RequiredKeys<Options> extends never ? [options?: Options] : [options: Options]
  ): Actor.ImplementationOf<A>;
}

/** Keys of `O` that are neither optional nor `undefined`-typed. */
type RequiredKeys<O> = {
  [K in keyof O]-?: undefined extends O[K] ? never : K;
}[keyof O];

/** `Options` with every key `D` supplies made optional (still overridable per call). */
export type PresetOptions<Options, D extends Partial<Options>> = Omit<Options, keyof D> &
  Partial<Pick<Options, Extract<keyof D, keyof Options>>>;

/**
 * Binds a worker constructor's defaults, returning a constructor with those
 * options made optional — a per-call `options` still overrides them.
 *
 * @example
 * ```ts
 * const claudeInRepo = preset(claude, { cwd: "/repo", effort: "high" });
 * const worker = claudeInRepo(MyActor, { effort: "low" }); // cwd stays "/repo"
 * ```
 */
export function preset<Options, const D extends Partial<Options>>(
  worker: Worker<Options>,
  defaults: D
): Worker<PresetOptions<Options, D>> {
  return ((actor: Actor.Any, options?: PresetOptions<Options, D>) =>
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the merge is exactly `Options` at runtime; `PresetOptions` only relaxes which keys the caller must supply
    worker(actor, { ...defaults, ...options } as Options)) as Worker<PresetOptions<Options, D>>;
}

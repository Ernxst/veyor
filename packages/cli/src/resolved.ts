import type { Machine } from "@veyorhq/core";
import type { VeyorConfig } from "./config.ts";
import { buildArgs, type BuiltArg } from "./lift.ts";

/**
 * Everything the CLI derives from a `VeyorConfig` before any subcommand
 * runs: the blueprint (resolved once from the first assembly, seed 0), its
 * context JSON schema, the compiled arg specs, and the seeded assembly name
 * `veyor simulate` defaults to. Each of run/simulate/inspect used to
 * rediscover these facts independently; resolving once here keeps them in
 * sync and avoids re-invoking seed-parameterized factories per command.
 */
export interface ResolvedConfig {
  readonly config: VeyorConfig;
  readonly machine: Machine.Any;
  readonly jsonSchema: Record<string, unknown>;
  readonly built: readonly BuiltArg[];
  readonly seededName: string | undefined;
}

export function resolveConfig(config: VeyorConfig): ResolvedConfig {
  const machine = blueprintOf(config);
  const jsonSchema = machine.contract.Context["~standard"].jsonSchema.input({
    target: "draft-2020-12",
  });
  const built = buildArgs(config, jsonSchema);
  const seededName = soleSeededName(config);

  return { config, machine, jsonSchema, built, seededName };
}

/** The machine definition every assembly of a config implements. */
function blueprintOf(config: VeyorConfig): Machine.Any {
  const assembly = Object.values(config.assemblies).at(0);
  if (assembly === undefined) {
    throw new Error("veyor.config: declare at least one assembly.");
  }

  return (typeof assembly === "function" ? assembly(0) : assembly).def;
}

/**
 * The seeded assembly `veyor simulate` defaults to — defined only when
 * exactly one assembly is seed-parameterized.
 */
function soleSeededName(config: VeyorConfig): string | undefined {
  const seeded = Object.entries(config.assemblies).filter(
    ([, assembly]) => typeof assembly === "function"
  );
  return seeded.length === 1 ? seeded[0]?.[0] : undefined;
}

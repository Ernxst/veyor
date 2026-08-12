import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { ParseOptions } from "effect/SchemaAST";
import type { VeyorSchema } from "./index.ts";

/** The Effect schema shape this module accepts: an object codec decodable from `unknown`. */
export type EffectSchema = Schema.Codec<unknown, Record<string, unknown>, never, unknown>;

/** A schema for arbitrary JSON-parsed values, used to build `JsonStringify`/`JsonParse`. */
export const UnknownFromJsonString: Schema.fromJsonString<Schema.Unknown> = Schema.fromJsonString(
  Schema.Unknown
);

/** Encodes any value to a JSON string, failing with a `Schema.SchemaError` if it isn't JSON-serializable. */
export const JsonStringify: (
  input: unknown,
  options?: ParseOptions
) => Effect.Effect<string, Schema.SchemaError, never> =
  Schema.encodeUnknownEffect(UnknownFromJsonString);

/** Parses a JSON string, failing with a `Schema.SchemaError` on invalid JSON. */
export const JsonParse: (
  input: unknown,
  options?: ParseOptions
) => Effect.Effect<unknown, Schema.SchemaError, never> =
  Schema.decodeUnknownEffect(UnknownFromJsonString);

/** Whether a value is an Effect `Schema`. */
export const isEffectSchema = (value: unknown): value is EffectSchema => Schema.isSchema(value);

/**
 * Brings an Effect schema into a Veyor contract (Standard Schema + JSON
 * Schema) — Effect schemas aren't natively Standard Schema compatible, so
 * actor/machine `contract`/`context` fields need this adapter rather than
 * the raw schema.
 *
 * @example
 * ```ts
 * const Output = schema(Schema.Struct({ outcome: Schema.Literal("done") }));
 * ```
 */
export function schema<A>(value: Schema.ConstraintDecoder<A>): VeyorSchema<unknown, A> {
  return Object.assign(Schema.toStandardSchemaV1(value), Schema.toStandardJSONSchemaV1(value));
}

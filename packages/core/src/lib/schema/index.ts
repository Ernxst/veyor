import type { StandardSchemaV1, StandardJSONSchemaV1 } from "@standard-schema/spec";
import { isTypeboxSchema, typebox } from "./typebox.ts";
import { isValibotSchema, valibot } from "./valibot.ts";

/** A schema that can both validate (Standard Schema) and describe itself as JSON Schema — what actor/machine contracts require. */
export type VeyorSchema<I = unknown, O = I> = StandardSchemaV1<I, O> & StandardJSONSchemaV1<I, O>;

function hasJsonSchema(schema: StandardSchemaV1): schema is VeyorSchema {
  const standard: unknown = schema["~standard"];
  return typeof standard === "object" && standard !== null && "jsonSchema" in standard;
}

/**
 * Upgrades a Standard Schema to a JSON-Schema-capable Veyor schema: already
 * capable schemas pass through, known vendors (valibot, typebox) are upgraded
 * in place, anything else fails at definition time. Effect schemas are not
 * natively Standard Schema compatible — bring those through `schema()` from
 * `@veyorhq/core/schema/effect`.
 */
export function getJsonSchema<I, O>(schema: StandardSchemaV1<I, O>): VeyorSchema<I, O> {
  if (hasJsonSchema(schema)) return schema as VeyorSchema<I, O>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- upgrades preserve I/O
  if (isValibotSchema(schema)) return valibot(schema) as unknown as VeyorSchema<I, O>;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- upgrades preserve I/O
  if (isTypeboxSchema(schema)) return typebox(schema) as unknown as VeyorSchema<I, O>;

  throw new Error(
    "This schema does not support JSON Schema generation. " +
      "Use a natively capable schema (valibot, typebox) or a @veyorhq/core schema adapter."
  );
}

/**
 * A JSON schema made safe for structured-output APIs, paired with the
 * function that recovers the original value from an API response shaped by
 * it. Produced by {@link envelopeJsonSchema}.
 */
export interface EnvelopedJsonSchema {
  /**
   * The API-safe schema: the original when its root was already a plain
   * `type: "object"` schema, otherwise the original nested under a required
   * `result` property (with any root `$schema`/`definitions`/`$defs` kept at
   * the document root so `$ref` pointers stay valid).
   */
  readonly schema: Record<string, unknown>;
  /**
   * Recovers the actor's output from a value produced against `schema` —
   * unwraps `result` when the schema was enveloped, identity otherwise.
   */
  readonly unwrap: (value: unknown) => unknown;
}

const ENVELOPE_KEY = "result";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainObjectRoot(jsonSchema: unknown): jsonSchema is Record<string, unknown> {
  return (
    isRecord(jsonSchema) &&
    jsonSchema.type === "object" &&
    !("anyOf" in jsonSchema) &&
    !("oneOf" in jsonSchema) &&
    !("allOf" in jsonSchema)
  );
}

function envelopedSchema(root: Record<string, unknown>): Record<string, unknown> {
  const { $schema, definitions, $defs, ...rest } = root;
  const hoisted: Record<string, unknown> = {};
  if ($schema !== undefined) hoisted["$schema"] = $schema;
  if (definitions !== undefined) hoisted["definitions"] = definitions;
  if ($defs !== undefined) hoisted["$defs"] = $defs;
  return {
    ...hoisted,
    type: "object",
    properties: { [ENVELOPE_KEY]: rest },
    required: [ENVELOPE_KEY],
    additionalProperties: false,
  };
}

function unwrapEnvelope(value: unknown): unknown {
  if (isRecord(value) && ENVELOPE_KEY in value) return value[ENVELOPE_KEY];
  return value;
}

/**
 * Envelopes a JSON schema for structured-output APIs that require a plain
 * `type: "object"` root (Anthropic custom tools, OpenAI strict structured
 * outputs — both reject union roots). A schema whose root is already a plain
 * object passes through untouched; any other root — a union, a primitive, an
 * array — is nested under a required `result` property, and `unwrap` peels
 * the API's `{ result: ... }` back to the original shape before contract
 * validation.
 *
 * @example An outcome union survives a structured-output API
 * ```ts
 * const enveloped = envelopeJsonSchema({ anyOf: [approved, rejected] });
 * // enveloped.schema — { type: "object", properties: { result: { anyOf: [...] } }, required: ["result"] }
 * // enveloped.unwrap({ result: { outcome: "approved" } }) — { outcome: "approved" }
 * ```
 */
export function envelopeJsonSchema(jsonSchema: unknown): EnvelopedJsonSchema {
  if (isPlainObjectRoot(jsonSchema)) {
    return Object.freeze({ schema: jsonSchema, unwrap: (value: unknown): unknown => value });
  }

  const root = isRecord(jsonSchema) ? jsonSchema : {};
  return Object.freeze({ schema: envelopedSchema(root), unwrap: unwrapEnvelope });
}

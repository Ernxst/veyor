import type { StandardSchemaV1 } from "@standard-schema/spec";

/**
 * Validates `value` against a Standard Schema, resolving to the decoded
 * value or rejecting with an error naming `labels.label` (what kind of value
 * this is, e.g. "command output") and `labels.subject` (whose it is, e.g. the
 * actor name) — the two together read as "the command output for reviewer".
 *
 * @example
 * ```ts
 * const output = await validate(actor.contract.Output, raw, { label: "command output", subject: actor.name });
 * ```
 */
// @effect-diagnostics-next-line asyncFunction:off
export async function validate<T>(
  schema: StandardSchemaV1<T>,
  value: unknown,
  labels: { readonly label: string; readonly subject: string }
): Promise<T> {
  const result = await schema["~standard"].validate(value);
  if (result.issues !== undefined) {
    throw new Error(
      `The ${labels.label} for "${labels.subject}" does not match its schema: ${JSON.stringify(value)}`,
      {
        cause: result.issues,
      }
    );
  }

  return result.value;
}

// @effect-diagnostics asyncFunction:off
import { Type } from "@sinclair/typebox";
import type { StandardSchemaV1 } from "@standard-schema/spec";
import * as Schema from "effect/Schema";
import * as v from "valibot";
import { describe, expect, it } from "vitest";
import { schema as effectSchema } from "./schema/effect.ts";
import { envelopeJsonSchema, getJsonSchema } from "./schema/index.ts";
import { typebox } from "./schema/typebox.ts";
import { valibot } from "./schema/valibot.ts";
import { validate } from "./schema/validate.ts";

describe("schema adapters", () => {
  it("validates Effect schemas and exposes their output JSON Schema", async () => {
    const contract = effectSchema(Schema.Struct({ name: Schema.String }));

    await expect(
      validate(contract, { name: "Veyor" }, { label: "input", subject: "writer" })
    ).resolves.toStrictEqual({
      name: "Veyor",
    });
    await expect(
      validate(contract, { name: 1 }, { label: "input", subject: "writer" })
    ).rejects.toThrow('The input for "writer" does not match its schema: {"name":1}');
    expect(contract["~standard"].jsonSchema.output({ target: "draft-2020-12" })).toMatchObject({
      properties: { name: { type: "string" } },
      required: ["name"],
      type: "object",
    });
  });

  it("adapts TypeBox schemas for validation and JSON Schema generation", async () => {
    const contract = typebox(Type.Object({ attempts: Type.Integer({ minimum: 0 }) }));

    await expect(
      validate(contract, { attempts: 2 }, { label: "context", subject: "factory" })
    ).resolves.toStrictEqual({
      attempts: 2,
    });
    await expect(
      validate(contract, { attempts: -1 }, { label: "context", subject: "factory" })
    ).rejects.toThrow('The context for "factory" does not match its schema: {"attempts":-1}');
    expect(contract["~standard"].jsonSchema.output({ target: "draft-2020-12" })).toMatchObject({
      properties: { attempts: { minimum: 0, type: "integer" } },
      type: "object",
    });
  });

  it("upgrades native Valibot and TypeBox contracts at the JSON Schema boundary", async () => {
    const valibotContract = getJsonSchema(v.object({ name: v.string() }));
    // @ts-expect-error TypeBox supports Standard Schema at runtime but omits it from this type.
    const typeboxContract = getJsonSchema(Type.Object({ name: Type.String() }));

    await expect(
      validate(valibotContract, { name: "Veyor" }, { label: "input", subject: "writer" })
    ).resolves.toStrictEqual({
      name: "Veyor",
    });
    await expect(
      validate(typeboxContract, { name: "Veyor" }, { label: "input", subject: "writer" })
    ).resolves.toStrictEqual({
      name: "Veyor",
    });
    expect(
      valibotContract["~standard"].jsonSchema.output({ target: "draft-2020-12" })
    ).toMatchObject({
      properties: { name: { type: "string" } },
      type: "object",
    });
    expect(
      typeboxContract["~standard"].jsonSchema.output({ target: "draft-2020-12" })
    ).toMatchObject({
      properties: { name: { type: "string" } },
      type: "object",
    });
  });

  it("keeps the direct Valibot adapter JSON-Schema-capable", () => {
    // @ts-expect-error The adapter must accept ordinary Valibot object schemas, not just AnySchema.
    const contract = valibot(v.object({ enabled: v.boolean() }));

    expect(contract["~standard"].jsonSchema.output({ target: "draft-2020-12" })).toMatchObject({
      properties: { enabled: { type: "boolean" } },
      type: "object",
    });
  });

  it("rejects Standard Schema contracts that cannot generate JSON Schema", () => {
    const unsupported: StandardSchemaV1 = {
      "~standard": {
        vendor: "test",
        version: 1,
        validate: () => ({ value: undefined }),
      },
    };

    expect(() => getJsonSchema(unsupported)).toThrow(
      "This schema does not support JSON Schema generation."
    );
  });
});

describe("envelopeJsonSchema", () => {
  it("passes a plain object root through untouched, with identity unwrap", () => {
    const root = { type: "object", properties: { name: { type: "string" } } };

    const enveloped = envelopeJsonSchema(root);

    expect(enveloped.schema).toBe(root);
    expect(enveloped.unwrap({ name: "Veyor" })).toStrictEqual({ name: "Veyor" });
  });

  it("envelopes a union root under a required result property and unwraps it", () => {
    const contract = effectSchema(
      Schema.Union([
        Schema.Struct({ outcome: Schema.Literal("approved") }),
        Schema.Struct({ outcome: Schema.Literal("rejected"), reason: Schema.String }),
      ])
    );

    const enveloped = envelopeJsonSchema(
      contract["~standard"].jsonSchema.output({ target: "draft-07" })
    );

    expect(enveloped.schema).toMatchObject({
      type: "object",
      required: ["result"],
      additionalProperties: false,
    });
    expect(JSON.stringify(enveloped.schema)).toContain('"anyOf"');
    expect(enveloped.unwrap({ result: { outcome: "approved" } })).toStrictEqual({
      outcome: "approved",
    });
  });

  it("keeps root definitions at the document root so $ref pointers stay valid", () => {
    const enveloped = envelopeJsonSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: { Item: { type: "object" } },
      anyOf: [{ $ref: "#/definitions/Item" }],
    });

    expect(enveloped.schema).toMatchObject({
      $schema: "http://json-schema.org/draft-07/schema#",
      definitions: { Item: { type: "object" } },
      type: "object",
      properties: { result: { anyOf: [{ $ref: "#/definitions/Item" }] } },
      required: ["result"],
    });
    expect(enveloped.schema).not.toHaveProperty(["properties", "result", "definitions"]);
  });

  it("envelopes non-object roots (primitives, missing type)", () => {
    const enveloped = envelopeJsonSchema({ type: "string" });

    expect(enveloped.schema).toMatchObject({
      type: "object",
      properties: { result: { type: "string" } },
      required: ["result"],
    });
    expect(enveloped.unwrap({ result: "done" })).toBe("done");
    expect(enveloped.unwrap("not-enveloped")).toBe("not-enveloped");
  });
});

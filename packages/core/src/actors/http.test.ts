// @effect-diagnostics asyncFunction:off globalTimers:off newPromise:off
// @effect-diagnostics-next-line nodeBuiltinImport:off -- test fixture spins up a real server to exercise the actor
import { createServer, type Server } from "node:http";
import * as Schema from "effect/Schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { schema } from "../lib/schema/effect.ts";
import { actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";
import { http } from "./http.ts";

const Empty = schema(Schema.Struct({}));

const Check = actor("check", {
  input: Empty,
  output: schema(
    Schema.Union([
      Schema.Struct({ outcome: Schema.Literal("ok"), body: Schema.Unknown }),
      Schema.Struct({ outcome: Schema.Literal("rejected"), status: Schema.Finite }),
    ])
  ),
});

function taskInput(
  overrides: Partial<Task.Input<unknown, object>> = {}
): Task.Input<unknown, object> {
  return {
    context: undefined,
    input: {},
    meta: { retryCount: 0 },
    signal: new AbortController().signal,
    ...overrides,
  };
}

let server: Server;
let url: string;

beforeEach(async () => {
  server = createServer((req, res) => {
    if (req.url === "/slow") {
      // oxlint-disable-next-line vitest-js/no-test-timers -- simulates a slow upstream server, not test pacing
      setTimeout(() => res.end("late"), 5000);
      return;
    }

    if (req.url === "/error") {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ reason: "broken" }));
      return;
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ hello: "world" }));
  });

  const { promise, resolve } = Promise.withResolvers<void>();
  server.listen(0, "127.0.0.1", resolve);
  await promise;

  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("expected a TCP address");
  url = `http://127.0.0.1:${address.port}`;
});

afterEach(async () => {
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  server.close((error) => (error === undefined ? resolve() : reject(error)));
  await promise;
});

describe("http", () => {
  it("parses a JSON response and maps it onto the output contract", async () => {
    const check = http(Check, {
      request: () => ({ url }),
      result: (response) => ({ outcome: "ok", body: response.body }),
    });

    await expect(check.run(taskInput())).resolves.toStrictEqual({
      outcome: "ok",
      body: { hello: "world" },
    });
  });

  it("hands a non-2xx response to the mapper instead of throwing", async () => {
    const check = http(Check, {
      request: () => ({ url: `${url}/error` }),
      result: (response) =>
        response.status >= 200 && response.status < 300
          ? { outcome: "ok", body: response.body }
          : { outcome: "rejected", status: response.status },
    });

    await expect(check.run(taskInput())).resolves.toStrictEqual({
      outcome: "rejected",
      status: 500,
    });
  });

  it("rejects when the timeout ceiling is exceeded", async () => {
    const check = http(Check, {
      request: () => ({ url: `${url}/slow` }),
      timeoutMs: 50,
      result: (response) => ({ outcome: "ok", body: response.body }),
    });

    await expect(check.run(taskInput())).rejects.toThrow(
      'HTTP actor "check" exceeded its 50ms ceiling.'
    );
  });

  it("fails schema validation when the mapper's output doesn't match the contract", async () => {
    const check = http(Check, {
      request: () => ({ url }),
      // oxlint-disable-next-line typescript/no-explicit-any typescript/no-unsafe-type-assertion -- deliberately invalid mapper output
      result: () => ({ outcome: "unknown" }) as any,
    });

    await expect(check.run(taskInput())).rejects.toThrow(
      'The http output for "check" does not match its schema'
    );
  });
});

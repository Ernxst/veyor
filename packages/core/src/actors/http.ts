import { NodeHttpClient } from "@effect/platform-node";
import * as Effect from "effect/Effect";
import type { Headers as EffectHeaders } from "effect/unstable/http/Headers";
import * as HttpBody from "effect/unstable/http/HttpBody";
import * as HttpClient from "effect/unstable/http/HttpClient";
import * as HttpClientRequest from "effect/unstable/http/HttpClientRequest";
import type { HttpClientResponse } from "effect/unstable/http/HttpClientResponse";
import * as HttpMethod from "effect/unstable/http/HttpMethod";
import { validate } from "../lib/schema/validate.ts";
import type { Promisable } from "../lib/types.ts";
import type { Actor } from "../modules/actor.ts";
import type { Task } from "../modules/task.ts";
import { WorkerTimeoutError } from "./errors.ts";
import type { WorkerOptions } from "./worker.ts";

/** A finished HTTP response. A non-2xx `status` is not itself an error — `result` decides what it means. */
export interface HttpResult {
  readonly status: number;
  readonly headers: Headers;
  readonly body: unknown;
}

/** The request to send; `method` defaults to `POST` when `body` is set, `GET` otherwise. */
export interface HttpRequest {
  readonly url: string | URL;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  /** string/Uint8Array are sent as-is; anything else is JSON-encoded with a json content-type unless the caller already set one. */
  readonly body?: unknown;
}

export interface HttpOptions<A extends Actor.Any> extends Pick<WorkerOptions, "timeoutMs"> {
  /** Derives the outgoing request from the task. */
  readonly request: (task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>) => HttpRequest;
  /** Maps the finished response to a value validated against the actor's output contract. */
  readonly result: (
    response: HttpResult,
    task: Task.Input<Actor.ContextOf<A>, Actor.InputOf<A>>
  ) => Promisable<unknown>;
}

const currentTimeMillis = Effect.clockWith((clock) =>
  Effect.succeed(clock.currentTimeMillisUnsafe())
);

/**
 * A worker constructor that runs an actor as a single HTTP request: `request`
 * derives it from the task, and `result` maps the response to the actor's
 * output contract.
 *
 * @example
 * ```ts
 * const check = http(StatusCheck, {
 *   request: (task) => ({ url: `https://api.example.com/checks/${task.input.id}` }),
 *   timeoutMs: 10_000,
 *   result: (r) => ({ outcome: r.status === 200 ? "ok" : "failed" }),
 * });
 * ```
 */
export function http<A extends Actor.Any>(
  actor: A,
  options: HttpOptions<A>
): Actor.ImplementationOf<A> {
  return Object.freeze({
    ...actor,
    run(task) {
      const program = Effect.gen(function* () {
        const request = options.request(task);
        const built = buildRequest(request);

        task.report?.(`${built.method} ${String(request.url)}`);
        const startedAt = yield* currentTimeMillis;

        const response = yield* HttpClient.execute(built);
        const body = yield* readBody(response);

        const elapsedMs = (yield* currentTimeMillis) - startedAt;
        task.report?.(`${response.status} in ${elapsedMs}ms`);

        return { status: response.status, headers: toWebHeaders(response.headers), body };
      }).pipe(Effect.provide(NodeHttpClient.layerUndici));

      const timeoutMs = options.timeoutMs;
      const bounded =
        timeoutMs === undefined
          ? program
          : program.pipe(
              Effect.timeoutOrElse({
                duration: timeoutMs,
                orElse: () => Effect.fail(WorkerTimeoutError({ actor: actor.name, timeoutMs })),
              })
            );

      return Effect.runPromise(bounded, { signal: task.signal })
        .catch((error: unknown) => {
          throw task.signal.aborted ? new Error(`HTTP actor "${actor.name}" was aborted.`) : error;
        })
        .then((result) => options.result(result, task))
        .then((raw) =>
          validate(actor.contract.Output, raw, { label: "http output", subject: actor.name })
        );
    },
  });
}

function buildRequest(request: HttpRequest): HttpClientRequest.HttpClientRequest {
  const method = normalizeMethod(request.method ?? (request.body !== undefined ? "POST" : "GET"));
  const body = encodeBody(request.body, existingContentType(request.headers));

  return HttpClientRequest.make(method)(request.url, { headers: request.headers, body });
}

function normalizeMethod(method: string): HttpMethod.HttpMethod {
  const upper = method.toUpperCase();
  if (HttpMethod.isHttpMethod(upper)) return upper;
  throw new Error(`Unsupported HTTP method "${method}".`);
}

function existingContentType(
  headers: Readonly<Record<string, string>> | undefined
): string | undefined {
  if (headers === undefined) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "content-type") return value;
  }
  return undefined;
}

function encodeBody(body: unknown, contentType: string | undefined): HttpBody.HttpBody {
  if (body === undefined) return HttpBody.empty;
  if (typeof body === "string") return HttpBody.text(body, contentType);
  if (body instanceof Uint8Array) return HttpBody.uint8Array(body, contentType);
  return HttpBody.jsonUnsafe(body, contentType ?? "application/json");
}

function readBody(response: HttpClientResponse) {
  const contentType = response.headers["content-type"] ?? "";
  return contentType.includes("json") ? response.json : response.text;
}

function toWebHeaders(headers: EffectHeaders): Headers {
  const output = new Headers();
  for (const [key, value] of Object.entries(headers)) {
    if (typeof value === "string") output.set(key, value);
  }
  return output;
}

// @effect-diagnostics asyncFunction:off globalTimers:off
import { actor } from "@veyorhq/core";
import type { Task } from "@veyorhq/core";
import { schema } from "@veyorhq/core/schema/effect";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type { ChildProcess } from "effect/unstable/process";
import { ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect, it } from "vitest";
import type { ClaudeOptions } from "./claude.ts";
import { claude } from "./claude.ts";

/**
 * Drives `claude()` entirely through a scripted `ChildProcessSpawner`, with
 * no real `claude` CLI installed — proving the shared `runProcess` test seam
 * (`process.ts`'s `services` layer) works across a package boundary. Reached
 * via the `services` option, `ClaudeOptions`'s documented test seam.
 */
function fakeSpawner(stdoutLines: readonly string[]): {
  readonly layer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly commands: ChildProcess.StandardCommand[];
} {
  const commands: ChildProcess.StandardCommand[] = [];
  const encoder = new TextEncoder();

  const spawn: Parameters<typeof ChildProcessSpawner.make>[0] = (command) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // `claude()` always spawns via `ChildProcess.make`, which only ever produces a `StandardCommand`.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        commands.push(command as ChildProcess.StandardCommand);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(true),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: Stream.succeed(encoder.encode(stdoutLines.join("\n"))),
          stderr: Stream.empty,
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
      () => Effect.void
    );

  return {
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
    commands,
  };
}

const Output = schema(Schema.Struct({ outcome: Schema.Literal("done") }));
const Reviewer = actor("reviewer", { input: schema(Schema.Struct({})), output: Output });

function taskInput(report: (detail: string, data?: unknown) => void): Task.Input<unknown, object> {
  return {
    context: undefined,
    input: {},
    meta: { retryCount: 0 },
    signal: new AbortController().signal,
    report,
  };
}

describe("claude (scripted spawner lifecycle)", () => {
  it("narrates a stream-json session and extracts/validates the structured output", async () => {
    const session = fakeSpawner([
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "tool_use", name: "Read", input: { file_path: "x.ts" } }] },
      }),
      JSON.stringify({
        type: "user",
        message: { content: [{ type: "tool_result", is_error: false }] },
      }),
      JSON.stringify({
        type: "result",
        is_error: false,
        structured_output: { outcome: "done" },
        usage: { input_tokens: 1200, output_tokens: 340 },
        total_cost_usd: 0.0123,
      }),
    ]);

    const reports: string[] = [];
    const options: ClaudeOptions = { model: "claude-test", services: session.layer };
    const ReviewerImpl = claude(Reviewer, options);

    const result = await ReviewerImpl.run(taskInput((detail) => reports.push(detail)));

    expect(result).toStrictEqual({ outcome: "done" });
    expect(reports).toContainEqual("tool: Read (x.ts)");
    expect(reports).toContainEqual("tool done");
    expect(reports).toContainEqual("usage: 1.2k in / 340 out tokens ($0.0123)");
    expect(session.commands).toHaveLength(1);
    expect(session.commands[0]?.command).toBe("claude");
  });

  it("envelopes a union output schema and unwraps the result before validation", async () => {
    const UnionOutput = schema(
      Schema.Union([
        Schema.Struct({ outcome: Schema.Literal("approved") }),
        Schema.Struct({ outcome: Schema.Literal("rejected"), reason: Schema.String }),
      ])
    );
    const Judge = actor("judge", { input: schema(Schema.Struct({})), output: UnionOutput });

    const session = fakeSpawner([
      JSON.stringify({
        type: "result",
        is_error: false,
        structured_output: { result: { outcome: "approved" } },
      }),
    ]);

    const options: ClaudeOptions = { model: "claude-test", services: session.layer };
    const JudgeImpl = claude(Judge, options);

    const result = await JudgeImpl.run(taskInput(() => {}));

    expect(result).toStrictEqual({ outcome: "approved" });

    const schemaArg =
      session.commands[0]?.args[session.commands[0].args.indexOf("--json-schema") + 1];

    expect(schemaArg).toBeDefined();
    // The Messages API requires custom-tool schemas to have a plain object root.
    expect(JSON.parse(schemaArg ?? "{}")).toMatchObject({
      type: "object",
      required: ["result"],
    });
  });
});

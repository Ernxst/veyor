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
import type { OpencodeOptions } from "./opencode.ts";
import { opencode } from "./opencode.ts";

/** Drives `opencode()` entirely through a scripted `ChildProcessSpawner`, with no real CLI installed — via the `services` option, `OpencodeOptions`'s documented test seam. */
function fakeSpawner(stdoutLines: readonly string[]): {
  readonly layer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly commands: ChildProcess.StandardCommand[];
} {
  const commands: ChildProcess.StandardCommand[] = [];
  const encoder = new TextEncoder();

  const spawn: Parameters<typeof ChildProcessSpawner.make>[0] = (command) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // `opencode()` always spawns via `ChildProcess.make`, which only ever produces a `StandardCommand`.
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
const Implementer = actor("implementer", { input: schema(Schema.Struct({})), output: Output });

function taskInput(report: (detail: string, data?: unknown) => void): Task.Input<unknown, object> {
  return {
    context: undefined,
    input: {},
    meta: { retryCount: 0 },
    signal: new AbortController().signal,
    report,
  };
}

describe("opencode (scripted spawner lifecycle)", () => {
  it("spawns the opencode binary and extracts/validates the final JSON text", async () => {
    const session = fakeSpawner([
      JSON.stringify({ type: "tool_use", part: { type: "tool", tool: "read", title: "x.ts" } }),
      JSON.stringify({ type: "text", part: { type: "text", text: '{"outcome":"done"}' } }),
    ]);

    const reports: string[] = [];
    const options: OpencodeOptions = {
      model: "opencode/test-model",
      services: session.layer,
    };
    const ImplementerImpl = opencode(Implementer, options);

    const result = await ImplementerImpl.run(taskInput((detail) => reports.push(detail)));

    expect(result).toStrictEqual({ outcome: "done" });
    expect(session.commands).toHaveLength(1);
    expect(session.commands[0]?.command).toBe("opencode");
    expect(session.commands[0]?.args.slice(0, 3)).toStrictEqual([
      "run",
      "--model",
      "opencode/test-model",
    ]);
  });
});

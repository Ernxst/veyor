// @effect-diagnostics asyncFunction:off globalTimers:off
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type { ChildProcess } from "effect/unstable/process";
import { ChildProcessSpawner } from "effect/unstable/process";
import { describe, expect, it } from "vitest";
import { collectStderr, renderArgv, runProcess } from "./process.ts";

const encoder = new TextEncoder();

/** Builds a scripted `ChildProcessSpawner` layer: no real CLI, fully controlled stdout/stderr/exit. */
function fakeSpawner(script: {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: Effect.Effect<ChildProcessSpawner.ExitCode>;
}): {
  readonly layer: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
  readonly commands: ChildProcess.StandardCommand[];
  readonly wasKilled: () => boolean;
} {
  const commands: ChildProcess.StandardCommand[] = [];
  let killed = false;

  const spawn: Parameters<typeof ChildProcessSpawner.make>[0] = (command) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // `runProcess` always spawns via `ChildProcess.make`, which only ever produces a `StandardCommand`.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion
        commands.push(command as ChildProcess.StandardCommand);
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(4242),
          exitCode: script.exitCode ?? Effect.succeed(ChildProcessSpawner.ExitCode(0)),
          isRunning: Effect.succeed(true),
          kill: () =>
            Effect.sync(() => {
              killed = true;
            }),
          stdin: Sink.drain,
          stdout: Stream.succeed(encoder.encode(script.stdout ?? "")),
          stderr: Stream.succeed(encoder.encode(script.stderr ?? "")),
          all: Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        });
      }),
      // Mirrors a real spawner: the finalizer always runs on scope close, but only actually kills
      // when the process is still running at that point — i.e. the scope closed because the run was
      // interrupted (timeout or `signal` abort), not because it finished normally.
      (_handle, exit) =>
        Effect.sync(() => {
          killed ||= !Exit.isSuccess(exit);
        })
    );

  return {
    layer: Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, ChildProcessSpawner.make(spawn)),
    commands,
    wasKilled: () => killed,
  };
}

function abortController(): AbortController {
  return new AbortController();
}

describe("runProcess", () => {
  it("completes normally, decoding stdout/stderr and returning the exit code", async () => {
    const fake = fakeSpawner({ stdout: "hello", stderr: "" });

    const result = await runProcess({
      actor: "test",
      argv: ["fake-cli", "--flag"],
      signal: abortController().signal,
      services: fake.layer,
      use: (process) =>
        Effect.gen(function* () {
          const stdout = yield* process.stdout.pipe(Stream.decodeText, Stream.mkString);
          const exitCode = yield* process.exitCode;
          return { stdout, exitCode };
        }),
    });

    expect(result).toStrictEqual({ stdout: "hello", exitCode: ChildProcessSpawner.ExitCode(0) });
    expect(fake.wasKilled()).toBe(false);
  });

  it("fires WorkerTimeoutError and kills the process when the timeout ceiling is exceeded", async () => {
    const fake = fakeSpawner({ exitCode: Effect.never });

    const run = runProcess({
      actor: "gate",
      argv: ["fake-cli"],
      timeoutMs: 20,
      signal: abortController().signal,
      services: fake.layer,
      use: (process) => Effect.asVoid(process.exitCode),
    });

    await expect(run).rejects.toThrow('Worker "gate" exceeded its 20ms ceiling.');
    expect(fake.wasKilled()).toBe(true);
  });

  it("rejects with the synthesized abort message and kills the process when the signal aborts", async () => {
    const fake = fakeSpawner({ exitCode: Effect.never });
    const controller = abortController();

    const run = runProcess({
      actor: "gate",
      label: "Command",
      argv: ["fake-cli"],
      signal: controller.signal,
      services: fake.layer,
      use: (process) => Effect.asVoid(process.exitCode),
    });
    // oxlint-disable-next-line vitest-js/no-test-timers -- schedules a real abort mid-flight against a fake but genuinely async spawn
    setTimeout(() => controller.abort(), 20);

    await expect(run).rejects.toThrow('Command actor "gate" was aborted.');
    expect(fake.wasKilled()).toBe(true);
  });

  it("passes cwd and env through to the spawner", async () => {
    const fake = fakeSpawner({});

    await runProcess({
      actor: "test",
      argv: ["fake-cli", "one", "two"],
      cwd: "/tmp/veyor-test",
      env: { FOO: "bar" },
      signal: abortController().signal,
      services: fake.layer,
      use: () => Effect.void,
    });

    expect(fake.commands).toHaveLength(1);

    const [command] = fake.commands;

    expect(command?.command).toBe("fake-cli");
    expect(command?.args).toStrictEqual(["one", "two"]);
    expect(command?.options.cwd).toBe("/tmp/veyor-test");
    expect(command?.options.env).toStrictEqual({ FOO: "bar" });
    expect(command?.options.extendEnv).toBe(true);
  });
});

describe("collectStderr", () => {
  it("narrates each non-empty stderr line via report and folds the full text", async () => {
    const reports: string[] = [];
    const stderr = Stream.succeed(encoder.encode("warning: check this\n\nsecond line"));

    const collected = await Effect.runPromise(
      collectStderr(stderr, (detail) => reports.push(detail))
    );

    expect(collected).toBe("warning: check this\n\nsecond line");
    expect(reports).toStrictEqual(["warning: check this", "second line"]);
  });

  it("is a no-op against report when report is undefined", async () => {
    const stderr = Stream.succeed(encoder.encode("boom"));

    await expect(Effect.runPromise(collectStderr(stderr, undefined))).resolves.toBe("boom");
  });
});

describe("renderArgv", () => {
  it("joins argv into a single narratable string", () => {
    expect(renderArgv(["claude", "--print", "--model", "sonnet"])).toBe(
      "claude --print --model sonnet"
    );
  });
});

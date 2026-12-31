import { Data, Duration, Effect, Stream } from "effect";
import { ChildProcess, type ChildProcessSpawner } from "effect/process";

/**
 * Runs command line tools (`gh`, `git`, `launchctl`) as Effect child
 * processes: interrupting the fiber kills the process, output is collected
 * once it exits, and failures are typed instead of thrown.
 */

/** Long enough for a slow API call or git command; a hung one is killed, so it cannot hold up a poll forever. */
const TIMEOUT = "2 minutes";

type ExecOptions = { readonly cwd?: string; readonly timeout?: Duration.Input };

export type ExecOutput = { readonly stdout: string; readonly stderr: string; readonly exitCode: number };

/** The command could not be spawned, timed out, or (with `execOk`) exited non-zero; the message is stderr when there is any. `command` leaves out the arguments: they can carry prompts and payloads. */
export class CommandError extends Data.TaggedError("CommandError")<{ readonly command: string; readonly exitCode: number; readonly stderr: string }> {
  override get message(): string {
    return this.stderr || `${this.command} exited with ${this.exitCode}`;
  }
}

/** Runs the command to completion. A non-zero exit is a value here, so callers can read stderr and decide. */
export const exec = (
  command: string,
  args: ReadonlyArray<string>,
  { timeout = TIMEOUT, ...options }: ExecOptions = {},
): Effect.Effect<ExecOutput, CommandError, ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const handle = yield* ChildProcess.make(command, [...args], { ...options, forceKillAfter: "5 seconds" });
    const [stdout, stderr, exitCode] = yield* Effect.all([text(handle.stdout), text(handle.stderr), handle.exitCode], { concurrency: "unbounded" });
    return { stdout, stderr: stderr.trim(), exitCode: Number(exitCode) };
  }).pipe(
    Effect.scoped,
    Effect.timeout(timeout),
    Effect.catchTags({
      PlatformError: (error) => Effect.fail(new CommandError({ command, exitCode: -1, stderr: `${command} could not run: ${error.reason._tag}` })),
      TimeoutError: () => Effect.fail(new CommandError({ command, exitCode: -1, stderr: `${command} did not finish within ${Duration.format(Duration.fromInputUnsafe(timeout))}` })),
    }),
    Effect.withSpan("exec", { attributes: { command } }),
  );

/** Like `exec`, but a non-zero exit fails with `CommandError` carrying stderr. */
export const execOk = (command: string, args: ReadonlyArray<string>, options: ExecOptions = {}) =>
  exec(command, args, options).pipe(
    Effect.flatMap((output) =>
      output.exitCode === 0
        ? Effect.succeed(output)
        : Effect.fail(new CommandError({ command, exitCode: output.exitCode, stderr: output.stderr })),
    ),
  );

const text = <E>(stream: Stream.Stream<Uint8Array, E>) => stream.pipe(Stream.decodeText, Stream.mkString);

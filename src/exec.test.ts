import { expect, test } from "bun:test";
import { BunServices } from "@effect/platform-bun";
import { Effect } from "effect";
import { exec, execOk } from "./exec.ts";
import { failureOf } from "./testing.ts";

const run = <A, E>(effect: Effect.Effect<A, E, BunServices.BunServices>) => Effect.runPromise(Effect.provide(effect, BunServices.layer));

test("a command that hangs is killed at its timeout, even where the caller cannot be interrupted", async () => {
  const hung = failureOf(exec("sleep", ["60"], { timeout: "50 millis" }));
  expect((await run(Effect.uninterruptible(hung))).message).toBe("sleep did not finish within 50ms");
});

test("failures never quote the arguments, which can carry prompts and payloads", async () => {
  expect((await run(failureOf(exec("no-such-command", ["secret"])))).message).toBe("no-such-command could not run: NotFound");
  expect((await run(failureOf(execOk("false", ["secret"])))).message).toBe("false exited with 1");
});

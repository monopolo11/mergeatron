import { expect, test } from "bun:test";
import { BunServices, BunSocket } from "@effect/platform-bun";
import { Effect, Fiber, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { memoSuccess } from "./memo.ts";
import { makeT3 } from "./t3.ts";
import { failureOf } from "./testing.ts";

test("a thread is not launched when its URL could not be told afterwards", async () => {
  const requested: string[] = [];
  const fetch = (async (url: URL) => (requested.push(new URL(url).pathname), new Response("down", { status: 503 }))) as unknown as typeof globalThis.fetch;
  const start = Effect.gen(function* () {
    const t3 = yield* makeT3("http://t3", "token", "/home/t3");
    return yield* failureOf(
      t3.startThread({ key: "run1", project: { id: "p", workspaceRoot: "/w" }, title: "t", prompt: "p", modelSelection: { instanceId: "i", model: "m" }, runtimeMode: "full-access", baseBranch: null, worktree: false, pullRequest: null }),
    );
  }).pipe(Effect.provide(Layer.mergeAll(FetchHttpClient.layer, BunSocket.layerWebSocketConstructor, BunServices.layer)), Effect.provideService(FetchHttpClient.Fetch, fetch));

  expect(await Effect.runPromise(start)).toMatchObject({ _tag: "T3HttpError", status: 503 });
  expect(requested).toEqual(["/.well-known/t3/environment"]);
});

test("a shared lookup outlives the first caller", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const lookup = yield* memoSuccess(Effect.as(Effect.yieldNow, "env1"));
      const first = yield* Effect.forkChild(lookup, { startImmediately: true });
      const second = yield* Effect.forkChild(lookup, { startImmediately: true });
      yield* Fiber.interrupt(first);
      expect(yield* Fiber.join(second)).toBe("env1");
    }),
  ));

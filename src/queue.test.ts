import { describe, expect, test } from "bun:test";
import { Deferred, Effect, Fiber } from "effect";
import { requeueLostStarts, runRules, startQueued } from "./handler.ts";
import { itemContext, itemEvent } from "./inbox.ts";
import { linear, pr, rule } from "./inbox.test.ts";
import { Store } from "./store.ts";
import type { StartThreadInput, T3Project } from "./t3.ts";
import { fakeSlack, fakeT3, runWith, settle, testLayer } from "./testing.ts";

const project: T3Project = { id: "p1", title: "widgets", workspaceRoot: "/w", deletedAt: null, defaultModelSelection: null, repositoryIdentity: null };

/** A T3 that accepts every thread; `startQueued` plays the supervisor's part when a run settles. */
function setup() {
  const started: string[] = [];
  const t3 = fakeT3({
    projects: () => Effect.succeed([project]),
    startThread: (input) => Effect.sync(() => (started.push(input.title), { threadId: `t${started.length}`, threadUrl: `http://t3/t${started.length}` })),
  });
  return { layer: testLayer({ t3 }), started };
}

const other = { ...pr, key: "github:acme/widgets#43", identifier: "#43", url: "https://github.com/acme/widgets/pull/43", title: "Second PR" };
const { id: _id, createdAt: _c, updatedAt: _u, ...input } = rule;

describe("concurrency limit", () => {
  test("matches past the limit queue, then start oldest first as threads settle", async () => {
    const { layer, started } = setup();
    await runWith(
      layer,
      Effect.gen(function* () {
        const store = yield* Store;
        const limited = yield* store.createRule({ ...input, maxConcurrent: 1, projectId: "p1" });

        const [first] = yield* runRules({ deliveryId: "d1", event: itemEvent(pr), ctx: itemContext(pr) }, [limited]);
        const [second] = yield* runRules({ deliveryId: "d2", event: itemEvent(other), ctx: itemContext(other) }, [limited]);
        const [third] = yield* runRules({ deliveryId: "d3", event: itemEvent(linear), ctx: itemContext(linear) }, [limited]);
        expect(first!.status).toBe("started");
        expect(second).toMatchObject({ status: "queued", detail: "queued: 1 of 1 threads running" });
        expect(yield* store.getRunAction(second!.id)).toMatchObject({
          name: "review",
          maxConcurrent: 1,
          promptRefs: [{ owner: "rule", id: limited.id, version: 1 }],
        });
        expect(third!.status).toBe("queued");
        yield* settle;
        expect(started).toEqual(["review: Add widgets"]);

        // The first thread settles: the queue advances by one.
        yield* store.updateRun(first!.id, { status: "done", result: "approved" });
        yield* startQueued(limited.id);
        expect((yield* store.getRun(second!.id))!.status).toBe("started");
        expect((yield* store.getRun(third!.id))!.status).toBe("queued");
        yield* settle;
        expect(started).toEqual(["review: Add widgets", "review: Second PR"]);
        expect(yield* store.getRun(second!.id)).toMatchObject({ status: "started", threadUrl: "http://t3/t2" });

        // Raising the limit starts the rest.
        yield* store.updateRule(limited.id, { ...input, maxConcurrent: 0, projectId: "p1" });
        yield* startQueued(limited.id);
        yield* settle;
        expect((yield* store.getRun(third!.id))!.status).toBe("started");
        expect(started).toHaveLength(3);
      }),
    );
  });

  test("a queued review holds the PR lock, and is skipped if its PR got a thread before it started", async () => {
    const { layer } = setup();
    await runWith(
      layer,
      Effect.gen(function* () {
        const store = yield* Store;
        const limited = yield* store.createRule({ ...input, maxConcurrent: 1, projectId: "p1" });
        const [first] = yield* runRules({ deliveryId: "d1", event: itemEvent(pr), ctx: itemContext(pr) }, [limited]);
        const [queued] = yield* runRules({ deliveryId: "d2", event: itemEvent(other), ctx: itemContext(other) }, [limited]);
        const [dup] = yield* runRules({ deliveryId: "d3", event: itemEvent(other), ctx: itemContext(other) }, [limited]);
        expect(dup!.status).toBe("skipped");
        expect(dup!.detail).toContain("already running for acme/widgets#43");

        // Another rule (unlimited) reviews #43 meanwhile; when capacity frees, the queued run yields to it.
        const eager = yield* store.createRule({ ...input, name: "eager", maxConcurrent: 0, projectId: "p1" });
        yield* store.recordRun({ ruleId: eager.id, ruleName: "eager", deliveryId: "e1", event: itemEvent(other), repo: "acme/widgets", source: "manual", author: null, status: "started", detail: "", threadId: "tx", threadUrl: "http://t3/tx", context: itemContext(other), result: null });
        yield* store.updateRun(first!.id, { status: "failed" });
        yield* startQueued(limited.id);
        expect(yield* store.getRun(queued!.id)).toMatchObject({ status: "skipped", threadUrl: "http://t3/tx" });
        yield* settle;
      }),
    );
  });

  test("a dispatch keeps its limit through the frozen action, since no rule is stored", async () => {
    const { layer, started } = setup();
    await runWith(
      layer,
      Effect.gen(function* () {
        const store = yield* Store;
        const dispatch = { ...rule, id: "dispatch", name: "Review PR", maxConcurrent: 1, projectId: "p1" };
        const refs = [yield* store.createDispatchPrompt(rule.prompt, "Review PR")];
        const [a] = yield* runRules({ deliveryId: "d1", event: itemEvent(pr), ctx: itemContext(pr), source: "manual" }, [dispatch], refs);
        const [b] = yield* runRules({ deliveryId: "d2", event: itemEvent(other), ctx: itemContext(other), source: "manual" }, [dispatch], refs);
        expect(b!.status).toBe("queued");
        expect(yield* store.queuedRuleIds()).toEqual(["dispatch"]);
        yield* settle;
        yield* store.updateRun(a!.id, { status: "done" });
        yield* startQueued("dispatch");
        yield* settle;
        expect((yield* store.getRun(b!.id))!.status).toBe("started");
        expect(started).toEqual(["Review PR: Add widgets", "Review PR: Second PR"]);
      }),
    );
  });
});

test("two deliveries of one PR open one thread, even while Slack is slow to answer a queued run's start", async () => {
  const { slackAnswers, layer, started } = await Effect.runPromise(
    Effect.map(Deferred.make<void>(), (slackAnswers) => {
      const started: string[] = [];
      const t3 = fakeT3({
        projects: () => Effect.succeed([project]),
        startThread: (input) => Effect.sync(() => (started.push(input.title), { threadId: `t${started.length}`, threadUrl: "http://t3/t" })),
      });
      return { slackAnswers, started, layer: testLayer({ t3, slack: fakeSlack({ unreact: () => Deferred.await(slackAnswers) }) }) };
    }),
  );
  await runWith(
    layer,
    Effect.gen(function* () {
      const store = yield* Store;
      const limited = yield* store.createRule({ ...input, maxConcurrent: 1, projectId: "p1" });
      const free = yield* store.createRule({ ...input, maxConcurrent: 0, projectId: "p1" });
      const [first] = yield* runRules({ deliveryId: "d1", event: itemEvent(linear), ctx: itemContext(linear) }, [limited]);
      yield* runRules({ deliveryId: "d2", event: itemEvent(other), ctx: { ...itemContext(other), slack_channel: "C1", slack_ts: "1.0" } }, [limited]);
      yield* settle;
      yield* store.updateRun(first!.id, { status: "done" });

      const queue = yield* Effect.forkChild(startQueued(limited.id), { startImmediately: true });
      const deliver = (deliveryId: string) => Effect.forkChild(runRules({ deliveryId, event: "pull_request.opened", ctx: itemContext(pr) }, [free]), { startImmediately: true });
      const deliveries = [yield* deliver("d3"), yield* deliver("d4")];
      yield* Deferred.succeed(slackAnswers, undefined);
      yield* Fiber.join(queue);
      const runs = (yield* Effect.forEach(deliveries, Fiber.join)).flat();
      yield* settle;

      expect(runs.map((run) => run.status)).toEqual(["started", "skipped"]);
      expect(started.filter((title) => title === "review: Add widgets")).toHaveLength(1);
    }),
  );
});

test("a restart queues the runs it interrupted before their thread was recorded, and fails the ones it cannot start again", async () => {
  const starts: StartThreadInput[] = [];
  const t3 = fakeT3({
    projects: () => Effect.succeed([project]),
    startThread: (start) => Effect.sync(() => (starts.push(start), { threadId: "t1", threadUrl: "http://t3/t1" })),
  });
  await runWith(
    testLayer({ t3 }),
    Effect.gen(function* () {
      const store = yield* Store;
      const saved = yield* store.createRule({ ...input, maxConcurrent: 1, projectId: "p1" });
      const run = { ruleId: saved.id, ruleName: saved.name, event: "pull_request.opened", repo: "acme/widgets", source: "github", author: null, status: "started", detail: "starting thread", threadId: null, threadUrl: null, context: itemContext(pr), result: null } as const;
      const { name, skipSelfReview, projectId, workspace, model, presetId, maxConcurrent, workflow } = saved;
      const action = { name, skipSelfReview, projectId, workspace, model, presetId, maxConcurrent, workflow, promptRefs: [{ owner: "rule" as const, id: saved.id, version: 1 }] };
      const lost = yield* store.recordRun({ ...run, deliveryId: "d1", action });
      const watched = yield* store.recordRun({ ...run, deliveryId: "d2", action, threadId: "t0" });
      const handoff = yield* store.recordRun({ ...run, ruleId: "handoff", deliveryId: "d3" });

      yield* requeueLostStarts();
      expect((yield* store.getRun(lost.id))?.status).toBe("queued");
      expect((yield* store.getRun(watched.id))?.status).toBe("started");
      expect((yield* store.getRun(handoff.id))?.status).toBe("failed");

      yield* store.updateRun(watched.id, { status: "done" });
      yield* startQueued(saved.id);
      yield* settle;
      expect((yield* store.getRun(lost.id))).toMatchObject({ status: "started", threadId: "t1" });
      // The same key as the interrupted start: T3 answers with the thread it already opened, if it did.
      expect(starts.map((start) => start.key)).toEqual([lost.id]);
    }),
  );
});

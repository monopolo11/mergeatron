import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { TestClock } from "effect/testing";
import { QUIET_MS, changesRequestedStreak, pausedReview, reactVerdict, refreshRun, reviewVerdict, threadOutcome, watchCompletion } from "./completion.ts";
import { HANDOFF_EVENT } from "./shared.ts";
import { SlackApiError, type SlackOrigin } from "./slack.ts";
import { Store } from "./store.ts";
import type { T3Thread } from "./t3.ts";
import { Background } from "./background.ts";
import { fakeSlack, fakeT3, failureOf, runWith, testLayer } from "./testing.ts";

const T0 = Date.parse("2026-09-21T22:56:00.000Z");
const at = (offsetMs: number) => new Date(T0 + offsetMs).toISOString();

type Run = T3Thread["runs"][number];

const run = (ordinal: number, status: Run["status"], completedOffsetMs: number | null = 0): Run => ({
  id: `run${ordinal}`,
  ordinal,
  status,
  startedAt: at(-60_000),
  completedAt: completedOffsetMs === null ? null : at(completedOffsetMs),
});

const reply = (id: string, runId: string, text: string, offsetMs = 0): T3Thread["messages"][number] => ({
  id,
  runId,
  role: "assistant",
  text,
  updatedAt: at(offsetMs),
});

/** A thread whose first run ended "standing by" while a subagent runs. */
function thread(overrides: Partial<T3Thread> = {}): T3Thread {
  return {
    thread: { pullRequests: [] },
    runs: [run(1, "completed")],
    messages: [
      { id: "u1", runId: "run1", role: "user", text: "review it", updatedAt: at(-60_000) },
      reply("a1", "run1", "Looking at the diff.", -30_000),
      reply("a2", "run1", "Standing by for their reports."),
      reply("a3", "run1", "  "),
    ],
    turnItems: [],
    subagents: [{ origin: "provider_native", childThreadId: null, status: "running", updatedAt: at(-20_000) }],
    providerThreads: [{ pendingBackgroundTasks: [], updatedAt: at(0) }],
    ...overrides,
  };
}

describe("threadOutcome", () => {
  test("waits while a run is live, or before the first run starts", () => {
    expect(threadOutcome(thread({ runs: [run(1, "running", null)], subagents: [] }), T0 + QUIET_MS * 10)).toBeNull();
    expect(threadOutcome(thread({ runs: [], subagents: [] }), T0 + QUIET_MS * 10)).toBeNull();
  });

  test("waits while background work is pending, however long the thread is quiet", () => {
    const later = T0 + 30 * 60_000;
    expect(threadOutcome(thread(), later)).toBeNull();
    expect(threadOutcome(thread({ subagents: [{ origin: "provider_native", childThreadId: null, status: "completed", completionDelivery: { state: "pending" }, updatedAt: at(0) }] }), later)).toBeNull();
    expect(threadOutcome(thread({ subagents: [], providerThreads: [{ pendingBackgroundTasks: [{ taskId: "b1" }], updatedAt: at(0) }] }), later)).toBeNull();
  });

  test("waits for the quiet window after the last task reports, then settles on the last non-empty reply", () => {
    const done = thread({ subagents: [{ origin: "provider_native", childThreadId: null, status: "completed", completionDelivery: { state: "delivered" }, updatedAt: at(5_000) }] });
    expect(threadOutcome(done, T0 + 5_000 + QUIET_MS - 1)).toBeNull();
    expect(threadOutcome(done, T0 + 5_000 + QUIET_MS)).toEqual({
      status: "done",
      detail: "turn completed",
      result: "Standing by for their reports.",
    });
  });

  test("the verdict is the reply of the latest run, ignoring rolled back ones", () => {
    const verdict = thread({
      runs: [run(1, "completed"), run(2, "completed", 600_000), run(3, "rolled_back", 610_000)],
      messages: [reply("a2", "run1", "Standing by."), reply("b1", "run2", "Review published: APPROVED", 600_000)],
      subagents: [{ origin: "provider_native", childThreadId: null, status: "completed", updatedAt: at(590_000) }],
    });
    expect(threadOutcome(verdict, T0 + 600_000 + QUIET_MS)?.result).toBe("Review published: APPROVED");
  });

  test("failures and interruptions settle at once, background work or not", () => {
    const failed = thread({
      runs: [run(1, "failed")],
      turnItems: [
        { runId: "run1", type: "error", ordinal: 3, failure: { message: "provider crashed" } },
        { runId: "run1", type: "error", ordinal: 1, failure: { message: "retrying" } },
      ],
    });
    expect(threadOutcome(failed, T0)).toMatchObject({ status: "failed", detail: "provider crashed" });
    expect(threadOutcome(thread({ runs: [run(1, "failed")] }), T0)?.detail).toBe("turn failed");
    expect(threadOutcome(thread({ runs: [run(1, "interrupted")] }), T0)?.detail).toBe("turn interrupted");
  });

  test("a run that ran out of usage says so, with the reset time when the provider gave one", () => {
    const limited = (resetAt?: string | null) =>
      thread({
        runs: [run(1, "failed")],
        turnItems: [{ runId: "run1", type: "error", ordinal: 1, failure: { message: "Claude API rate limit reached. Try again later.", class: "usage_limit", resetAt } }],
      });
    expect(threadOutcome(limited("2026-10-26T02:20:00.000Z"), T0)).toMatchObject({
      status: "failed",
      detail: "Claude API rate limit reached. Try again later.",
      usageLimit: { resetAt: "2026-10-26T02:20:00.000Z" },
    });
    expect(threadOutcome(limited(null), T0)?.usageLimit).toEqual({ resetAt: null });
    expect(threadOutcome(limited(undefined), T0)?.usageLimit).toEqual({ resetAt: null });
    expect(threadOutcome(thread({ runs: [run(1, "failed")] }), T0)?.usageLimit).toBeUndefined();
  });
});

describe("reviewVerdict", () => {
  test("reads the GitHub review state the agent reports", () => {
    expect(reviewVerdict("Review published: **APPROVE** on `33d5528`. https://github.com/acme/w/pull/1#pullrequestreview-9")).toBe("approved");
    expect(reviewVerdict("Review posted.\n\n**Verdict: approve** (posted as COMMENT — GitHub refuses self-approval).")).toBe("approved");
    expect(reviewVerdict("Review published on `ed8e6f5`: **CHANGES_REQUESTED**, 7 inline comments.")).toBe("changes_requested");
    expect(reviewVerdict("Requested changes: two blockers. Happy to approve once fixed.")).toBe("changes_requested");
  });

  test("anything without a verdict, including no reply, is a comment", () => {
    expect(reviewVerdict("Standing by for their reports.")).toBe("commented");
    expect(reviewVerdict(null)).toBe("commented");
  });
});

describe("reactVerdict", () => {
  const origin: SlackOrigin = { channel: "C1", ts: "1.0", thread: "1.0" };
  const recorder = (reject: string[] = []) => {
    const names: string[] = [];
    return {
      names,
      react: (_origin: SlackOrigin, name: string) =>
        Effect.suspend(() => {
          names.push(name);
          return reject.includes(name) ? Effect.fail(new SlackApiError({ method: "reactions.add", code: "invalid_name" })) : Effect.void;
        }),
    };
  };

  test("maps failed, change request and approval to their emoji", async () => {
    const slack = recorder();
    await Effect.runPromise(reactVerdict(slack, origin, { status: "failed", detail: "boom", result: null }));
    await Effect.runPromise(reactVerdict(slack, origin, { status: "done", detail: "", result: "**CHANGES_REQUESTED**" }));
    await Effect.runPromise(reactVerdict(slack, origin, { status: "done", detail: "", result: "**APPROVE**" }));
    expect(slack.names).toEqual(["x", "repeat", "chayanne-approved"]);
  });

  test("falls back to a check mark when the workspace lacks the approval emoji", async () => {
    const slack = recorder(["chayanne-approved"]);
    await Effect.runPromise(reactVerdict(slack, origin, { status: "done", detail: "", result: "**APPROVE**" }));
    expect(slack.names).toEqual(["chayanne-approved", "white_check_mark"]);
  });

  test("other Slack errors still surface", async () => {
    const slack = recorder(["repeat"]);
    const error = await Effect.runPromise(failureOf(reactVerdict(slack, origin, { status: "done", detail: "", result: "**CHANGES_REQUESTED**" })));
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error.code).toBe("invalid_name");
  });
});

describe("changesRequestedStreak", () => {
  const review = (result: string, event = "slack.message") => ({ event, result });
  const CR = review("**CHANGES_REQUESTED**, 3 comments");

  test("counts change requests newest first until an approval, ignoring no-verdict replies and handoffs", () => {
    expect(changesRequestedStreak([CR, review("standing by"), CR, review("APPROVED"), CR])).toHaveLength(2);
    expect(changesRequestedStreak([review("handoff doc", HANDOFF_EVENT), CR, CR])).toHaveLength(2);
    expect(changesRequestedStreak([review("APPROVED"), CR, CR])).toHaveLength(0);
    expect(changesRequestedStreak([])).toHaveLength(0);
  });

  test("a workflow run's result is its own data, never a verdict", () => {
    expect(changesRequestedStreak([{ ...review('{"approved": true}'), workflowRunId: "wf1" }, CR])).toHaveLength(1);
  });
});

describe("pausedReview", () => {
  test("pauses at the configured number of change requests in a row and names the handoff", () =>
    runWith(
      testLayer(),
      Effect.gen(function* () {
        const store = yield* Store;
        const finished = (result: string, event = "pull_request.synchronize", threadUrl: string | null = null) =>
          store.recordRun({
            ruleId: "r1", ruleName: "review", deliveryId: crypto.randomUUID(), event, repo: "Acme/Widgets", source: "github", author: "alice",
            status: "done", detail: "", threadId: threadUrl, threadUrl, context: { repo: "acme/widgets", pr_number: "42" }, result,
          });
        yield* store.saveSettings({ ...(yield* store.getSettings()), maxChangesRequestedRounds: 2 });
        yield* finished("CHANGES_REQUESTED");
        expect(yield* pausedReview("acme/widgets", "42")).toBeNull();
        yield* finished("request changes: still broken");
        yield* finished("# Handoff", HANDOFF_EVENT, "http://t3/handoff");
        expect(yield* pausedReview("acme/widgets", "42")).toMatchObject({ rounds: 2, handoff: { threadUrl: "http://t3/handoff" } });
        // Another PR is unaffected; a limit of 0 turns the pause off.
        expect(yield* pausedReview("acme/widgets", "43")).toBeNull();
        yield* store.saveSettings({ ...(yield* store.getSettings()), maxChangesRequestedRounds: 0 });
        expect(yield* pausedReview("acme/widgets", "42")).toBeNull();
      }),
    ));
});

describe("refreshRun", () => {
  const origin = { slack_channel: "C1", slack_ts: "1.0" };
  const failedRun = Effect.gen(function* () {
    return yield* (yield* Store).recordRun({
      ruleId: "r1", ruleName: "review", deliveryId: crypto.randomUUID(), event: "slack.message", repo: "acme/widgets", source: "slack", author: "alice",
      status: "failed", detail: "provider crashed", threadId: "t1", threadUrl: "http://t3/t1", context: origin, result: null,
    });
  });

  test("a thread rescued by hand settles the run again and swaps the Slack reaction", async () => {
    const slack: string[] = [];
    const rescued = thread({ runs: [run(1, "failed"), run(2, "completed")], messages: [reply("b1", "run2", "Review published: **APPROVE**")], subagents: [] });
    const layer = testLayer({
      t3: fakeT3({ thread: () => Effect.succeed(rescued) }),
      slack: fakeSlack({
        react: (_origin, name) => Effect.sync(() => void slack.push(`+${name}`)),
        unreact: (_origin, name) => Effect.sync(() => void slack.push(`-${name}`)),
        reply: (_origin, text) => Effect.sync(() => void slack.push(text)),
      }),
    });
    await runWith(
      layer,
      Effect.gen(function* () {
        const { id } = yield* failedRun;
        expect(yield* refreshRun(id)).toMatchObject({ status: "done", result: "Review published: **APPROVE**" });
        expect(slack).toEqual(["-x", "Review published: **APPROVE**", "-eyes", "+chayanne-approved"]);
        // Nothing changed since, so a second refresh leaves Slack alone.
        yield* refreshRun(id);
        expect(slack).toHaveLength(4);
      }),
    );
  });

  test("a thread working again is watched", () =>
    runWith(
      testLayer({ t3: fakeT3({ thread: () => Effect.succeed(thread({ runs: [run(1, "failed"), run(2, "running", null)] })) }) }),
      Effect.gen(function* () {
        const { id } = yield* failedRun;
        const before = Date.now();
        const refreshed = yield* refreshRun(id);
        expect(refreshed).toMatchObject({ status: "started", detail: "thread working again" });
        // A restart resumes the watch from the refresh, not from when the thread first opened.
        const startedAt = Date.parse(refreshed.startedAt!);
        expect(startedAt).toBeGreaterThanOrEqual(before);
        expect(startedAt).toBeLessThanOrEqual(Date.now());
        expect(yield* (yield* Background).isWatching(id)).toBe(true);
        expect((yield* failureOf(refreshRun(id)))._tag).toBe("RunActiveError");
        // A run skipped while that thread runs points at it, but its outcome is not the skipped run's.
        const skipped = yield* (yield* Store).recordRun({
          ruleId: "r1", ruleName: "review", deliveryId: crypto.randomUUID(), event: "slack.message", repo: "acme/widgets", source: "slack", author: "alice",
          status: "skipped", detail: "thread already running", threadId: "t1", threadUrl: "http://t3/t1", context: origin, result: null,
        });
        expect((yield* failureOf(refreshRun(skipped.id)))._tag).toBe("RunWithoutThreadError");
      }),
    ));
});

test("a watcher outlives a read that throws, and settles the run on a later one", () => {
  const replies = [Effect.succeed({} as T3Thread), Effect.succeed(thread({ subagents: [] }))];
  return runWith(
    testLayer({ t3: fakeT3({ thread: () => Effect.suspend(() => replies.shift() ?? Effect.never) }) }),
    Effect.gen(function* () {
      yield* TestClock.setTime(T0 + QUIET_MS);
      const store = yield* Store;
      const started = yield* store.recordRun({
        ruleId: "r1", ruleName: "review", deliveryId: "d1", event: "pull_request.opened", repo: "acme/widgets", source: "github", author: null,
        status: "started", detail: "", threadId: "t1", threadUrl: "http://t3/t1", context: null, result: null, startedAt: at(0),
      });
      yield* watchCompletion(started);
      yield* TestClock.adjust("5 seconds");
      expect((yield* store.getRun(started.id))?.status).toBe("started");
      yield* TestClock.adjust("5 seconds");
      expect(yield* store.getRun(started.id)).toMatchObject({ status: "done", result: "Standing by for their reports." });
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

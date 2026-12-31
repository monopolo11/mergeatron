import { Duration, Effect, Exit } from "effect";

/**
 * Memoizes an effect's success for `ttl` (forever by default). Failures are
 * not cached, so the next call retries: a flaky lookup does not pin its error.
 * Callers that arrive during a lookup share it, so it is uninterruptible: the
 * first caller going away (a closed browser tab) must not interrupt the rest.
 */
export const memoSuccess = <A, E, R>(effect: Effect.Effect<A, E, R>, ttl: Duration.Input = Duration.infinity) =>
  Effect.map(
    Effect.cachedWithTTL(effect, (exit: Exit.Exit<A, E>) => (Exit.isSuccess(exit) ? ttl : Duration.zero)),
    Effect.uninterruptible,
  );

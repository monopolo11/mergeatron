/**
 * How long a call to a web API (T3, Slack, Linear, Sentry) may take, body
 * included. A tunnel or VPN that drops a connection without closing it would
 * otherwise hold the caller for minutes: a poll, a watcher or the Slack socket.
 */
export const HTTP_TIMEOUT = "30 seconds";

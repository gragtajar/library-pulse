// @ts-check
/**
 * The plugin's sign-in poller (`pollAuthStatus`, inline in
 * figma-plugin/ui.html), run as the UI runs it, against a fake
 * /api/auth-status and fake timers.
 *
 * The bug it fixes: the Slack, Google and Figma pollers used
 * `setInterval(async …, 500)`. A status check slower than 500 ms overlapped
 * the next tick, both saw "completed", and the plugin said "connected" twice
 * and ran its follow-up twice. The Slack poller also left its timer variable
 * set after success, so three minutes later it showed "Timed out".
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const __dirname = dirname(fileURLToPath(import.meta.url));
const UI = readFileSync(resolve(__dirname, "../figma-plugin/ui.html"), "utf8");

/**
 * Pull one top-level function's source out of ui.html's inline script.
 *
 * @param {string} html
 * @param {string} name
 */
function extractFunction(html, name) {
  const at = html.indexOf(`function ${name}(`);
  if (at === -1) throw new Error(`${name} not found in ui.html`);
  // Keep a leading `async`, or an async function's `await` won't parse.
  const start = html.slice(Math.max(0, at - 6), at) === "async " ? at - 6 : at;
  const open = html.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < html.length; i++) {
    if (html[i] === "{") depth++;
    else if (html[i] === "}" && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error(`Unbalanced braces while extracting ${name}`);
}

const SOURCE = `(${extractFunction(UI, "pollAuthStatus")})`;
const READ_JSON = `(${extractFunction(UI, "readJson")})`;

/**
 * @typedef {{ onCompleted?: Function, onFailed?: Function, onTimeout?: Function, intervalMs?: number, timeoutMs?: number }} Handlers
 * @typedef {(state: string, handlers: Handlers) => () => void} Poller
 */

/**
 * The UI's poller, wired to a fake `api` and the test's (fake) timers.
 *
 * @param {(path: string) => Promise<any>} api
 * @returns {Poller}
 */
function makePoller(api) {
  const ctx = {
    api,
    setTimeout: (/** @type {any[]} */ ...a) => setTimeout(...a),
    clearTimeout: (/** @type {any} */ t) => clearTimeout(t),
    console: { error: () => {} },
  };
  /** @type {any} */ (ctx).readJson = runInNewContext(READ_JSON, ctx);
  return runInNewContext(SOURCE, ctx);
}

/** A Response-like object whose json() resolves to `body`. */
const reply = (/** @type {any} */ body) => ({ json: async () => body });

/**
 * An /api/auth-status stand-in: answers "pending" until `completeAfter`
 * checks, then `final`. Each answer takes `latencyMs`. Tracks how many
 * checks were ever in flight at once.
 *
 * @param {{ completeAfter?: number, final?: any, latencyMs?: number }} [o]
 */
function fakeStatus({
  completeAfter = 1,
  final = { status: "completed", data: { ok: 1 } },
  latencyMs = 0,
} = {}) {
  const s = { calls: 0, inFlight: 0, maxInFlight: 0 };
  const api = vi.fn(async () => {
    s.calls++;
    s.inFlight++;
    s.maxInFlight = Math.max(s.maxInFlight, s.inFlight);
    const n = s.calls;
    await new Promise((resolve) => {
      setTimeout(resolve, latencyMs);
    });
    s.inFlight--;
    return reply(n >= completeAfter ? final : { status: "pending" });
  });
  return { api, s };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("pollAuthStatus (figma-plugin/ui.html)", () => {
  it("reports completion once when each check is slower than the interval", async () => {
    const { api, s } = fakeStatus({ completeAfter: 2, latencyMs: 1_200 });
    const onCompleted = vi.fn();
    makePoller(api)("st-1", { onCompleted });

    await vi.advanceTimersByTimeAsync(10_000);

    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onCompleted.mock.calls[0]?.[0]).toEqual({ status: "completed", data: { ok: 1 } });
    expect(s.maxInFlight).toBe(1); // never two checks at once
    expect(s.calls).toBe(2); // and no checks after completion
  });

  it("never times out after a successful sign-in", async () => {
    const { api } = fakeStatus({ completeAfter: 3 });
    const onCompleted = vi.fn();
    const onTimeout = vi.fn();
    makePoller(api)("st-2", { onCompleted, onTimeout });

    await vi.advanceTimersByTimeAsync(4 * 60_000);

    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(onTimeout).not.toHaveBeenCalled();
  });

  it("reports a failure once and stops", async () => {
    const { api, s } = fakeStatus({
      completeAfter: 1,
      final: { status: "failed", data: { error: "x" } },
    });
    const onFailed = vi.fn();
    const onCompleted = vi.fn();
    makePoller(api)("st-3", { onFailed, onCompleted });

    await vi.advanceTimersByTimeAsync(5_000);

    expect(onFailed).toHaveBeenCalledTimes(1);
    expect(onFailed.mock.calls[0]?.[0]).toEqual({ status: "failed", data: { error: "x" } });
    expect(onCompleted).not.toHaveBeenCalled();
    expect(s.calls).toBe(1);
  });

  it("times out at the deadline even if a check never returns", async () => {
    const api = vi.fn(() => new Promise(() => {}));
    const onTimeout = vi.fn();
    const onCompleted = vi.fn();
    makePoller(api)("st-4", { onTimeout, onCompleted });

    await vi.advanceTimersByTimeAsync(179_999);
    expect(onTimeout).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledTimes(1);
  });

  it("keeps polling (one at a time) until the deadline while the sign-in is pending", async () => {
    const { api, s } = fakeStatus({ completeAfter: Infinity });
    const onTimeout = vi.fn();
    makePoller(api)("st-5", { onTimeout });

    await vi.advanceTimersByTimeAsync(180_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
    const calls = s.calls;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(s.calls).toBe(calls); // nothing after the deadline
  });

  it("treats an expired sign-in like a timeout", async () => {
    const { api } = fakeStatus({ completeAfter: 1, final: { status: "expired" } });
    const onTimeout = vi.fn();
    makePoller(api)("st-6", { onTimeout });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(onTimeout).toHaveBeenCalledTimes(1);
  });

  it("keeps trying through network errors and bad bodies", async () => {
    let n = 0;
    const api = vi.fn(async () => {
      n++;
      if (n === 1) throw new Error("offline");
      if (n === 2) return { json: async () => JSON.parse("not json") };
      return reply({ status: "completed", data: {} });
    });
    const onCompleted = vi.fn();
    makePoller(api)("st-7", { onCompleted });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(api).toHaveBeenCalledTimes(3);
  });

  it("stops silently when cancelled, e.g. by a newer sign-in", async () => {
    const { api, s } = fakeStatus({ completeAfter: 2, latencyMs: 300 });
    const onCompleted = vi.fn();
    const onTimeout = vi.fn();
    const cancel = makePoller(api)("st-8", { onCompleted, onTimeout });

    await vi.advanceTimersByTimeAsync(600); // first check in flight
    cancel();
    await vi.advanceTimersByTimeAsync(5 * 60_000);

    expect(onCompleted).not.toHaveBeenCalled();
    expect(onTimeout).not.toHaveBeenCalled();
    expect(s.calls).toBe(1);
  });

  it("asks for the right state, and a handler that throws can't restart the poll", async () => {
    const { api, s } = fakeStatus({ completeAfter: 1 });
    const onCompleted = vi.fn(() => {
      throw new Error("boom");
    });
    makePoller(api)("st-9", { onCompleted });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(api).toHaveBeenCalledWith("/api/auth-status?state=st-9");
    expect(onCompleted).toHaveBeenCalledTimes(1);
    expect(s.calls).toBe(1);
  });
});

describe("the three sign-in flows in ui.html", () => {
  it("all use pollAuthStatus, and nothing polls with setInterval any more", () => {
    expect(UI).not.toMatch(/setInterval\(/);
    for (const fn of ["connectSlack", "connectGoogle", "startFigmaAuto"]) {
      const body = extractFunction(UI, fn);
      expect(body, fn).toContain("pollAuthStatus(state, {");
      expect(body, fn).toMatch(/onCompleted\(/);
      expect(body, fn).toMatch(/onTimeout\(\)/);
    }
  });
});

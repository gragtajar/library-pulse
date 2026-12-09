// @ts-check
/**
 * Session renewal (lib/session.js) and the plugin's side of it
 * (`adoptRenewedSession` in figma-plugin/ui.html).
 *
 * A token is good for 30 days after it was issued. A token used more than a
 * day after it was issued earns a fresh one in X-Session-Token, but never past
 * 90 days from the Figma sign-in that started the session.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import {
  MAX_SESSION_SECONDS,
  SESSION_RENEWAL_HEADER,
  mintSession,
  renewedSession,
  requireSession,
  verifySession,
} from "../backend/lib/session.js";
import { applyCors } from "../backend/lib/http.js";
import { AuthError } from "../backend/lib/errors.js";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const DAY = 24 * 60 * 60;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0); // ms

beforeAll(() => {
  process.env.ENCRYPTION_KEY = KEY;
});
afterEach(() => {
  vi.useRealTimers();
});

/** Decode a token's claims (test-only; the signature is checked by the code under test). */
const claimsOf = (/** @type {string} */ token) =>
  JSON.parse(Buffer.from(token.split(".")[0] ?? "", "base64url").toString("utf8"));

/**
 * Sign arbitrary claims the way session.js does, to build tokens from before
 * renewal existed ({ uid, exp } only).
 *
 * @param {Record<string, unknown>} claims
 */
function signRaw(claims) {
  const key = createHmac("sha256", Buffer.from(KEY, "hex"))
    .update("library-pulse/session/v1")
    .digest();
  const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
  const sig = createHmac("sha256", key).update(body).digest().toString("base64url");
  return `${body}.${sig}`;
}

/** A response stand-in that records headers. */
function fakeRes() {
  /** @type {Record<string, string>} */
  const headers = {};
  return {
    headers,
    setHeader(/** @type {string} */ k, /** @type {string} */ v) {
      headers[k] = v;
    },
  };
}

const at = (/** @type {number} */ ms) => {
  vi.useFakeTimers();
  vi.setSystemTime(ms);
};
const bearer = (/** @type {string} */ t) => ({ headers: { authorization: `Bearer ${t}` } });

describe("minting", () => {
  it("records when the session and its Figma sign-in began", () => {
    at(T0);
    const c = claimsOf(mintSession("42"));
    expect(c).toEqual({ uid: "42", iat: T0 / 1000, aut: T0 / 1000, exp: T0 / 1000 + 30 * DAY });
    expect(verifySession(mintSession("42"))).toEqual({ uid: "42" });
  });

  it("still expires a token on time", () => {
    at(T0);
    const token = mintSession("42");
    at(T0 + (30 * DAY + 1) * 1000);
    expect(() => verifySession(token)).toThrow(/session_expired/);
  });
});

describe("renewal", () => {
  it("gives nothing for a token less than a day old", () => {
    at(T0);
    const token = mintSession("42");
    at(T0 + (DAY - 60) * 1000);
    const res = fakeRes();
    expect(requireSession(bearer(token), res)).toBe("42");
    expect(res.headers).toEqual({});
  });

  it("gives a fresh 30-day token to a session in use, keeping its sign-in time", () => {
    at(T0);
    const token = mintSession("42");
    at(T0 + 20 * DAY * 1000);
    const res = fakeRes();
    expect(requireSession(bearer(token), res)).toBe("42");
    const fresh = res.headers[SESSION_RENEWAL_HEADER];
    expect(typeof fresh).toBe("string");
    expect(claimsOf(/** @type {string} */ (fresh))).toEqual({
      uid: "42",
      iat: T0 / 1000 + 20 * DAY,
      aut: T0 / 1000,
      exp: T0 / 1000 + 50 * DAY,
    });
    expect(verifySession(fresh)).toEqual({ uid: "42" });
  });

  it("keeps a session alive past 30 days while it is used", () => {
    at(T0);
    let token = mintSession("42");
    for (const day of [25, 50, 75]) {
      at(T0 + day * DAY * 1000);
      const res = fakeRes();
      requireSession(bearer(token), res);
      token = /** @type {string} */ (res.headers[SESSION_RENEWAL_HEADER]);
    }
    at(T0 + 85 * DAY * 1000);
    expect(requireSession(bearer(token))).toBe("42");
  });

  it("never renews past 90 days from the Figma sign-in", () => {
    at(T0);
    let token = mintSession("42");
    /** @type {ReturnType<typeof fakeRes>} */
    let res;
    for (const day of [25, 50]) {
      at(T0 + day * DAY * 1000);
      res = fakeRes();
      requireSession(bearer(token), res);
      token = /** @type {string} */ (res.headers[SESSION_RENEWAL_HEADER]);
    }
    at(T0 + 70 * DAY * 1000);
    res = fakeRes();
    requireSession(bearer(token), res);
    token = /** @type {string} */ (res.headers[SESSION_RENEWAL_HEADER]);
    expect(claimsOf(token).exp).toBe(T0 / 1000 + MAX_SESSION_SECONDS); // capped, not day 100

    at(T0 + 80 * DAY * 1000);
    res = fakeRes();
    requireSession(bearer(token), res);
    expect(res.headers).toEqual({}); // already runs to the cap

    at(T0 + (90 * DAY + 1) * 1000);
    expect(() => requireSession(bearer(token))).toThrow(/session_expired/);
  });

  it("renews a token minted before renewal existed, counting its sign-in as 30 days before it expires", () => {
    const issued = T0 / 1000;
    const legacy = signRaw({ uid: "42", exp: issued + 30 * DAY });
    at(T0 + 10 * DAY * 1000);
    const res = fakeRes();
    expect(requireSession(bearer(legacy), res)).toBe("42");
    expect(claimsOf(/** @type {string} */ (res.headers[SESSION_RENEWAL_HEADER]))).toEqual({
      uid: "42",
      iat: issued + 10 * DAY,
      aut: issued,
      exp: issued + 40 * DAY,
    });
  });

  it("is pure: the same claims and time give the same decision", () => {
    const claims = { uid: "42", iat: 1000, aut: 1000, exp: 1000 + 30 * DAY };
    expect(renewedSession(claims, 1000 + DAY - 1)).toBeNull();
    expect(typeof renewedSession(claims, 1000 + DAY)).toBe("string");
  });

  it("never fails a request: no response, or a response that can't take headers", () => {
    at(T0);
    const token = mintSession("42");
    at(T0 + 5 * DAY * 1000);
    expect(requireSession(bearer(token))).toBe("42");
    const broken = {
      setHeader() {
        throw new Error("headers already sent");
      },
    };
    expect(requireSession(bearer(token), broken)).toBe("42");
  });

  it("still refuses bad tokens, with or without a response", () => {
    const res = fakeRes();
    expect(() => requireSession({ headers: {} }, res)).toThrow(AuthError);
    expect(() => requireSession(bearer("x.y"), res)).toThrow(AuthError);
    // A different last character, always: replacing it with a fixed "A"
    // was no forgery whenever the signature already ended in "A".
    const real = signRaw({ uid: "42", exp: Math.floor(Date.now() / 1000) + DAY });
    const forged = real.slice(0, -1) + (real.endsWith("A") ? "B" : "A");
    expect(forged).not.toBe(real);
    expect(() => requireSession(bearer(forged), res)).toThrow(AuthError);
    expect(res.headers).toEqual({});
  });
});

describe("CORS", () => {
  it("lets the plugin read the renewal header", () => {
    const res = fakeRes();
    /** @type {any} */ (res).status = () => ({ end() {} });
    applyCors(
      /** @type {any} */ ({ method: "GET", headers: { origin: "null" } }),
      /** @type {any} */ (res),
    );
    expect(res.headers["Access-Control-Expose-Headers"]).toBe(SESSION_RENEWAL_HEADER);
  });
});

describe("the plugin's adoptRenewedSession (figma-plugin/ui.html)", () => {
  const UI = readFileSync(
    resolve(dirname(fileURLToPath(import.meta.url)), "../figma-plugin/ui.html"),
    "utf8",
  );
  const at0 = UI.indexOf("function adoptRenewedSession(");
  const open = UI.indexOf("{", at0);
  let depth = 0;
  let end = open;
  for (let i = open; i < UI.length; i++) {
    if (UI[i] === "{") depth++;
    else if (UI[i] === "}" && --depth === 0) {
      end = i + 1;
      break;
    }
  }
  const SOURCE = `(${UI.slice(at0, end)})`;

  /** @param {Record<string, any>} app */
  function run(app, header) {
    /** @type {Array<[string, unknown]>} */
    const stored = [];
    const fn = runInNewContext(SOURCE, {
      app,
      setStorage: (/** @type {string} */ k, /** @type {unknown} */ v) => stored.push([k, v]),
    });
    fn({
      headers: { get: (/** @type {string} */ n) => (n === "X-Session-Token" ? header : null) },
    });
    return stored;
  }

  it("keeps a renewed token in memory and in figma_auth, with the rest of figma_auth", () => {
    const app = { sessionToken: "old", figmaAuth: { figma_user_id: "42", session_token: "old" } };
    const stored = run(app, "new");
    expect(app.sessionToken).toBe("new");
    expect(stored).toEqual([["figma_auth", { figma_user_id: "42", session_token: "new" }]]);
  });

  it("ignores a response without one, or the same token", () => {
    const app = { sessionToken: "old", figmaAuth: { session_token: "old" } };
    expect(run(app, null)).toEqual([]);
    expect(run(app, "old")).toEqual([]);
    expect(app.sessionToken).toBe("old");
  });

  it("never brings back a session that was just cleared (a 401 elsewhere)", () => {
    const app = { sessionToken: null, figmaAuth: null };
    expect(run(app, "new")).toEqual([]);
    expect(app.sessionToken).toBeNull();
  });

  it("every api() call passes its response through it", () => {
    const api = UI.slice(
      UI.indexOf("async function api("),
      UI.indexOf("function adoptRenewedSession("),
    );
    expect(api).toContain("adoptRenewedSession(res);");
  });
});

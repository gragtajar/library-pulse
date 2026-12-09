// @ts-check
/**
 * Stateless session tokens for the plugin → backend API.
 *
 * Why this exists: the original `config` API trusted a self-asserted
 * `X-Figma-User` header as proof of identity. Figma user IDs aren't secret
 * (they appear in webhook payloads), so anyone could read/edit/delete anyone
 * else's configuration by setting that header. This module replaces that with
 * a real bearer credential.
 *
 * After a user completes Figma OAuth (which proves they control that Figma
 * account), the backend mints an HMAC-signed token bound to their Figma user
 * id. The plugin stores it and sends it as `Authorization: Bearer <token>`.
 * `requireSession()` verifies the signature + expiry and returns the verified
 * user id — there is no way for a client to forge an identity.
 *
 * The signing key is derived from `ENCRYPTION_KEY` (domain-separated) so we
 * don't introduce a new secret to deploy. Token format is `<body>.<sig>` where
 * both parts are base64url; `body` is `{ uid, exp, iat, aut }`.
 *
 * Renewal (idle timeout plus an absolute cap): a token is good for 30 days
 * after it was issued (`iat`). When the plugin uses a token that is more than a
 * day old, the response carries a fresh one in the `X-Session-Token` header,
 * good for another 30 days, so someone who keeps using the plugin isn't asked
 * to confirm Figma again every month. Renewal never goes past 90 days from the
 * Figma sign-in that started the session (`aut`): that is when the Figma
 * access token issued at that sign-in expires ("By default, access tokens
 * expire after 90 days": developers.figma.com/docs/rest-api/oauth-apps/), so
 * a session never outlives the Figma authorization behind it. OWASP: "All
 * sessions should implement an absolute timeout, regardless of session
 * activity" (cheatsheetseries.owasp.org, Session Management Cheat Sheet).
 *
 * Tokens minted before renewal existed carry only `{ uid, exp }`; they were
 * issued 30 days before `exp`, which stands in for both `iat` and `aut`.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { AuthError } from "./errors.js";

const DAY_SECONDS = 60 * 60 * 24;
const DEFAULT_TTL_SECONDS = 30 * DAY_SECONDS;
/** A token used more than this long after it was issued gets a fresh one. */
const RENEW_AFTER_SECONDS = DAY_SECONDS;
/** No session lasts longer than this after its Figma sign-in. */
export const MAX_SESSION_SECONDS = 90 * DAY_SECONDS;

/** The response header that carries a renewed token (exposed to the plugin by applyCors). */
export const SESSION_RENEWAL_HEADER = "X-Session-Token";

/** Derive a dedicated signing key from ENCRYPTION_KEY (never reuse it raw). */
function signingKey() {
  const hex = process.env.ENCRYPTION_KEY;
  if (!hex || hex.length !== 64 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error("ENCRYPTION_KEY (64-char hex) is required to sign sessions");
  }
  return createHmac("sha256", Buffer.from(hex, "hex")).update("library-pulse/session/v1").digest();
}

/** @param {Buffer|string} b */
function b64url(b) {
  return Buffer.from(b).toString("base64url");
}

const nowSeconds = () => Math.floor(Date.now() / 1000);

/**
 * @param {{ uid: string, exp: number, iat: number, aut: number }} claims
 * @returns {string}
 */
function sign(claims) {
  const body = b64url(JSON.stringify(claims));
  const sig = b64url(createHmac("sha256", signingKey()).update(body).digest());
  return `${body}.${sig}`;
}

/**
 * Mint a signed session token for a verified Figma user id, at a Figma
 * sign-in. The token expires after `ttlSeconds`, and never more than
 * `MAX_SESSION_SECONDS` after the sign-in.
 *
 * @param {string|number} figmaUserId
 * @param {number} [ttlSeconds]
 * @returns {string}
 */
export function mintSession(figmaUserId, ttlSeconds = DEFAULT_TTL_SECONDS) {
  const now = nowSeconds();
  return sign({
    uid: String(figmaUserId),
    iat: now,
    aut: now,
    exp: Math.min(now + ttlSeconds, now + MAX_SESSION_SECONDS),
  });
}

/**
 * @typedef {{ uid: string, exp: number, iat: number, aut: number }} SessionClaims
 */

/**
 * Verify a session token and return all its claims. Throws `AuthError` on any
 * problem. Older tokens without `iat`/`aut` get them derived from `exp`.
 *
 * @param {unknown} token
 * @returns {SessionClaims}
 */
function readSession(token) {
  if (typeof token !== "string" || token.indexOf(".") === -1) {
    throw new AuthError("missing_session");
  }
  const idx = token.indexOf(".");
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);

  const expected = b64url(createHmac("sha256", signingKey()).update(body).digest());
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    throw new AuthError("bad_session_signature");
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    throw new AuthError("bad_session_body");
  }
  if (!payload || typeof payload.uid !== "string" || typeof payload.exp !== "number") {
    throw new AuthError("bad_session_payload");
  }
  if (payload.exp * 1000 < Date.now()) {
    throw new AuthError("session_expired");
  }
  const legacyIssued = payload.exp - DEFAULT_TTL_SECONDS;
  const iat = typeof payload.iat === "number" ? payload.iat : legacyIssued;
  const aut = typeof payload.aut === "number" ? payload.aut : iat;
  return { uid: payload.uid, exp: payload.exp, iat, aut };
}

/**
 * Verify a session token. Throws `AuthError` on any problem.
 *
 * @param {unknown} token
 * @returns {{ uid: string }}
 */
export function verifySession(token) {
  return { uid: readSession(token).uid };
}

/**
 * A fresh token for a session that is due for renewal, or null: when the
 * token was issued less than a day ago, or it already runs to the 90-day cap.
 * Pure apart from the clock; exported for tests.
 *
 * @param {SessionClaims} claims
 * @param {number} [now]  seconds since the epoch
 * @returns {string | null}
 */
export function renewedSession(claims, now = nowSeconds()) {
  if (now - claims.iat < RENEW_AFTER_SECONDS) return null;
  const exp = Math.min(now + DEFAULT_TTL_SECONDS, claims.aut + MAX_SESSION_SECONDS);
  if (exp <= claims.exp) return null;
  return sign({ uid: claims.uid, iat: now, aut: claims.aut, exp });
}

/**
 * Extract and verify the bearer token from a request. Returns the verified
 * Figma user id. Given the response, it also attaches a renewed token in
 * `X-Session-Token` when the session is due for one (see the module comment);
 * renewal never fails a request.
 *
 * @param {{ headers?: Record<string, unknown> }} req
 * @param {{ setHeader: (name: string, value: string) => unknown }} [res]
 * @returns {string}
 */
export function requireSession(req, res) {
  const raw = req.headers?.["authorization"] ?? req.headers?.["Authorization"];
  const header = typeof raw === "string" ? raw : Array.isArray(raw) ? raw[0] : "";
  const match = /^Bearer\s+(.+)$/i.exec(header || "");
  if (!match) throw new AuthError("missing_authorization");
  const claims = readSession(match[1]);
  if (res) {
    try {
      const fresh = renewedSession(claims);
      if (fresh) res.setHeader(SESSION_RENEWAL_HEADER, fresh);
    } catch {
      // Renewal is a convenience; the request goes on with the current token.
    }
  }
  return claims.uid;
}

// @ts-check
/**
 * The Google Chat API calls Library Pulse makes
 * (developers.google.com/workspace/chat/api/reference/rest):
 *
 *   listSpaces     spaces.list, with the USER's token (chat.spaces.readonly):
 *                  "Lists spaces … that the caller is a member of".
 *   addAppToSpace  spaces.members.create, with the USER's token
 *                  (chat.memberships.app): adds "the calling app", member
 *                  name users/app. The app can't add itself with its own token.
 *   postMessage    spaces.messages.create, with the APP's token (chat.bot):
 *                  the update is posted by Library Pulse itself.
 *   listSpacePeople  spaces.members.list, with the APP's token (chat.bot):
 *                  the people in a space the app is in, for mentions.
 *
 * Every failure is a `ChatApiError` with a short machine-readable code the
 * callers map to a delivery status or a plugin error.
 */

import { createHash } from "node:crypto";
import { fetchWithTimeout } from "./http.js";

export const CHAT_API = "https://chat.googleapis.com/v1";
/** The whole message, contents included (messages.create reference). */
export const CHAT_MESSAGE_MAX_BYTES = 32_000;

export class ChatApiError extends Error {
  /**
   * @param {string} code
   * @param {number} status
   * @param {string} [detail]  Google's `error.message`
   * @param {string} [reason]  Google's `ErrorInfo.reason`, e.g. ACCESS_TOKEN_SCOPE_INSUFFICIENT
   */
  constructor(code, status, detail, reason) {
    super(`chat_api_error:${code}`);
    this.name = "ChatApiError";
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.reason = reason;
  }
}

/** @typedef {{ name: string, displayName: string, spaceType: string }} ChatSpace */

/**
 * @param {string} accessToken
 * @param {{ pageSize?: number, maxPages?: number }} [opts]
 * @returns {Promise<{ spaces: ChatSpace[], truncated: boolean }>}
 */
export async function listSpaces(accessToken, opts = {}) {
  const pageSize = opts.pageSize ?? 1000;
  const maxPages = opts.maxPages ?? 5;
  /** @type {ChatSpace[]} */
  const spaces = [];
  let pageToken = "";
  let pages = 0;
  do {
    const url = new URL(`${CHAT_API}/spaces`);
    url.searchParams.set("pageSize", String(pageSize));
    // Named spaces only: group chats and DMs have no display name to pick by.
    url.searchParams.set("filter", 'spaceType = "SPACE"');
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const data = await chatRequest(accessToken, "GET", url.toString());
    for (const s of Array.isArray(data.spaces) ? data.spaces : []) {
      if (typeof s?.name !== "string") continue;
      spaces.push({
        name: s.name,
        displayName: typeof s.displayName === "string" ? s.displayName : "",
        spaceType: typeof s.spaceType === "string" ? s.spaceType : "SPACE",
      });
    }
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
    pages++;
  } while (pageToken && pages < maxPages);
  return { spaces, truncated: Boolean(pageToken) };
}

/**
 * Add the Library Pulse app to a space on the user's behalf. Already a member
 * (409 ALREADY_EXISTS) counts as done.
 *
 * @param {string} accessToken  the user's token
 * @param {string} spaceName    "spaces/…"
 */
export async function addAppToSpace(accessToken, spaceName) {
  assertSpaceName(spaceName);
  try {
    await chatRequest(accessToken, "POST", `${CHAT_API}/${spaceName}/members`, {
      member: { name: "users/app", type: "BOT" },
    });
  } catch (err) {
    if (err instanceof ChatApiError && err.status === 409) return;
    throw err;
  }
}

/**
 * The people in a space, as the app sees them: spaces.members.list with the
 * APP's token (chat.bot), which "lists memberships in spaces that the Chat
 * app has access to". Only people (`member.type = "HUMAN"`) who have joined
 * are returned; with app authentication Google always fills in their
 * `displayName` (User reference). Used for the custom message's @ list and,
 * before an update is posted, to mention a person only in a space they're in.
 *
 * @param {string} appToken   the app's token (chat.bot)
 * @param {string} spaceName  "spaces/…"
 * @param {{ maxPages?: number }} [opts]
 * @returns {Promise<{ members: Array<{ name: string, displayName: string }>, truncated: boolean }>}
 */
export async function listSpacePeople(appToken, spaceName, opts = {}) {
  assertSpaceName(spaceName);
  const maxPages = opts.maxPages ?? 3;
  /** @type {Array<{ name: string, displayName: string }>} */
  const members = [];
  let pageToken = "";
  let pages = 0;
  do {
    const url = new URL(`${CHAT_API}/${spaceName}/members`);
    url.searchParams.set("pageSize", "1000");
    url.searchParams.set("filter", 'member.type = "HUMAN"');
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const data = await chatRequest(appToken, "GET", url.toString());
    for (const m of Array.isArray(data.memberships) ? data.memberships : []) {
      if (m?.state !== undefined && m.state !== "JOINED") continue;
      const name = m?.member?.name;
      if (typeof name !== "string" || !/^users\/\d{1,40}$/.test(name)) continue;
      members.push({
        name,
        displayName: typeof m.member.displayName === "string" ? m.member.displayName : "",
      });
    }
    pageToken = typeof data.nextPageToken === "string" ? data.nextPageToken : "";
    pages++;
  } while (pageToken && pages < maxPages);
  return { members, truncated: Boolean(pageToken) };
}

/**
 * Post a message (text, and optionally cards) as the app. `requestId` is derived from the event and
 * the space, so a retried send after a partial failure can't post twice
 * (messages.create: "Specifying a request ID makes the request idempotent").
 *
 * The text is always read as Chat markup (`*bold*`, `<url|label>`), which is
 * what gchat-message.js writes. Without `markupSyntax`, Google applies the
 * app's default, and "Newly created Chat apps default to Markdown", where
 * `*text*` is italic and links are `[label](url)`
 * (developers.google.com/workspace/chat/format-messages).
 *
 * @param {string} appToken   the app's token (chat.bot)
 * @param {string} spaceName  "spaces/…"
 * @param {string | { text: string, cardsV2?: Array<{ cardId: string, card: Record<string, any> }> }} message
 * @param {string} idempotencyKey
 * @returns {Promise<{ name: string }>}
 */
export async function postMessage(appToken, spaceName, message, idempotencyKey) {
  assertSpaceName(spaceName);
  const url = new URL(`${CHAT_API}/${spaceName}/messages`);
  url.searchParams.set("requestId", uuidFrom(idempotencyKey));
  const { text, cardsV2 } = typeof message === "string" ? { text: message, cardsV2: [] } : message;
  const body = {
    text,
    markupSyntax: "MARKUP_SYNTAX_CHAT",
    ...(cardsV2 && cardsV2.length > 0 ? { cardsV2 } : {}),
  };
  const data = await chatRequest(appToken, "POST", url.toString(), body);
  return { name: typeof data.name === "string" ? data.name : "" };
}

/**
 * @param {string} token
 * @param {"GET" | "POST"} method
 * @param {string} url
 * @param {unknown} [body]
 * @returns {Promise<any>}
 */
async function chatRequest(token, method, url, body) {
  /** @type {Response} */
  let res;
  try {
    res = await fetchWithTimeout(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      timeoutMs: 8_000,
    });
  } catch (err) {
    throw new ChatApiError("network", 0, err instanceof Error ? err.message : String(err));
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new ChatApiError(
      errorCode(res.status, data),
      res.status,
      typeof data?.error?.message === "string" ? data.error.message : undefined,
      errorReason(data),
    );
  }
  return data;
}

/**
 * @param {number} status
 * @param {any} data
 */
function errorCode(status, data) {
  const reason = String(data?.error?.status || "").toUpperCase();
  if (status === 401) return "unauthenticated";
  if (status === 403) return reason === "PERMISSION_DENIED" ? "permission_denied" : "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "already_exists";
  if (status === 429) return "rate_limited";
  return `http_${status}`;
}

/**
 * The `reason` of the first `google.rpc.ErrorInfo` in the error's details,
 * which says WHY a 403 happened (a missing scope, a disabled API, …) where
 * `error.message` only says that it did.
 *
 * @param {any} data
 * @returns {string | undefined}
 */
function errorReason(data) {
  const details = data?.error?.details;
  if (!Array.isArray(details)) return undefined;
  const info = details.find((d) => typeof d?.reason === "string" && d.reason);
  return info ? String(info.reason).slice(0, 80) : undefined;
}

/** @param {string} name */
export function assertSpaceName(name) {
  if (typeof name !== "string" || !/^spaces\/[A-Za-z0-9_-]{1,128}$/.test(name)) {
    throw new ChatApiError("invalid_space_name", 0);
  }
}

/**
 * A stable UUID-shaped id from any string (for the request id).
 * @param {string} key
 */
function uuidFrom(key) {
  const h = createHash("sha256").update(key).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

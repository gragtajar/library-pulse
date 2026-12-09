// @ts-check
/**
 * Google Chat delivery, the counterpart of lib/email-delivery.js:
 *
 *   ensureAppMemberships  after a config save, add the Library Pulse app to
 *                         the chosen spaces with the USER's token.
 *   spacesNeedingApp      which of a config's stored spaces have no recorded
 *                         membership (a refused or never-attempted add), so a
 *                         later save can try those again, not only new ones.
 *   sendPublishChats      on a publish, post the update to each space as the
 *                         APP, deduped per space via notification_log
 *                         (`recipient` = the space name) so a Figma retry
 *                         re-drives only the spaces that were missed.
 *
 * Neither throws for a per-space failure: both count and report, and the
 * webhook turns the counts into the config's delivery_status.
 */

import supabase from "./supabase.js";
import { logger } from "./logger.js";
import { hasSentEmailDelivery, TEST_UPDATE_EVENT } from "./idempotency.js";
import { addAppToSpace, ChatApiError, listSpacePeople, postMessage } from "./google-chat.js";
import { AppAuthError, getAppAccessToken } from "./google-app-auth.js";
import { userAccessToken } from "./google-installations.js";
import {
  buildChatCards,
  buildChatText,
  buildTestChatText,
  noteMentionsPeople,
} from "./gchat-message.js";
import { UpstreamError } from "./errors.js";

/** @typedef {{ name: string, display_name?: string }} ConfigSpace */

/**
 * @typedef {Object} ChatConfig
 * @property {string} id
 * @property {string} figma_file_key
 * @property {unknown} [gchat_spaces]
 * @property {string | null} [gchat_timezone]
 * @property {string | null} [custom_message]
 * @property {import("./custom-note.js").Mention[] | null} [custom_mentions]
 * @property {string | null} [google_installation_id]
 */

/**
 * @param {unknown} v
 * @returns {ConfigSpace[]}
 */
export function normalizeSpaceList(v) {
  if (!Array.isArray(v)) return [];
  /** @type {ConfigSpace[]} */
  const out = [];
  for (const s of v) {
    const name = typeof s === "string" ? s : s?.name;
    if (typeof name !== "string" || !/^spaces\/[A-Za-z0-9_-]{1,128}$/.test(name)) continue;
    if (out.some((x) => x.name === name)) continue;
    out.push({
      name,
      display_name: typeof s?.display_name === "string" ? s.display_name.slice(0, 128) : "",
    });
  }
  return out;
}

/**
 * Add the app to each space on the user's behalf and record the membership.
 *
 * @param {import("./google-installations.js").GoogleInstallation} installation
 * @param {ConfigSpace[]} spaces
 * @returns {Promise<{ added: number, failed: number, errors: string[] }>}
 */
export async function ensureAppMemberships(installation, spaces) {
  if (spaces.length === 0) return { added: 0, failed: 0, errors: [] };
  /** @type {string} */
  let token;
  try {
    token = await userAccessToken(installation);
  } catch (err) {
    const code = err instanceof UpstreamError ? err.message : "google_token_failed";
    return { added: 0, failed: spaces.length, errors: spaces.map(() => code) };
  }

  let added = 0;
  let failed = 0;
  /** @type {string[]} */
  const errors = [];
  for (const space of spaces) {
    try {
      await addAppToSpace(token, space.name);
      await rememberSpace(space, { app_member: true, removed_at: null });
      added++;
    } catch (err) {
      failed++;
      const code = err instanceof ChatApiError ? err.code : "unknown";
      errors.push(code);
      logger.warn("gchat_add_app_failed", { space: space.name, code, ...chatErrorFields(err) });
    }
  }
  return { added, failed, errors };
}

/**
 * The spaces among `spaces` with no recorded membership: no `gchat_spaces`
 * row at all (the add was refused, so nothing was remembered) or one that
 * says the app was removed. A save re-tries exactly these.
 *
 * @param {ConfigSpace[]} spaces
 * @returns {Promise<ConfigSpace[]>}
 */
export async function spacesNeedingApp(spaces) {
  if (spaces.length === 0) return [];
  const { data: rows, error } = await supabase
    .from("gchat_spaces")
    .select("space_name, app_member")
    .in(
      "space_name",
      spaces.map((s) => s.name),
    );
  if (error) {
    logger.warn("gchat_space_lookup_failed", { err: error });
    return [];
  }
  const member = new Set(
    (rows ?? []).filter((r) => r.app_member === true).map((r) => r.space_name),
  );
  return spaces.filter((s) => !member.has(s.name));
}

/**
 * The membership state of each chosen space, for the dashboard: `app_member`
 * true (the app is in the space), false (it was removed) or null (nothing
 * recorded, which after a save means the add was refused); `muted` when the
 * space said "stop". Throws on a lookup failure so the caller can leave the
 * states out rather than show every space as missing.
 *
 * @param {ConfigSpace[]} spaces
 * @returns {Promise<Array<{ name: string, display_name: string, app_member: boolean | null, muted: boolean }>>}
 */
export async function membershipStates(spaces) {
  if (spaces.length === 0) return [];
  const { data: rows, error } = await supabase
    .from("gchat_spaces")
    .select("space_name, app_member, muted")
    .in(
      "space_name",
      spaces.map((s) => s.name),
    );
  if (error) {
    logger.warn("gchat_space_lookup_failed", { err: error });
    throw new UpstreamError("gchat_space_lookup_failed");
  }
  const byName = new Map((rows ?? []).map((r) => [r.space_name, r]));
  return spaces.map((s) => {
    const row = byName.get(s.name);
    return {
      name: s.name,
      display_name: s.display_name ?? "",
      app_member: row ? row.app_member === true : null,
      muted: row?.muted === true,
    };
  });
}

/**
 * What Google said, for the log line: the HTTP status, its `ErrorInfo.reason`
 * and the start of its message. None of these carry a token or an address.
 *
 * @param {unknown} err
 */
function chatErrorFields(err) {
  if (!(err instanceof ChatApiError)) {
    return { detail: err instanceof Error ? err.message.slice(0, 200) : String(err).slice(0, 200) };
  }
  return {
    status: err.status,
    ...(err.reason ? { reason: err.reason } : {}),
    ...(err.detail ? { detail: err.detail.slice(0, 200) } : {}),
  };
}

/**
 * @param {ConfigSpace} space
 * @param {Record<string, unknown>} patch
 */
async function rememberSpace(space, patch) {
  const { error } = await supabase.from("gchat_spaces").upsert(
    {
      space_name: space.name,
      display_name: space.display_name || null,
      space_type: "SPACE",
      last_event_at: new Date().toISOString(),
      ...patch,
    },
    { onConflict: "space_name" },
  );
  if (error) logger.warn("gchat_space_upsert_failed", { space: space.name, err: error });
}

/**
 * Post one publish update to every chosen space that hasn't received this
 * event yet, skipping spaces the app was removed from or that asked to stop.
 *
 * @param {{ config: ChatConfig, payload: Record<string, any>, fileKey: string, eventKey: string, assets?: import("./asset-details.js").AssetIndex | null }} args
 *   `assets`: item thumbnails and links (figma-assets.js).
 * @returns {Promise<{ sent: number, failed: number, skipped: number, total: number, errorCodes: string[] }>}
 */
export async function sendPublishChats({ config, payload, fileKey, eventKey, assets = null }) {
  const spaces = normalizeSpaceList(config.gchat_spaces);
  const total = spaces.length;
  if (total === 0) {
    logger.info("webhook_gchat_no_spaces", { config_id: config.id });
    return { sent: 0, failed: 0, skipped: 0, total, errorCodes: [] };
  }

  let sent = 0;
  let failed = 0;
  let skipped = 0;
  /** @type {string[]} */
  const errorCodes = [];

  // Which spaces still want updates (removed or muted ones are skipped).
  const { data: rows } = await supabase
    .from("gchat_spaces")
    .select("space_name, app_member, muted")
    .in(
      "space_name",
      spaces.map((s) => s.name),
    );
  const state = new Map((rows ?? []).map((r) => [r.space_name, r]));

  /** @type {ConfigSpace[]} */
  const pending = [];
  for (const space of spaces) {
    const st = state.get(space.name);
    if (st && (st.app_member === false || st.muted === true)) {
      skipped++;
      continue;
    }
    if (await hasSentEmailDelivery(eventKey, config.id, space.name)) skipped++;
    else pending.push(space);
  }
  if (pending.length === 0) return { sent, failed, skipped, total, errorCodes };

  /** @type {string} */
  let appToken;
  try {
    appToken = await getAppAccessToken();
  } catch (err) {
    const code = err instanceof AppAuthError ? err.code : "app_auth_failed";
    for (const space of pending) {
      await logDelivery(config, fileKey, eventKey, space.name, code);
      failed++;
      errorCodes.push(code);
    }
    return { sent, failed, skipped, total, errorCodes };
  }

  const note = config.custom_message ?? null;
  const mentions = Array.isArray(config.custom_mentions) ? config.custom_mentions : [];
  const peopleMentioned = noteMentionsPeople(note, mentions);
  /**
   * @param {Set<string> | null} members
   * @param {boolean} [withMentions]  false: every mention as plain text
   */
  const textFor = (members, withMentions = true) =>
    buildChatText(payload, fileKey, {
      note,
      mentions: withMentions ? mentions : [],
      members,
      timezone: config.gchat_timezone ?? null,
      assets,
    });
  // Without a mentioned person the text is the same in every space.
  const shared = peopleMentioned ? null : textFor(null);
  const plainText = textFor(null, false);
  const cardsV2 = buildChatCards(payload, assets);

  for (const space of pending) {
    try {
      const key = `${eventKey}:${config.id}:${space.name}`;
      const text = shared ?? textFor(await peopleIn(appToken, space.name, config.id));
      await postWithMentions(appToken, space.name, text, plainText, cardsV2, key);
      await logDelivery(config, fileKey, eventKey, space.name, null);
      sent++;
    } catch (err) {
      const code = err instanceof ChatApiError ? err.code : "unknown";
      await logDelivery(config, fileKey, eventKey, space.name, code);
      // The app is no longer in the space: remember it, so the plugin can say so.
      if (code === "not_found" || code === "permission_denied") {
        await rememberSpace(space, { app_member: false, removed_at: new Date().toISOString() });
      }
      failed++;
      errorCodes.push(code);
      logger.warn("gchat_post_failed", {
        config_id: config.id,
        space: space.name,
        code,
        ...chatErrorFields(err),
      });
    }
  }

  return { sent, failed, skipped, total, errorCodes };
}

/**
 * The dashboard's "Send test update": post the test message in every chosen
 * space that still wants updates (spaces the app was removed from, or that
 * said "stop", are skipped, as for an update). Logged under
 * TEST_UPDATE_EVENT with `runKey`; a space that answers "not found" or
 * "permission denied" is remembered as one the app left, as after an update,
 * so the dashboard can say so.
 *
 * @param {ChatConfig & { figma_file_name?: string | null }} config
 * @param {string} runKey  this press's event_key
 * @returns {Promise<{ sent: number, failed: number, skipped: number, total: number, errorCodes: string[] }>}
 */
export async function sendTestChats(config, runKey) {
  const spaces = normalizeSpaceList(config.gchat_spaces);
  const total = spaces.length;
  let sent = 0;
  let failed = 0;
  let skipped = 0;
  /** @type {string[]} */
  const errorCodes = [];
  if (total === 0) return { sent, failed, skipped, total, errorCodes };

  const { data: rows } = await supabase
    .from("gchat_spaces")
    .select("space_name, app_member, muted")
    .in(
      "space_name",
      spaces.map((s) => s.name),
    );
  const state = new Map((rows ?? []).map((r) => [r.space_name, r]));
  const pending = spaces.filter((space) => {
    const st = state.get(space.name);
    return !(st && (st.app_member === false || st.muted === true));
  });
  skipped = total - pending.length;
  if (pending.length === 0) return { sent, failed, skipped, total, errorCodes };

  const fileKey = config.figma_file_key;
  /** @type {string} */
  let appToken;
  try {
    appToken = await getAppAccessToken();
  } catch (err) {
    const code = err instanceof AppAuthError ? err.code : "app_auth_failed";
    for (const space of pending) {
      await logDelivery(config, fileKey, runKey, space.name, code, TEST_UPDATE_EVENT);
      failed++;
      errorCodes.push(code);
    }
    return { sent, failed, skipped, total, errorCodes };
  }

  const text = buildTestChatText(config.figma_file_name, fileKey);
  const results = await Promise.allSettled(
    pending.map(async (space) => {
      try {
        await postMessage(appToken, space.name, { text }, `${runKey}:${space.name}`);
      } catch (err) {
        const code = err instanceof ChatApiError ? err.code : "unknown";
        await logDelivery(config, fileKey, runKey, space.name, code, TEST_UPDATE_EVENT);
        if (code === "not_found" || code === "permission_denied") {
          await rememberSpace(space, { app_member: false, removed_at: new Date().toISOString() });
        }
        logger.warn("gchat_test_post_failed", {
          config_id: config.id,
          space: space.name,
          code,
          ...chatErrorFields(err),
        });
        throw new ChatApiError(code, err instanceof ChatApiError ? err.status : 0);
      }
      await logDelivery(config, fileKey, runKey, space.name, null, TEST_UPDATE_EVENT);
    }),
  );
  for (const r of results) {
    if (r.status === "fulfilled") sent++;
    else {
      failed++;
      errorCodes.push(r.reason instanceof ChatApiError ? r.reason.code : "unknown");
    }
  }
  return { sent, failed, skipped, total, errorCodes };
}

/**
 * The "users/…" names of the people in a space, so the custom message
 * mentions a person only where they are; null when they can't be read (the
 * names then stay plain text, and the update still goes out).
 *
 * @param {string} appToken
 * @param {string} spaceName
 * @param {string} configId
 * @returns {Promise<Set<string> | null>}
 */
async function peopleIn(appToken, spaceName, configId) {
  try {
    const { members, truncated } = await listSpacePeople(appToken, spaceName);
    if (truncated)
      logger.info("gchat_members_truncated", { config_id: configId, space: spaceName });
    return new Set(members.map((m) => m.name));
  } catch (err) {
    logger.warn("gchat_members_failed", {
      config_id: configId,
      space: spaceName,
      code: err instanceof ChatApiError ? err.code : "unknown",
      ...chatErrorFields(err),
    });
    return null;
  }
}

/**
 * Post the update; if Chat refuses it (400 or 403) and the custom message
 * mentions anyone, post it once more with every name as plain text, so a
 * refused mention (an @all a space doesn't allow, say) never costs the update
 * itself. That retry has its own request ID, like the card fallback's.
 *
 * @param {string} appToken
 * @param {string} spaceName
 * @param {string} text        with this space's mentions
 * @param {string} plainText   the same with no mentions
 * @param {Array<{ cardId: string, card: Record<string, any> }>} cardsV2
 * @param {string} idempotencyKey
 */
async function postWithMentions(appToken, spaceName, text, plainText, cardsV2, idempotencyKey) {
  try {
    return await postWithPreview(appToken, spaceName, text, cardsV2, idempotencyKey);
  } catch (err) {
    const refused = err instanceof ChatApiError && (err.status === 400 || err.status === 403);
    if (!refused || text === plainText) throw err;
    logger.warn("gchat_mentions_refused", { space: spaceName, ...chatErrorFields(err) });
    return postWithPreview(appToken, spaceName, plainText, cardsV2, `${idempotencyKey}:plain`);
  }
}

/**
 * Post the update with its preview card; if Chat refuses the card (a 400, for
 * example an image it can't use), post the text alone. The text carries every
 * item and link, so nothing is lost. The retry has its own request ID, since
 * Chat answers a repeated requestId with the message it already has.
 *
 * @param {string} appToken
 * @param {string} spaceName
 * @param {string} text
 * @param {Array<{ cardId: string, card: Record<string, any> }>} cardsV2
 * @param {string} idempotencyKey
 */
async function postWithPreview(appToken, spaceName, text, cardsV2, idempotencyKey) {
  if (cardsV2.length === 0) return postMessage(appToken, spaceName, { text }, idempotencyKey);
  try {
    return await postMessage(appToken, spaceName, { text, cardsV2 }, idempotencyKey);
  } catch (err) {
    if (!(err instanceof ChatApiError) || err.status !== 400) throw err;
    logger.warn("gchat_card_refused", { space: spaceName, ...chatErrorFields(err) });
    return postMessage(appToken, spaceName, { text }, `${idempotencyKey}:text`);
  }
}

/**
 * @param {ChatConfig} config
 * @param {string} fileKey
 * @param {string} eventKey
 * @param {string} spaceName
 * @param {string | null} errorCode
 * @param {string} [eventType]
 */
async function logDelivery(
  config,
  fileKey,
  eventKey,
  spaceName,
  errorCode,
  eventType = "LIBRARY_PUBLISH",
) {
  const { error } = await supabase.from("notification_log").insert({
    configuration_id: config.id,
    figma_file_key: fileKey,
    event_type: eventType,
    event_key: eventKey,
    recipient: spaceName,
    status: errorCode ? "failed" : "sent",
    error_message: errorCode ? errorCode.slice(0, 200) : null,
  });
  if (error) logger.warn("gchat_log_insert_failed", { config_id: config.id, err: error });
}

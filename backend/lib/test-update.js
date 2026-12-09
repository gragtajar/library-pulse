// @ts-check
/**
 * The dashboard's "Send test update": a short message, to the file's own
 * destination, that says it is a test and that Library Pulse is connected.
 *
 *   Slack        every chosen channel, as the bot (like an update).
 *   Google Chat  every chosen space that still wants updates, as the app.
 *   Email        every CONFIRMED address, with the usual unsubscribe link;
 *                pending, unsubscribed and bounced addresses get nothing.
 *
 * Only a file whose updates would go out today can send one: not while it's
 * paused, or while the Figma connection behind it is revoked, and only with
 * somewhere to send it. At most TEST_UPDATES_PER_DAY presses a day per file
 * reach anyone, so the button can't be used to flood a channel or an inbox.
 *
 * Every attempt is logged in `notification_log` under TEST_UPDATE_EVENT with
 * this press's own key, which keeps it out of the publish dedupe and the
 * daily cap on publish emails. Like an update, the outcome sets the config's
 * delivery_status (lib/delivery-status-store.js): a test that reaches every
 * target clears "Deliveries failing", one that can't shows why.
 */

import { randomUUID } from "node:crypto";
import { decrypt } from "./encryption.js";
import { fetchWithTimeout } from "./http.js";
import { logger } from "./logger.js";
import supabase from "./supabase.js";
import { UpstreamError, ValidationError } from "./errors.js";
import { buildTestSlackBlocks, testFallbackText } from "./slack-blocks.js";
import { countTestUpdatesSince, TEST_UPDATE_EVENT } from "./idempotency.js";
import { sendTestEmails } from "./email-delivery.js";
import { sendTestChats, normalizeSpaceList } from "./gchat-delivery.js";
import { confirmedRecipients, normalizeRecipientList } from "./email-recipients.js";
import { updateDeliveryStatus } from "./delivery-status-store.js";

/** Presses per file per 24 hours that may reach someone. */
export const TEST_UPDATES_PER_DAY = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * @typedef {{ id: string, figma_file_key: string } & Record<string, any>} TestConfig
 *   a config row; for Slack, with `slack_installations(bot_token_enc)` joined
 * @typedef {{ sent: number, failed: number, skipped: number, total: number, errorCodes: string[] }} SendCounts
 * @typedef {SendCounts & { destination: "slack" | "email" | "gchat" }} TestUpdateResult
 */

/**
 * Send one test update for a config. Throws a ValidationError (whose code the
 * plugin shows) when the file can't send one now, and an UpstreamError when
 * the daily count can't be read (better no test than an unlimited one).
 *
 * @param {TestConfig} config
 * @param {{ now?: number }} [opts]
 * @returns {Promise<TestUpdateResult>}
 */
export async function sendTestUpdate(config, opts = {}) {
  if (config.is_active === false) throw new ValidationError("test_update_paused");
  if (config.delivery_status === "figma_revoked") {
    throw new ValidationError("test_update_figma_revoked");
  }
  const destination = destinationOf(config);
  if (!hasTargets(config, destination)) throw new ValidationError("test_update_no_targets");

  const since = new Date((opts.now ?? Date.now()) - DAY_MS).toISOString();
  const used = await countTestUpdatesSince(config.id, since);
  if (used === null) throw new UpstreamError("test_update_count_failed");
  if (used >= TEST_UPDATES_PER_DAY) throw new ValidationError("test_update_limit");

  const runKey = `test:${randomUUID()}`;
  /** @type {SendCounts} */
  let r;
  if (destination === "email") r = await sendTestEmails(config, runKey);
  else if (destination === "gchat") r = await sendTestChats(config, runKey);
  else r = await sendTestSlack(config, runKey);

  if (r.sent + r.failed > 0) await updateDeliveryStatus(config, r.errorCodes, r.failed);
  logger.info("test_update_sent", {
    config_id: config.id,
    destination,
    sent: r.sent,
    failed: r.failed,
    skipped: r.skipped,
    total: r.total,
  });
  return { destination, ...r };
}

/**
 * A config without the column predates destinations: a Slack config.
 *
 * @param {Record<string, any>} config
 * @returns {"slack" | "email" | "gchat"}
 */
function destinationOf(config) {
  return config.destination === "email" || config.destination === "gchat"
    ? config.destination
    : "slack";
}

/**
 * @param {Record<string, any>} config
 * @param {"slack" | "email" | "gchat"} destination
 */
function hasTargets(config, destination) {
  if (destination === "email") {
    return confirmedRecipients(normalizeRecipientList(config.email_recipients)).length > 0;
  }
  if (destination === "gchat") return normalizeSpaceList(config.gchat_spaces).length > 0;
  return channelIds(config).length > 0;
}

/** @param {Record<string, any>} config */
function channelIds(config) {
  const channels = Array.isArray(config.channels) ? config.channels : [];
  return channels
    .map((c) => (typeof c === "string" ? c : c?.id))
    .filter((x) => typeof x === "string" && x.length > 0);
}

/**
 * Post the test message to every chosen Slack channel at once (at most 3).
 *
 * @param {TestConfig} config
 * @param {string} runKey
 * @returns {Promise<SendCounts>}
 */
async function sendTestSlack(config, runKey) {
  const ids = channelIds(config);
  const tokenEnc = config.slack_installations?.bot_token_enc;
  // No Slack installation behind the config: record it as Slack's own
  // "invalid_auth" for every channel, so the dashboard asks to add Library
  // Pulse to Slack again, as it would after an update.
  if (!tokenEnc) {
    for (const id of ids) await logSlack(config, runKey, id, "invalid_auth");
    return {
      sent: 0,
      failed: ids.length,
      skipped: 0,
      total: ids.length,
      errorCodes: ids.map(() => "invalid_auth"),
    };
  }

  // A token that can't be decrypted is a server problem (the encryption
  // key), not Slack's: fail the request without touching the config.
  /** @type {string} */
  let token;
  try {
    token = decrypt(tokenEnc);
  } catch {
    logger.error("test_update_token_decrypt_failed", { config_id: config.id });
    throw new UpstreamError("slack_token_unreadable");
  }

  const text = testFallbackText(config.figma_file_name);
  const blocks = buildTestSlackBlocks(config.figma_file_name, config.figma_file_key);
  const results = await Promise.allSettled(
    ids.map(async (channel) => {
      /** @type {any} */
      let data;
      try {
        const res = await fetchWithTimeout("https://slack.com/api/chat.postMessage", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ channel, text, blocks }),
          timeoutMs: 8_000,
        });
        data = await res.json();
      } catch {
        data = { ok: false, error: "network" };
      }
      const code = data?.ok ? null : String(data?.error ?? "unknown_error").slice(0, 200);
      await logSlack(config, runKey, channel, code);
      if (code) throw new Error(code);
    }),
  );

  let sent = 0;
  let failed = 0;
  /** @type {string[]} */
  const errorCodes = [];
  for (const r of results) {
    if (r.status === "fulfilled") sent++;
    else {
      failed++;
      errorCodes.push(r.reason instanceof Error ? r.reason.message : "unknown");
    }
  }
  return { sent, failed, skipped: 0, total: ids.length, errorCodes };
}

/**
 * @param {TestConfig} config
 * @param {string} runKey
 * @param {string} channelId
 * @param {string | null} errorCode
 */
async function logSlack(config, runKey, channelId, errorCode) {
  const { error } = await supabase.from("notification_log").insert({
    configuration_id: config.id,
    figma_file_key: config.figma_file_key,
    event_type: TEST_UPDATE_EVENT,
    event_key: runKey,
    slack_channel_id: channelId,
    status: errorCode ? "failed" : "sent",
    error_message: errorCode,
  });
  if (error) logger.warn("test_update_log_failed", { config_id: config.id, err: error });
}

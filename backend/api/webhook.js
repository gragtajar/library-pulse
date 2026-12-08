// @ts-check
/**
 * POST /api/webhook — receives Figma `LIBRARY_PUBLISH` events.
 *
 * Pipeline:
 *   1. Method + event-type checks (answer PING, ignore other types).
 *   2. Look up the webhook row by `webhook_id` and verify the passcode with a
 *      constant-time compare. The row is bound to the user + file that
 *      registered it, so a valid passcode can only ever post to *that user's*
 *      config for *that file* — never across tenants.
 *   3. Look up active configs for (webhook owner, file).
 *   4. Store the event as one part of its publish and answer Figma. Figma can
 *      split one publish into several events (one per asset type, and more for
 *      big publishes); after the response, the invocation holding the last
 *      part merges them and sends ONE message (lib/publish-batch.js).
 *   5. Fan out to the config's destination — each Slack channel, Google Chat
 *      space or confirmed email recipient — with bounded concurrency, deduped
 *      per target so a Figma retry after a partial send re-drives only the
 *      ones that were missed.
 *
 * Until migration 009 (publish_parts) runs, step 4 is skipped and each event
 * is sent on its own, as before.
 *
 * This endpoint never sets CORS — Figma calls it server-to-server.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import { waitUntil } from "@vercel/functions";
import supabase from "../lib/supabase.js";
import { decrypt } from "../lib/encryption.js";
import { buildSlackBlocks, fallbackText } from "../lib/slack-blocks.js";
import { deriveEventKey, hasSentDelivery } from "../lib/idempotency.js";
import { fetchWithTimeout, withErrorHandling } from "../lib/http.js";
import { logger } from "../lib/logger.js";
import { deliveryStatusFor } from "../lib/delivery-status.js";
import { sendPublishEmails } from "../lib/email-delivery.js";
import { sendPublishChats } from "../lib/gchat-delivery.js";
import { rememberVercelOidcToken } from "../lib/google-app-auth.js";
import { collectBatch, forgetBatch, partGroup, storePart } from "../lib/publish-batch.js";
import { lookupAssets } from "../lib/figma-assets.js";

const SLACK_POST_CONCURRENCY = 4;

export default withErrorHandling(
  /**
   * @param {import("../lib/types.js").VercelRequest} req
   * @param {import("../lib/types.js").VercelResponse} res
   */
  async function handler(req, res) {
    if (req.method === "GET") {
      return res.status(200).json({ status: "ok", service: "library-pulse-webhook" });
    }
    if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

    // Google Chat posts authenticate as the app with Vercel's OIDC token,
    // which arrives on this request (lib/google-app-auth.js).
    rememberVercelOidcToken(req.headers);

    /** @type {any} */
    const payload = req.body ?? {};

    if (payload.event_type === "PING") {
      logger.info("figma_ping_received");
      return res.status(200).json({ status: "pong" });
    }

    if (payload.event_type !== "LIBRARY_PUBLISH") {
      return res.status(200).json({ status: "ignored", reason: "unsupported_event_type" });
    }

    const fileKey = typeof payload.file_key === "string" ? payload.file_key : null;
    if (!fileKey) {
      return res.status(200).json({ status: "ignored", reason: "no_file_key" });
    }

    if (!payload.webhook_id) {
      logger.warn("webhook_missing_webhook_id");
      return res.status(403).json({ error: "Missing webhook_id" });
    }

    // ── Passcode + tenant binding ──
    const headerPasscode = req.headers?.["x-figma-passcode"];
    const headerPass =
      typeof headerPasscode === "string"
        ? headerPasscode
        : Array.isArray(headerPasscode)
          ? headerPasscode[0]
          : null;
    const supplied = headerPass ?? payload.passcode ?? null;

    const { data: wh } = await supabase
      .from("figma_webhooks")
      .select("passcode, status, figma_user_id, context_id")
      .eq("webhook_id", String(payload.webhook_id))
      .maybeSingle();

    if (!wh) {
      logger.warn("webhook_unknown_id", { webhook_id: payload.webhook_id });
      return res.status(403).json({ error: "Unknown webhook" });
    }
    if (wh.status !== "active") {
      logger.warn("webhook_not_active", { webhook_id: payload.webhook_id });
      return res.status(403).json({ error: "Forbidden" });
    }
    if (!supplied || !timingSafeEqualStrings(String(supplied), wh.passcode)) {
      logger.warn("webhook_passcode_mismatch", { webhook_id: payload.webhook_id });
      return res.status(403).json({ error: "Forbidden" });
    }
    // The webhook is file-scoped; the published file must match the one it was
    // registered for. Guards against a stale/cross-file event being honored.
    if (wh.context_id && wh.context_id !== fileKey) {
      logger.warn("webhook_file_mismatch", { webhook_id: payload.webhook_id });
      return res.status(200).json({ status: "ignored", reason: "file_mismatch" });
    }

    const partKey = deriveEventKey(payload);

    const { configs, error: cfgErr } = await loadActiveConfigs(fileKey);
    if (cfgErr) {
      logger.error("webhook_config_lookup_failed", { err: cfgErr });
      return res.status(500).json({ error: "Database error" });
    }
    if (configs.length === 0) {
      logger.info("webhook_no_active_configs", { file_key: fileKey });
      return res.status(200).json({ status: "no_configs" });
    }

    // ── One message per publish (migration 009) ──
    /** @type {Awaited<ReturnType<typeof storePart>>} */
    let stored;
    try {
      stored = await storePart(payload, partKey);
    } catch (err) {
      // A 5xx makes Figma retry the event (5 min, 30 min, 3 h).
      logger.error("publish_part_store_failed", { err });
      return res.status(500).json({ error: "Database error" });
    }

    if (stored.status === "stored" || (stored.status === "duplicate" && !stored.claimed)) {
      const partId = stored.partId;
      if (partId != null) {
        // Runs after the response; Vercel keeps the function alive for it
        // (up to maxDuration, see vercel.json).
        waitUntil(sendWhenComplete(partId, partGroup(payload)));
      }
      return res
        .status(200)
        .json({ status: stored.status === "stored" ? "accepted" : "duplicate" });
    }
    if (stored.status === "duplicate") {
      return res.status(200).json({ status: "duplicate" });
    }

    // Migration 009 not run: send this event on its own, as before.
    const results = await deliverToConfigs(configs, payload, fileKey, partKey, wh.figma_user_id);
    return res.status(200).json({ status: "processed", results });
  },
);

/**
 * The active configs for a file (org-shared: one config per file).
 *
 * The webhook is file-scoped and its passcode was verified, so the file key is
 * the authority here — not the registrant. Deactivated configs are skipped, so
 * a torn-down setup no-ops. `*` instead of an explicit column list on purpose:
 * optional columns added by later migrations must not break deploys against a
 * not-yet-migrated database — absent columns simply yield absent keys, and the
 * delivery code is null-safe about them.
 *
 * @param {string} fileKey
 * @returns {Promise<{ configs: any[], error: unknown }>}
 */
async function loadActiveConfigs(fileKey) {
  const { data, error } = await supabase
    .from("configurations")
    .select("*, slack_installations(bot_token_enc, slack_team_name)")
    .eq("figma_file_key", fileKey)
    .eq("is_active", true);
  return { configs: data ?? [], error };
}

/**
 * After the response: wait for the rest of the publish, and if this
 * invocation holds its last part, send the merged publish once. Never throws;
 * nothing awaits it but Vercel.
 *
 * @param {number | string} partId
 * @param {import("../lib/publish-batch.js").PartGroup} group
 */
async function sendWhenComplete(partId, group) {
  /** @type {string | null} */
  let eventKey = null;
  try {
    const batch = await collectBatch(partId, group);
    if (!batch) {
      logger.info("publish_part_joined", { file_key: group.figma_file_key });
      return;
    }
    eventKey = batch.eventKey;

    const { configs, error } = await loadActiveConfigs(group.figma_file_key);
    if (error) {
      logger.error("webhook_config_lookup_failed", { err: error, file_key: group.figma_file_key });
      return;
    }
    if (configs.length === 0) {
      logger.info("webhook_no_active_configs", { file_key: group.figma_file_key });
      return;
    }

    // The webhook's owner: their Figma token looks up item details.
    const { data: owner } = await supabase
      .from("figma_webhooks")
      .select("figma_user_id")
      .eq("webhook_id", group.webhook_id)
      .maybeSingle();

    const results = await deliverToConfigs(
      configs,
      batch.payload,
      group.figma_file_key,
      batch.eventKey,
      owner?.figma_user_id ?? null,
    );
    logger.info("publish_batch_sent", {
      file_key: group.figma_file_key,
      parts: batch.parts,
      configs: results.length,
    });
  } catch (err) {
    logger.error("publish_batch_failed", { err, file_key: group.figma_file_key });
  } finally {
    if (eventKey) {
      await forgetBatch(eventKey).catch((err) =>
        logger.warn("publish_batch_forget_failed", { err }),
      );
    }
  }
}

/**
 * Send one publish (a single event, or a merged batch) to every config.
 *
 * @param {any[]} configs
 * @param {Record<string, any>} payload
 * @param {string} fileKey
 * @param {string} eventKey
 * @param {string | null | undefined} ownerFigmaUserId  whose Figma token looks up item details
 * @returns {Promise<Array<{configId: string, sent: number, failed: number, skipped: number}>>}
 */
async function deliverToConfigs(configs, payload, fileKey, eventKey, ownerFigmaUserId) {
  const text = fallbackText(payload);
  // Thumbnails and links for the items, once per publish (lib/figma-assets.js).
  const assets = await lookupAssets(payload, ownerFigmaUserId);

  /** @type {Array<{configId: string, sent: number, failed: number, skipped: number}>} */
  const allResults = [];

  for (const config of configs) {
    // Email destination (migration 006): one email per confirmed recipient,
    // deduped per recipient like channels are. A row without the column
    // (not-yet-migrated database) is a Slack config.
    if (/** @type {any} */ (config).destination === "email") {
      const r = await sendPublishEmails({ config, payload, fileKey, eventKey, assets });
      await updateDeliveryStatus(config, r.errorCodes, r.failed);
      logger.info("webhook_config_dispatched", {
        config_id: config.id,
        destination: "email",
        sent: r.sent,
        failed: r.failed,
        skipped: r.skipped,
        total: r.total,
      });
      allResults.push({
        configId: config.id,
        sent: r.sent,
        failed: r.failed,
        skipped: r.skipped,
      });
      continue;
    }

    // Google Chat destination (migration 007): one post per chosen space, as
    // the app, deduped per space like channels are.
    if (/** @type {any} */ (config).destination === "gchat") {
      const r = await sendPublishChats({ config, payload, fileKey, eventKey, assets });
      await updateDeliveryStatus(config, r.errorCodes, r.failed);
      logger.info("webhook_config_dispatched", {
        config_id: config.id,
        destination: "gchat",
        sent: r.sent,
        failed: r.failed,
        skipped: r.skipped,
        total: r.total,
      });
      allResults.push({
        configId: config.id,
        sent: r.sent,
        failed: r.failed,
        skipped: r.skipped,
      });
      continue;
    }

    const tokenEnc = /** @type {any} */ (config.slack_installations)?.bot_token_enc;
    if (!tokenEnc) {
      logger.warn("webhook_config_missing_token", { config_id: config.id });
      allResults.push({ configId: config.id, sent: 0, failed: 0, skipped: 0 });
      continue;
    }

    /** @type {string} */
    let botToken;
    try {
      botToken = decrypt(tokenEnc);
    } catch {
      logger.error("webhook_token_decrypt_failed", { config_id: config.id });
      allResults.push({ configId: config.id, sent: 0, failed: 0, skipped: 0 });
      continue;
    }

    // Blocks are built per config: each file's config carries its own
    // optional team note (custom_message + validated custom_mentions).
    const custom = {
      text: /** @type {any} */ (config).custom_message ?? null,
      mentions: /** @type {any} */ (config).custom_mentions ?? [],
    };
    const blocks = buildSlackBlocks(payload, fileKey, custom, assets);
    // Slack rejects a whole message whose image it can't fetch ("The API will
    // reject any block payloads with inaccessible image URLs", a Slack
    // maintainer in slackapi/bolt-js#1278), so keep a version without them.
    const plainBlocks = hasThumbnails(assets)
      ? buildSlackBlocks(payload, fileKey, custom, linksOnly(assets))
      : null;

    const channels = /** @type {Array<{id?: string}|string>} */ (config.channels) ?? [];
    const channelIds = channels
      .map((c) => (typeof c === "string" ? c : c?.id))
      .filter((x) => typeof x === "string");

    let sent = 0;
    let failed = 0;
    let skipped = 0;

    // Skip channels already delivered for this exact event (retry-safe).
    /** @type {string[]} */
    const pending = [];
    for (const channelId of channelIds) {
      if (await hasSentDelivery(eventKey, config.id, channelId)) skipped++;
      else pending.push(channelId);
    }

    /** @type {string[]} */
    const errorCodes = [];
    for (const chunk of chunked(pending, SLACK_POST_CONCURRENCY)) {
      const results = await Promise.allSettled(
        chunk.map((channelId) =>
          postToSlack(botToken, channelId, text, blocks, plainBlocks, config.id, fileKey, eventKey),
        ),
      );
      for (const r of results) {
        if (r.status === "fulfilled") sent++;
        else {
          failed++;
          const m = r.reason instanceof Error ? r.reason.message : String(r.reason);
          errorCodes.push(m.startsWith("slack_api_error:") ? m.slice(16) : "unknown");
        }
      }
    }

    // Surface Slack revocation / send failures via delivery_status so the plugin
    // shows a "reconnect" banner; reset to 'ok' once delivery recovers.
    await updateDeliveryStatus(config, errorCodes, failed);

    logger.info("webhook_config_dispatched", {
      config_id: config.id,
      sent,
      failed,
      skipped,
      total: channelIds.length,
    });
    allResults.push({ configId: config.id, sent, failed, skipped });
  }

  return allResults;
}

/**
 * Update a config's delivery_status after a fan-out. Slack auth errors →
 * 'slack_revoked'; other failures → 'send_failing'; all-good → 'ok'. Writes only
 * on change, and never clears a 'figma_revoked' or 'google_revoked' flag on a
 * healthy send (those are set by token failures, a different axis).
 *
 * @param {{ id: string, delivery_status?: string }} config
 * @param {string[]} errorCodes
 * @param {number} failed
 */
async function updateDeliveryStatus(config, errorCodes, failed) {
  const { status, lastError } = deliveryStatusFor(errorCodes, failed);
  const current = config.delivery_status ?? "ok";
  if (current === status) return;
  if (status === "ok" && (current === "figma_revoked" || current === "google_revoked")) return;

  const { error } = await supabase
    .from("configurations")
    .update({ delivery_status: status, last_delivery_error: lastError })
    .eq("id", config.id);
  if (error) logger.warn("delivery_status_update_failed", { config_id: config.id, err: error });
}

/**
 * Post one Slack message and persist the result to `notification_log`
 * (including `event_key`, which is what makes per-channel dedupe work).
 * If Slack refuses the blocks (`invalid_blocks`, which an unfetchable image
 * causes) and a version without images exists, post that instead: the
 * update still arrives, with every item and link.
 *
 * @param {string} botToken
 * @param {string} channelId
 * @param {string} text
 * @param {any[]} blocks
 * @param {any[] | null} plainBlocks  the same message without images, if it had any
 * @param {string} configId
 * @param {string} fileKey
 * @param {string} eventKey
 */
async function postToSlack(
  botToken,
  channelId,
  text,
  blocks,
  plainBlocks,
  configId,
  fileKey,
  eventKey,
) {
  /** @param {any[]} b */
  const post = async (b) => {
    const slackRes = await fetchWithTimeout("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: `Bearer ${botToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: channelId, text, blocks: b }),
      timeoutMs: 8_000,
    });
    /** @type {any} */
    const json = await slackRes.json();
    return json;
  };

  let data = await post(blocks);
  if (!data.ok && data.error === "invalid_blocks" && plainBlocks) {
    logger.warn("slack_blocks_refused_retrying_without_images", { config_id: configId });
    data = await post(plainBlocks);
  }

  await supabase.from("notification_log").insert({
    configuration_id: configId,
    figma_file_key: fileKey,
    event_type: "LIBRARY_PUBLISH",
    event_key: eventKey,
    slack_channel_id: channelId,
    status: data.ok ? "sent" : "failed",
    error_message: data.ok ? null : String(data.error ?? "unknown_error").slice(0, 200),
  });

  if (!data.ok) {
    throw new Error(`slack_api_error:${data.error}`);
  }
  return { ok: true, ts: data.ts };
}

/**
 * @param {import("../lib/asset-details.js").AssetIndex} assets
 */
function hasThumbnails(assets) {
  for (const d of assets.values()) if (d.thumbnail) return true;
  return false;
}

/**
 * The same details without thumbnails, for the image-free fallback.
 *
 * @param {import("../lib/asset-details.js").AssetIndex} assets
 * @returns {import("../lib/asset-details.js").AssetIndex}
 */
function linksOnly(assets) {
  /** @type {import("../lib/asset-details.js").AssetIndex} */
  const out = new Map();
  for (const [id, d] of assets) if (d.link) out.set(id, { link: d.link });
  return out;
}

/**
 * @template T
 * @param {T[]} arr
 * @param {number} size
 * @returns {Generator<T[]>}
 */
function* chunked(arr, size) {
  for (let i = 0; i < arr.length; i += size) yield arr.slice(i, i + size);
}

/**
 * Constant-time string compare with no length side channel: both inputs are
 * SHA-256'd to a fixed 32 bytes before comparison, so neither the equality nor
 * the *length* of the secret leaks via timing.
 *
 * @param {string} a
 * @param {string} b
 */
function timingSafeEqualStrings(a, b) {
  const ha = createHash("sha256").update(String(a)).digest();
  const hb = createHash("sha256").update(String(b)).digest();
  return timingSafeEqual(ha, hb);
}

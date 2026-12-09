// @ts-check
/**
 * /api/email?action=events — Amazon SES's bounce and complaint events, as
 * Amazon SNS posts them to an HTTPS subscription.
 *
 * The chain: every email names the SES configuration set in
 * SES_CONFIGURATION_SET and carries a `config_id` tag (lib/email-send.js);
 * the set publishes Bounce and Complaint events to the SNS topic in
 * SES_EVENTS_TOPIC_ARN; the topic posts each one here.
 *
 * Rules, from AWS's documentation:
 *   - "you must verify the signature before processing any Amazon SNS
 *     messages", and "Reject any message with an unexpected TopicArn"
 *     (docs.aws.amazon.com/sns/latest/dg/sns-verify-signature-of-message.html).
 *     The signature is checked with AWS's own validator (sns-validator), which
 *     fetches the signing certificate only over HTTPS from sns.<region>.amazonaws.com.
 *   - A SubscriptionConfirmation is confirmed by fetching its SubscribeURL,
 *     after the same checks.
 *   - Bounces: "When you receive bounces marked Permanent, you should remove
 *     the corresponding email addresses from your mailing list"; Transient
 *     ones may succeed later (docs.aws.amazon.com/ses/latest/dg/
 *     event-publishing-retrieving-sns-contents.html). A Permanent bounce marks
 *     the address "bounced"; anything else is only logged.
 *   - Complaints mark the address "unsubscribed", except a `not-spam`
 *     report. We send each email to one address, so the complaint's
 *     recipients are that address (ISPs may redact it to the domain's
 *     recipients of that one email).
 *
 * Which list: the event's `config_id` tag names it; an event without one
 * (an email sent before tags) applies to every list that has the address.
 * Updates are idempotent, so SNS's retries are harmless. Answers 500 on a
 * database error so SNS tries again.
 */

import MessageValidator from "sns-validator";
import supabase from "./supabase.js";
import { logger } from "./logger.js";
import { fetchWithTimeout } from "./http.js";
import {
  markRecipientBounced,
  maskEmail,
  normalizeRecipientList,
  setRecipientStatus,
} from "./email-recipients.js";

/** sns-validator's own check for SNS URLs: https://sns.<region>.amazonaws.com(.cn) */
const SNS_HOST = /^sns\.[a-zA-Z0-9-]{3,}\.amazonaws\.com(\.cn)?$/;

const validator = new MessageValidator();

/**
 * Seams for tests: the signature check, and the GET that confirms a
 * subscription.
 */
export const eventDeps = {
  /** @param {Record<string, unknown>} message */
  verify: (message) =>
    /** @type {Promise<void>} */ (
      new Promise((resolve, reject) => {
        validator.validate(message, (/** @type {Error | null} */ err) =>
          err ? reject(err) : resolve(),
        );
      })
    ),
  /** @param {string} url */
  confirm: async (url) => {
    const res = await fetchWithTimeout(url, { timeoutMs: 8_000 });
    return res.ok;
  },
};

/**
 * @param {import("./types.js").VercelRequest} req
 * @param {import("./types.js").VercelResponse} res
 */
export async function receiveEmailEvent(req, res) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method not allowed" });

  const topicArn = process.env.SES_EVENTS_TOPIC_ARN;
  if (!topicArn) {
    logger.warn("ses_events_not_configured");
    return res.status(503).json({ error: "not_configured" });
  }

  const message = parseBody(req.body);
  if (!message) return res.status(400).json({ error: "bad_message" });

  try {
    await eventDeps.verify(message);
  } catch (err) {
    logger.warn("ses_event_signature_invalid", {
      reason: err instanceof Error ? err.message.slice(0, 120) : "invalid",
    });
    return res.status(403).json({ error: "bad_signature" });
  }
  if (message.TopicArn !== topicArn) {
    logger.warn("ses_event_wrong_topic");
    return res.status(403).json({ error: "wrong_topic" });
  }

  if (message.Type === "SubscriptionConfirmation") {
    const url = typeof message.SubscribeURL === "string" ? message.SubscribeURL : "";
    if (!isSnsUrl(url)) return res.status(400).json({ error: "bad_subscribe_url" });
    const ok = await eventDeps.confirm(url).catch(() => false);
    logger.info("ses_events_subscription_confirmed", { ok });
    return ok
      ? res.status(200).json({ status: "subscribed" })
      : res.status(502).json({ error: "confirm_failed" });
  }
  if (message.Type !== "Notification") {
    logger.info("ses_events_message_ignored", { type: String(message.Type).slice(0, 40) });
    return res.status(200).json({ status: "ignored" });
  }

  /** @type {any} */
  let event;
  try {
    event = JSON.parse(String(message.Message));
  } catch {
    return res.status(200).json({ status: "ignored", reason: "not_json" });
  }

  const action = actionFor(event);
  if (!action) {
    logger.info("ses_event_no_action", {
      type: String(event?.eventType ?? event?.notificationType ?? "").slice(0, 40),
      bounce_type: event?.bounce?.bounceType,
    });
    return res.status(200).json({ status: "ignored" });
  }

  const configId = firstTag(event?.mail?.tags, "config_id");
  try {
    const changed = await applyToLists(action, configId);
    logger.info("ses_event_applied", {
      kind: action.kind,
      recipients: action.emails.map(maskEmail),
      lists: changed,
    });
    return res.status(200).json({ status: "applied", lists: changed });
  } catch (err) {
    logger.error("ses_event_apply_failed", { err });
    return res.status(500).json({ error: "database_error" });
  }
}

/**
 * SNS posts JSON with Content-Type text/plain, so the body may arrive as a
 * string; anything that isn't a JSON object is refused.
 *
 * @param {unknown} body
 * @returns {Record<string, any> | null}
 */
function parseBody(body) {
  /** @type {unknown} */
  let value = body;
  if (typeof body === "string") {
    try {
      value = JSON.parse(body);
    } catch {
      return null;
    }
  }
  return value && typeof value === "object" && !Array.isArray(value)
    ? /** @type {Record<string, any>} */ (value)
    : null;
}

/** @param {string} url */
function isSnsUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && SNS_HOST.test(u.host);
  } catch {
    return false;
  }
}

/**
 * What an SES event means for our lists, if anything.
 *
 * @param {any} event
 * @returns {{ kind: "bounced" | "complained", emails: string[], bounceType: string | null } | null}
 */
export function actionFor(event) {
  const type = event?.eventType ?? event?.notificationType;
  if (type === "Bounce" && event?.bounce?.bounceType === "Permanent") {
    return {
      kind: "bounced",
      emails: addresses(event.bounce.bouncedRecipients),
      bounceType:
        typeof event.bounce.bounceSubType === "string" ? event.bounce.bounceSubType : null,
    };
  }
  if (type === "Complaint" && event?.complaint?.complaintFeedbackType !== "not-spam") {
    return {
      kind: "complained",
      emails: addresses(event?.complaint?.complainedRecipients),
      bounceType: null,
    };
  }
  return null;
}

/**
 * @param {unknown} list  [{ emailAddress }]
 * @returns {string[]}
 */
function addresses(list) {
  if (!Array.isArray(list)) return [];
  return [
    ...new Set(
      list
        .map((r) =>
          r && typeof r.emailAddress === "string" ? r.emailAddress.trim().toLowerCase() : "",
        )
        .filter((e) => e.length > 0 && e.length <= 254),
    ),
  ];
}

/**
 * @param {unknown} tags  { name: [values] }, as SES sends them
 * @param {string} name
 */
function firstTag(tags, name) {
  if (!tags || typeof tags !== "object") return null;
  const values = /** @type {Record<string, unknown>} */ (tags)[name];
  const v = Array.isArray(values) ? values[0] : null;
  return typeof v === "string" && /^[0-9a-f-]{36}$/i.test(v) ? v : null;
}

/**
 * Mark the event's addresses in the email lists they belong to. Returns how
 * many lists changed.
 *
 * @param {{ kind: "bounced" | "complained", emails: string[], bounceType: string | null }} action
 * @param {string | null} configId
 * @returns {Promise<number>}
 */
async function applyToLists(action, configId) {
  let changed = 0;
  for (const email of action.emails) {
    const query = supabase
      .from("configurations")
      .select("id, email_recipients")
      .eq("destination", "email");
    const { data: rows, error } = configId
      ? await query.eq("id", configId)
      : // A JSON string: postgrest-js turns a JS array into a Postgres array
        // literal ("cs.{…}"), which isn't what a jsonb column needs.
        await query.contains("email_recipients", JSON.stringify([{ email }]));
    if (error) throw new Error(`config lookup failed: ${error.message}`);

    for (const row of rows ?? []) {
      const list = normalizeRecipientList(row.email_recipients);
      const entry = list.find((r) => r.email === email);
      if (!entry) continue;
      /** @type {ReturnType<typeof normalizeRecipientList> | null} */
      let next = null;
      if (
        action.kind === "bounced" &&
        entry.status !== "bounced" &&
        entry.status !== "unsubscribed"
      ) {
        next = markRecipientBounced(list, email, action.bounceType);
      } else if (action.kind === "complained" && entry.status !== "unsubscribed") {
        next = setRecipientStatus(list, email, "unsubscribed");
      }
      if (!next) continue;
      const { error: upErr } = await supabase
        .from("configurations")
        .update({ email_recipients: next })
        .eq("id", row.id);
      if (upErr) throw new Error(`config update failed: ${upErr.message}`);
      changed++;
    }
  }
  return changed;
}

// @ts-check
/**
 * Pure helpers for the email destination's recipient list — the
 * `configurations.email_recipients` JSONB column (migration 006):
 *
 *   [{ email, status: "pending" | "confirmed" | "unsubscribed" | "bounced",
 *      added_at, confirmed_at,
 *      confirmation_sent_at?, confirmation_error?, timezone?,
 *      bounced_at?, bounce_type? }]
 *
 * Double opt-in: an address is added as "pending", becomes "confirmed" only
 * when its owner clicks the confirmation link, and only confirmed addresses
 * are ever sent a notification. "unsubscribed" is set by the unsubscribe
 * link and is sticky — an editor re-saving the same list can't undo it; the
 * address has to be removed and added again, which sends a fresh
 * confirmation the owner can ignore. Everything here is I/O-free so it's
 * unit-testable; the handlers do the reads and writes.
 *
 * The last confirmation attempt is kept on the entry (`confirmation_sent_at`
 * when one went out, `confirmation_error` with the send error's code when it
 * didn't), so the dashboard can say "the email never went out" instead of
 * "pending", and offer to send it again. Both are absent on entries from
 * before this was recorded.
 *
 * `timezone` is the IANA zone the recipient's own browser reported when they
 * confirmed (lib/email-links.js); their emails show the publish time in it.
 * Entries without one (confirmed before this was recorded, or a browser that
 * reported none) use the zone saved with the list. It is never sent to the
 * plugin (api/config.js strips it).
 *
 * "bounced" is set by Amazon SES's bounce events (lib/email-events.js) when a
 * mail to the address bounced permanently: the address doesn't exist or SES
 * suppresses it. Nothing more is sent to it. `bounced_at` and `bounce_type`
 * (SES's bounceSubType, e.g. "NoEmail") say when and why. Like
 * "unsubscribed" it survives re-saves; removing the address and adding it
 * again starts over with a new confirmation. If its owner confirms after all
 * (the link reached them), it becomes "confirmed" and the bounce is cleared.
 */

/** @typedef {"pending" | "confirmed" | "unsubscribed" | "bounced"} RecipientStatus */
/**
 * @typedef {Object} Recipient
 * @property {string} email
 * @property {RecipientStatus} status
 * @property {string} added_at
 * @property {string | null} confirmed_at
 * @property {string | null} [confirmation_sent_at]  when the last confirmation email went out
 * @property {string | null} [confirmation_error]    the send error of the last attempt, if it failed
 * @property {string} [timezone]                     the recipient's own zone, reported when they confirmed
 * @property {string} [bounced_at]                   when SES reported a permanent bounce
 * @property {string} [bounce_type]                  SES's bounceSubType for it
 */

const STATUSES = new Set(["pending", "confirmed", "unsubscribed", "bounced"]);

/** The shape validators.js assertTimezone() accepts; the full check runs when it is stored. */
const TIMEZONE_SHAPE = /^[A-Za-z0-9_+\-/]{1,64}$/;

/**
 * Defensive read of the stored list: drops anything that isn't a well-formed
 * entry, so a hand-edited row can't crash delivery.
 *
 * @param {unknown} raw
 * @returns {Recipient[]}
 */
export function normalizeRecipientList(raw) {
  if (!Array.isArray(raw)) return [];
  /** @type {Recipient[]} */
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const e = /** @type {Record<string, unknown>} */ (entry);
    if (typeof e.email !== "string" || !e.email) continue;
    const status = typeof e.status === "string" && STATUSES.has(e.status) ? e.status : "pending";
    out.push({
      email: e.email,
      status: /** @type {RecipientStatus} */ (status),
      added_at: typeof e.added_at === "string" ? e.added_at : "",
      confirmed_at: typeof e.confirmed_at === "string" ? e.confirmed_at : null,
      ...(typeof e.confirmation_sent_at === "string"
        ? { confirmation_sent_at: e.confirmation_sent_at }
        : {}),
      ...(typeof e.confirmation_error === "string" && e.confirmation_error
        ? { confirmation_error: e.confirmation_error.slice(0, 80) }
        : {}),
      ...(typeof e.timezone === "string" && TIMEZONE_SHAPE.test(e.timezone)
        ? { timezone: e.timezone }
        : {}),
      ...(status === "bounced" && typeof e.bounced_at === "string"
        ? { bounced_at: e.bounced_at }
        : {}),
      ...(status === "bounced" && typeof e.bounce_type === "string" && e.bounce_type
        ? { bounce_type: e.bounce_type.slice(0, 60) }
        : {}),
    });
  }
  return out;
}

/**
 * Return a copy of the list with the outcome of one address's confirmation
 * attempt recorded: a send stamps `confirmation_sent_at` and clears any
 * earlier error; a failure keeps the last send time and records the error's
 * code. An address no longer on the list leaves the list unchanged.
 *
 * @param {Recipient[]} list
 * @param {string} email
 * @param {string | null} error  the send error's code, or null for a send
 * @param {string} [now]
 * @returns {Recipient[]}
 */
export function recordConfirmationAttempt(list, email, error, now = new Date().toISOString()) {
  return list.map((r) => {
    if (r.email !== email) return r;
    if (error) return { ...r, confirmation_error: error.slice(0, 80) };
    const { confirmation_error: _cleared, ...rest } = r;
    return { ...rest, confirmation_sent_at: now };
  });
}

/**
 * Reconcile the stored list with the addresses an editor just saved.
 * Retained addresses keep their entry (and status) untouched; new ones start
 * as pending and are returned in `added` so the caller can send their
 * confirmation; addresses no longer in the request are dropped.
 *
 * @param {Recipient[]} existing
 * @param {string[]} requested  normalized, de-duplicated addresses
 * @param {string} [now]  ISO timestamp for `added_at`
 * @returns {{ recipients: Recipient[], added: string[] }}
 */
export function mergeRecipients(existing, requested, now = new Date().toISOString()) {
  const byEmail = new Map(existing.map((r) => [r.email, r]));
  /** @type {Recipient[]} */
  const recipients = [];
  /** @type {string[]} */
  const added = [];
  for (const email of requested) {
    const kept = byEmail.get(email);
    if (kept) {
      recipients.push(kept);
    } else {
      recipients.push({ email, status: "pending", added_at: now, confirmed_at: null });
      added.push(email);
    }
  }
  return { recipients, added };
}

/**
 * An address safe to put in a log line: first character of the local part,
 * then the domain ("a***@example.com"). Full addresses stay out of logs.
 *
 * @param {string} email
 * @returns {string}
 */
export function maskEmail(email) {
  const at = email.lastIndexOf("@");
  if (at < 1) return "***";
  return `${email[0]}***${email.slice(at)}`;
}

/**
 * Addresses that may actually be emailed.
 *
 * @param {Recipient[]} list
 * @returns {string[]}
 */
export function confirmedRecipients(list) {
  return list.filter((r) => r.status === "confirmed").map((r) => r.email);
}

/**
 * Return a copy of the list with one address moved to `status`, or `null`
 * when the address isn't in the list (it was removed after the email went
 * out). `confirmed_at` is stamped on confirmation and cleared otherwise.
 *
 * @param {Recipient[]} list
 * @param {string} email
 * @param {RecipientStatus} status
 * @param {string} [now]
 * @returns {Recipient[] | null}
 */
export function setRecipientStatus(list, email, status, now = new Date().toISOString()) {
  if (!list.some((r) => r.email === email)) return null;
  return list.map((r) => {
    if (r.email !== email) return r;
    const { bounced_at: _at, bounce_type: _type, ...rest } = r;
    return {
      ...rest,
      status,
      confirmed_at: status === "confirmed" ? (r.confirmed_at ?? now) : null,
    };
  });
}

/**
 * Mark an address as permanently bounced. Keeps when it confirmed; nothing
 * is sent to a bounced address (only "confirmed" ones get updates). Returns
 * null when the address isn't on the list.
 *
 * @param {Recipient[]} list
 * @param {string} email
 * @param {string | null} bounceType  SES's bounceSubType
 * @param {string} [now]
 * @returns {Recipient[] | null}
 */
export function markRecipientBounced(list, email, bounceType, now = new Date().toISOString()) {
  if (!list.some((r) => r.email === email)) return null;
  return list.map((r) =>
    r.email === email
      ? {
          ...r,
          status: /** @type {RecipientStatus} */ ("bounced"),
          bounced_at: now,
          ...(bounceType ? { bounce_type: bounceType.slice(0, 60) } : {}),
        }
      : r,
  );
}

/**
 * Record the time zone a recipient's browser reported, on their entry.
 * Returns null when the address isn't on the list. The zone must already be
 * validated (validators.js assertTimezone).
 *
 * @param {Recipient[]} list
 * @param {string} email
 * @param {string} timezone
 * @returns {Recipient[] | null}
 */
export function setRecipientTimezone(list, email, timezone) {
  if (!list.some((r) => r.email === email)) return null;
  return list.map((r) => (r.email === email ? { ...r, timezone } : r));
}

/**
 * Remove what only the backend needs from a stored list before it goes to the
 * plugin: each recipient's own time zone, which editors of the file have no
 * use for. Anything that isn't an array is returned unchanged.
 *
 * @param {unknown} raw
 * @returns {unknown}
 */
export function recipientsForClient(raw) {
  if (!Array.isArray(raw)) return raw;
  return raw.map((entry) => {
    if (!entry || typeof entry !== "object" || !("timezone" in entry)) return entry;
    const { timezone: _private, ...rest } = /** @type {Record<string, unknown>} */ (entry);
    return rest;
  });
}

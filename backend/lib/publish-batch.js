// @ts-check
/**
 * One message per library publish.
 *
 * Figma can deliver one publish as several LIBRARY_PUBLISH events: "There will
 * be a separate LIBRARY_PUBLISH event for each type of published library asset
 * (components, styles, and/or variables). Additionally, publications with a
 * large number of assets (typically hundreds) will also be split into multiple
 * separate events." (developers.figma.com/docs/rest-api/webhooks-events/).
 * Each event used to post its own message: production's notification_log shows
 * pairs for one publish 0.03–0.22 s apart, and parts up to ~13 s apart.
 *
 * How the parts become one message:
 *   1. The webhook stores each part in `publish_parts` (migration 009) and
 *      answers Figma at once.
 *   2. After the response, the invocation waits out a quiet window
 *      (`QUIET_WINDOW_MS`), then reads the unclaimed parts of its group: same
 *      file, webhook and publisher.
 *   3. The group's parts split into runs wherever two arrivals are more than
 *      a quiet window apart; one run is one publish. Only the invocation
 *      holding a run's newest part goes on: it claims the run in one
 *      UPDATE … WHERE batch_key IS NULL (so two invocations can never send the
 *      same part), merges it, and sends one message.
 *   4. The parts' payloads are set to NULL once sent: the privacy policy says
 *      the details of a publish are passed on, not kept.
 *
 * Until migration 009 runs, `storePart` reports "unavailable" and the webhook
 * sends one message per event, as before.
 */

import { createHash } from "node:crypto";
import supabase from "./supabase.js";

/**
 * How long a group must stay quiet before it is sent. Parts of one publish
 * were seen up to ~13 s apart in production, so 20 s covers them with margin;
 * it is also how much later than before each message arrives.
 */
export const QUIET_WINDOW_MS = 20_000;

/** Payloads a crashed invocation left behind are erased after this long. */
const PAYLOAD_TTL_MS = 10 * 60_000;

/** Rows (a hash and timestamps, no publish details) are deleted after this long. */
const ROW_TTL_MS = 24 * 60 * 60_000;

/** The nine item lists a LIBRARY_PUBLISH part can carry. */
export const ITEM_FIELDS = /** @type {const} */ ([
  "created_components",
  "modified_components",
  "deleted_components",
  "created_styles",
  "modified_styles",
  "deleted_styles",
  "created_variables",
  "modified_variables",
  "deleted_variables",
]);

/**
 * Timing seams. Tests replace `sleep` and `now`; production uses these.
 */
export const batchRuntime = {
  quietMs: QUIET_WINDOW_MS,
  /** @param {number} ms */
  sleep: (ms) =>
    /** @type {Promise<void>} */ (
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      })
    ),
  now: () => Date.now(),
};

/**
 * @typedef {{ figma_file_key: string, webhook_id: string, publisher_id: string }} PartGroup
 * @typedef {{ id: number | string, part_key: string, payload: Record<string, any> | null, received_at: string }} PartRow
 */

/**
 * The group a part belongs to: one webhook (so one file) and one publisher.
 *
 * @param {Record<string, any>} payload
 * @returns {PartGroup}
 */
export function partGroup(payload) {
  return {
    figma_file_key: String(payload.file_key ?? ""),
    webhook_id: String(payload.webhook_id ?? ""),
    publisher_id: String(payload.triggered_by?.id ?? ""),
  };
}

/**
 * Merge the parts of one publish, given in arrival order, into one payload.
 * Item lists are concatenated and de-duplicated by key (by name when an item
 * has no key). The earliest timestamp wins, so the message shows when the
 * publish started; the first non-empty description wins.
 *
 * @param {Array<Record<string, any>>} parts
 * @returns {Record<string, any>}
 */
export function mergeParts(parts) {
  const list = parts.filter((p) => p && typeof p === "object");
  if (list.length === 0) return {};
  /** @type {Record<string, any>} */
  const merged = { ...list[list.length - 1] };
  delete merged.passcode;

  const description = list
    .map((p) => (typeof p.description === "string" ? p.description : ""))
    .find((d) => d.trim().length > 0);
  merged.description = description ?? list[0]?.description ?? "";

  const stamps = list
    .map((p) => p.timestamp)
    .filter((t) => typeof t === "string" && Number.isFinite(new Date(t).getTime()))
    .sort((a, b) => new Date(a).getTime() - new Date(b).getTime());
  if (stamps.length > 0) merged.timestamp = stamps[0];

  for (const field of ITEM_FIELDS) {
    /** @type {Set<string>} */
    const seen = new Set();
    /** @type {any[]} */
    const items = [];
    for (const p of list) {
      if (!Array.isArray(p[field])) continue;
      for (const item of p[field]) {
        const id =
          typeof item === "string" ? `n:${item}` : `k:${item?.key ?? ""}|n:${item?.name ?? ""}`;
        if (seen.has(id)) continue;
        seen.add(id);
        items.push(item);
      }
    }
    if (items.length > 0) merged[field] = items;
    else delete merged[field];
  }
  return merged;
}

/**
 * The delivery key for a batch: stable for the same set of parts, so the
 * per-target dedupe in notification_log works exactly as it does per event.
 *
 * @param {string[]} partKeys
 */
export function batchKeyFor(partKeys) {
  const digest = createHash("sha256")
    .update([...partKeys].sort().join("\n"))
    .digest("hex");
  return `figma:batch:${digest}`;
}

/**
 * Is this PostgREST/Postgres error "the table does not exist" (migration 009
 * not run yet)? PostgREST answers PGRST205 from its schema cache; Postgres
 * itself says 42P01.
 *
 * @param {{ code?: string, message?: string } | null | undefined} error
 */
export function isMissingTable(error) {
  if (!error) return false;
  if (error.code === "PGRST205" || error.code === "42P01") return true;
  return /could not find the table|does not exist/i.test(String(error.message ?? ""));
}

/**
 * Store one part. "stored" and an unclaimed "duplicate" (a Figma retry of a
 * part still waiting) both mean the caller should schedule `collectBatch`;
 * "unavailable" means migration 009 has not run.
 *
 * @param {Record<string, any>} payload
 * @param {string} partKey
 * @returns {Promise<
 *   | { status: "stored", partId: number | string }
 *   | { status: "duplicate", partId: number | string | null, claimed: boolean }
 *   | { status: "unavailable" }
 * >}
 */
export async function storePart(payload, partKey) {
  const stored = { ...payload };
  delete stored.passcode;

  const { data, error } = await supabase
    .from("publish_parts")
    .insert({
      part_key: partKey,
      ...partGroup(payload),
      payload: stored,
      received_at: new Date(batchRuntime.now()).toISOString(),
    })
    .select("id")
    .single();

  if (!error && data) return { status: "stored", partId: /** @type {any} */ (data).id };
  if (isMissingTable(error)) return { status: "unavailable" };
  if (/** @type {any} */ (error)?.code === "23505") {
    const { data: row } = await supabase
      .from("publish_parts")
      .select("id, batch_key")
      .eq("part_key", partKey)
      .maybeSingle();
    return {
      status: "duplicate",
      partId: /** @type {any} */ (row)?.id ?? null,
      claimed: !!(/** @type {any} */ (row)?.batch_key),
    };
  }
  throw new Error(`publish_parts insert failed: ${error?.message ?? "no row returned"}`);
}

/**
 * @param {PartRow} a
 * @param {PartRow} b
 */
function byArrival(a, b) {
  const d = new Date(a.received_at).getTime() - new Date(b.received_at).getTime();
  if (d !== 0) return d;
  // Same instant: the later insert (higher id) is the newer part.
  return String(a.id).localeCompare(String(b.id), "en", { numeric: true });
}

/**
 * Split parts (sorted by arrival) into runs: a new run starts wherever the gap
 * to the previous part is longer than the quiet window. One run is one publish.
 *
 * @param {PartRow[]} parts
 * @param {number} quietMs
 * @returns {PartRow[][]}
 */
export function splitRuns(parts, quietMs) {
  /** @type {PartRow[][]} */
  const runs = [];
  for (const part of parts) {
    const run = runs[runs.length - 1];
    const prev = run?.[run.length - 1];
    const gap = prev
      ? new Date(part.received_at).getTime() - new Date(prev.received_at).getTime()
      : Infinity;
    if (run && gap <= quietMs) run.push(part);
    else runs.push([part]);
  }
  return runs;
}

/**
 * Wait out the quiet window; then, if `partId` is the newest unclaimed part of
 * its run, claim the run and return the merged publish. Returns null when a
 * newer part of the run will send it (its invocation is waiting too), or when
 * nothing is left to claim.
 *
 * @param {number | string} partId
 * @param {PartGroup} group
 * @returns {Promise<{ payload: Record<string, any>, eventKey: string, parts: number } | null>}
 */
export async function collectBatch(partId, group) {
  await batchRuntime.sleep(batchRuntime.quietMs);

  const { data: rows, error } = await supabase
    .from("publish_parts")
    .select("id, part_key, payload, received_at")
    .eq("figma_file_key", group.figma_file_key)
    .eq("webhook_id", group.webhook_id)
    .eq("publisher_id", group.publisher_id)
    .is("batch_key", null);
  if (error) throw new Error(`publish_parts read failed: ${error.message}`);

  const parts = /** @type {PartRow[]} */ (rows ?? []).slice().sort(byArrival);
  const chain = splitRuns(parts, batchRuntime.quietMs).find((run) =>
    run.some((p) => String(p.id) === String(partId)),
  );
  // Gone (another invocation claimed it), or not the run's newest part.
  if (!chain || String(chain[chain.length - 1]?.id) !== String(partId)) return null;

  const eventKey = batchKeyFor(chain.map((p) => p.part_key));
  const { data: claimed, error: claimErr } = await supabase
    .from("publish_parts")
    .update({ batch_key: eventKey, claimed_at: new Date(batchRuntime.now()).toISOString() })
    .in(
      "id",
      chain.map((p) => p.id),
    )
    .is("batch_key", null)
    .select("id, part_key, payload, received_at");
  if (claimErr) throw new Error(`publish_parts claim failed: ${claimErr.message}`);

  const won = /** @type {PartRow[]} */ (claimed ?? []).slice().sort(byArrival);
  const payloads = won.map((p) => p.payload).filter((p) => p && typeof p === "object");
  if (payloads.length === 0) return null;

  // A part another invocation claimed first is simply not resent. The key is
  // the one stored on the claimed rows, so `forgetBatch(eventKey)` finds them.
  return {
    payload: mergeParts(/** @type {Array<Record<string, any>>} */ (payloads)),
    eventKey,
    parts: won.length,
  };
}

/**
 * Erase the publish details of a sent batch, and housekeep: payloads older
 * than ten minutes (a crashed invocation's), and rows older than a day.
 * Best-effort; a failure here never affects delivery.
 *
 * @param {string} eventKey
 */
export async function forgetBatch(eventKey) {
  const now = batchRuntime.now();
  await supabase.from("publish_parts").update({ payload: null }).eq("batch_key", eventKey);
  await supabase
    .from("publish_parts")
    .update({ payload: null })
    .lt("received_at", new Date(now - PAYLOAD_TTL_MS).toISOString())
    .not("payload", "is", null);
  await supabase
    .from("publish_parts")
    .delete()
    .lt("received_at", new Date(now - ROW_TTL_MS).toISOString());
}

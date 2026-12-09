// @ts-check
/**
 * Write a config's `delivery_status` after a fan-out: a publish (api/webhook.js)
 * or the dashboard's "Send test update" (lib/test-update.js). The decision
 * itself is the pure `deliveryStatusFor`.
 */

import supabase from "./supabase.js";
import { logger } from "./logger.js";
import { deliveryStatusFor } from "./delivery-status.js";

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
export async function updateDeliveryStatus(config, errorCodes, failed) {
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

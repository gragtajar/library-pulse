// @ts-check
/**
 * GET /api/keepalive — the daily database check (`crons` in vercel.json).
 *
 * Supabase pauses Free Plan projects with too little database activity over 7
 * days, and a paused database stops sign-in, saving and every update.
 * "Typically a few user requests to the database each day over the previous
 * week is enough to keep the project from being paused"
 * (supabase.com/docs/guides/platform/free-project-pausing), so this makes a
 * few: one small read per table below. It only reads, and only row ids.
 *
 * Vercel calls a cron path over its public URL, so anyone can open this one
 * too. That is harmless: it changes nothing and the response carries no data.
 *
 * A failed run answers 502 so it shows as an error in the job's logs; Vercel
 * doesn't retry it, and the next day's run is the retry.
 */

import supabase from "../lib/supabase.js";
import { UpstreamError } from "../lib/errors.js";
import { withErrorHandling } from "../lib/http.js";
import { logger } from "../lib/logger.js";

const TABLES = [
  "configurations",
  "figma_webhooks",
  "figma_tokens",
  "slack_installations",
  "notification_log",
];

export default withErrorHandling(
  /**
   * @param {import("../lib/types.js").VercelRequest} req
   * @param {import("../lib/types.js").VercelResponse} res
   */
  async function handler(req, res) {
    if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
    // A cached response would answer without reaching the database.
    res.setHeader("Cache-Control", "no-store");

    let failed = 0;
    for (const table of TABLES) {
      const { error } = await supabase.from(table).select("id").limit(1);
      if (error) {
        failed++;
        logger.error("keepalive_read_failed", { table, err: error });
      }
    }
    if (failed > 0)
      throw new UpstreamError(`keepalive: ${failed} of ${TABLES.length} reads failed`);

    logger.info("keepalive_ok", { reads: TABLES.length });
    return res.status(200).json({ status: "ok" });
  },
);

// @ts-check
/**
 * GET /api/gchat/members?fileKey=X — the people the custom message's @ list
 * offers for a file that posts to Google Chat: everyone in its spaces that
 * Library Pulse has joined, read as the app (spaces.members.list with the
 * chat.bot scope, lib/google-chat.js). Google lets the app list only spaces
 * it is in, and it joins a space when the setup is saved, so a space that
 * isn't saved (or that the app was removed from) counts in `spacesPending`
 * and the plugin says people appear once it is.
 *
 * Returns `{ members: [{ id, name }], spacesPending, spacesFailed, truncated? }`:
 * `id` is the person's "users/…" name, `name` their display name, each person
 * once, sorted by name; `spacesFailed` counts spaces whose people Google
 * didn't return this time. Nothing here is stored: a picked mention is saved with the
 * custom message, like a Slack one.
 *
 * Auth: `requireSession`; the file's config setter is trusted, any other
 * caller is access-checked (lib/figma-access.js), as for /api/config.
 */

import { applyCors, withErrorHandling } from "../http.js";
import { requireSession } from "../session.js";
import supabase from "../supabase.js";
import { NotFoundError, UpstreamError } from "../errors.js";
import { assertFigmaFileKey } from "../validators.js";
import { assertFileAccess } from "../figma-access.js";
import { normalizeSpaceList } from "../gchat-delivery.js";
import { listSpacePeople } from "../google-chat.js";
import { AppAuthError, getAppAccessToken, rememberVercelOidcToken } from "../google-app-auth.js";
import { logger } from "../logger.js";

export default withErrorHandling(
  /**
   * @param {import("../types.js").VercelRequest} req
   * @param {import("../types.js").VercelResponse} res
   */
  async function handler(req, res) {
    if (applyCors(req, res)) return;
    if (req.method !== "GET") return res.status(405).json({ error: "Method not allowed" });
    rememberVercelOidcToken(req.headers);

    const callerId = requireSession(req, res);
    const fileKey = assertFigmaFileKey(single(req.query.fileKey));
    const { data: cfg } = await supabase
      .from("configurations")
      .select("created_by, destination, gchat_spaces")
      .eq("figma_file_key", fileKey)
      .maybeSingle();
    if (!cfg) throw new NotFoundError("config_not_found");
    if (cfg.created_by !== callerId) await assertFileAccess(callerId, fileKey);

    const spaces = cfg.destination === "gchat" ? normalizeSpaceList(cfg.gchat_spaces) : [];
    if (spaces.length === 0) {
      return res.status(200).json({ members: [], spacesPending: 0, spacesFailed: 0 });
    }

    const { data: rows } = await supabase
      .from("gchat_spaces")
      .select("space_name, app_member")
      .in(
        "space_name",
        spaces.map((s) => s.name),
      );
    const joined = new Set(
      (rows ?? []).filter((r) => r.app_member === true).map((r) => r.space_name),
    );
    const listable = spaces.filter((s) => joined.has(s.name));
    const spacesPending = spaces.length - listable.length;
    if (listable.length === 0) {
      return res.status(200).json({ members: [], spacesPending, spacesFailed: 0 });
    }

    /** @type {string} */
    let appToken;
    try {
      appToken = await getAppAccessToken();
    } catch (err) {
      throw new UpstreamError(err instanceof AppAuthError ? err.code : "app_auth_failed");
    }

    let truncated = false;
    let spacesFailed = 0;
    /** @type {Map<string, string>} */
    const people = new Map();
    const results = await Promise.allSettled(
      listable.map((s) => listSpacePeople(appToken, s.name)),
    );
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        spacesFailed++;
        logger.warn("gchat_members_failed", {
          space: listable[i]?.name,
          code: r.reason?.code ?? "unknown",
        });
        return;
      }
      truncated ||= r.value.truncated;
      for (const m of r.value.members) {
        const name = m.displayName.trim().slice(0, 80);
        if (name && !people.has(m.name)) people.set(m.name, name);
      }
    });

    const members = [...people]
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name));
    return res
      .status(200)
      .json({ members, spacesPending, spacesFailed, ...(truncated ? { truncated: true } : {}) });
  },
);

/** @param {string | string[] | undefined} v */
function single(v) {
  return typeof v === "string" ? v : Array.isArray(v) ? (v[0] ?? "") : "";
}

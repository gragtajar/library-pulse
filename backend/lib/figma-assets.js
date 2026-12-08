// @ts-check
/**
 * Details for the items of a library publish: a thumbnail, and for components
 * a link that opens the component in the file. They come from Figma's REST API
 * with the webhook owner's token and the `library_assets:read` scope the app
 * already holds (no new scope, no new Figma review).
 *
 * What Figma offers under that scope, and what this module does with it:
 *   - GET /v1/components/:key, /v1/component_sets/:key, /v1/styles/:key: "This
 *     is a Tier 3 endpoint and requires the library_assets:read scope"; each
 *     returns meta.{file_key, node_id, thumbnail_url, …}
 *     (developers.figma.com/docs/rest-api/component-endpoints/).
 *   - Components get a thumbnail and a link. Node links use Figma's documented
 *     file URL with `node-id` (hyphenated in URLs, colons in the API:
 *     developers.figma.com/docs/plugins/api/properties/nodes-id/).
 *   - Styles get a thumbnail (for a colour style, its swatch) but no link: no
 *     Figma source says a style's node_id opens anything in a link.
 *   - Variables get nothing: the variables API needs `file_variables:read`,
 *     which is Enterprise-only (developers.figma.com/docs/rest-api/scopes/).
 *   - Removed items get nothing: they are gone from the library.
 *
 * Tier 3 allows as few as 10 calls a minute (Starter plan, or a View or Collab
 * seat: developers.figma.com/docs/rest-api/rate-limits/), so a publish makes
 * at most `MAX_ASSET_LOOKUPS` calls and stops at the first 429.
 *
 * `thumbnail_url` is a signed URL that expires (sample responses carry
 * X-Amz-Expires=604800, seven days); Slack fetches and caches images when a
 * message is posted, and the builders fall back to a message without images if
 * a destination refuses one.
 *
 * Never throws: every failure yields fewer details, never a lost message.
 */

import { fetchWithTimeout } from "./http.js";
import { logger } from "./logger.js";
import { getOwnerFigmaToken } from "./figma-access.js";
import { LIBRARY_ASSETS_SCOPE, scopeGranted } from "./figma-oauth.js";
import { assetId, figmaFileUrl } from "./asset-details.js";

/** @typedef {import("./asset-details.js").AssetIndex} AssetIndex */
/** @typedef {import("./asset-details.js").AssetDetails} AssetDetails */

/** Calls per publish: within Tier 3's lowest budget of 10 a minute. */
export const MAX_ASSET_LOOKUPS = 10;

/** Slack's image_url limit is 3000 characters; anything longer is dropped. */
const MAX_URL_CHARS = 3000;

/**
 * Which items to look up, in message order, capped: added and modified
 * components first (they get links), then added and modified styles.
 *
 * @param {Record<string, any>} payload
 * @returns {Array<{ kind: "component" | "style", key: string }>}
 */
export function assetsToLookUp(payload) {
  /** @type {Array<{ kind: "component" | "style", key: string }>} */
  const out = [];
  /** @type {Set<string>} */
  const seen = new Set();
  /** @type {Array<["component" | "style", unknown]>} */
  const lists = [
    ["component", payload.created_components],
    ["component", payload.modified_components],
    ["style", payload.created_styles],
    ["style", payload.modified_styles],
  ];
  for (const [kind, items] of lists) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      const key = item && typeof item === "object" ? item.key : null;
      if (typeof key !== "string" || !/^[A-Za-z0-9]{1,128}$/.test(key)) continue;
      const id = assetId(kind, key);
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ kind, key });
      if (out.length >= MAX_ASSET_LOOKUPS) return out;
    }
  }
  return out;
}

/**
 * Look up thumbnails and links for a publish's items, as the webhook's owner.
 *
 * @param {Record<string, any>} payload  a LIBRARY_PUBLISH payload (or merged parts)
 * @param {string | null | undefined} ownerFigmaUserId  figma_webhooks.figma_user_id
 * @returns {Promise<AssetIndex>}
 */
export async function lookupAssets(payload, ownerFigmaUserId) {
  /** @type {AssetIndex} */
  const assets = new Map();
  const wanted = assetsToLookUp(payload);
  if (wanted.length === 0 || !ownerFigmaUserId) return assets;

  let auth;
  try {
    auth = await getOwnerFigmaToken(ownerFigmaUserId);
  } catch (err) {
    logger.warn("figma_assets_token_failed", { err });
    return assets;
  }
  if (!auth || !scopeGranted(auth.scopes, LIBRARY_ASSETS_SCOPE)) {
    logger.info("figma_assets_skipped", { reason: auth ? "scope" : "no_token" });
    return assets;
  }

  const fileKey = String(payload.file_key ?? "");
  const fileName = typeof payload.file_name === "string" ? payload.file_name : "";
  // Shared by the parallel lookups below: the call count, and whether a 429 or
  // auth failure ended the lookups for this publish.
  const budget = { calls: 0, stopped: false };
  const stop = () => {
    budget.stopped = true;
  };

  /** @param {string} path */
  const get = async (path) => {
    if (budget.stopped || budget.calls >= MAX_ASSET_LOOKUPS) return null;
    budget.calls++;
    const res = await fetchWithTimeout(`https://api.figma.com/v1/${path}`, {
      headers: { Authorization: `Bearer ${auth.token}` },
      timeoutMs: 5_000,
    });
    if (res.status === 429 || res.status === 401 || res.status === 403) {
      // Out of budget, or the token no longer works: no more calls this publish.
      stop();
      logger.info("figma_assets_stopped", { status: res.status });
      return null;
    }
    if (!res.ok) return null;
    /** @type {any} */
    const data = await res.json().catch(() => null);
    return data?.meta && typeof data.meta === "object" ? data.meta : null;
  };

  const results = await Promise.allSettled(
    wanted.map(async ({ kind, key }) => {
      const id = encodeURIComponent(key);
      let meta = kind === "style" ? await get(`styles/${id}`) : await get(`components/${id}`);
      // A component set's key "won't resolve against /v1/components/".
      if (!meta && kind === "component") meta = await get(`component_sets/${id}`);
      if (!meta) return;

      /** @type {AssetDetails} */
      const details = {};
      const thumb = meta.thumbnail_url;
      if (
        typeof thumb === "string" &&
        thumb.startsWith("https://") &&
        thumb.length <= MAX_URL_CHARS
      ) {
        details.thumbnail = thumb;
      }
      const nodeId = meta.node_id;
      if (kind === "component" && typeof nodeId === "string" && /^\d+:\d+$/.test(nodeId)) {
        const metaFile =
          typeof meta.file_key === "string" && meta.file_key ? meta.file_key : fileKey;
        details.link = figmaFileUrl(metaFile, fileName, nodeId);
      }
      if (details.link || details.thumbnail) assets.set(assetId(kind, key), details);
    }),
  );
  const failed = results.filter((r) => r.status === "rejected").length;
  logger.info("figma_assets_looked_up", {
    wanted: wanted.length,
    found: assets.size,
    calls: budget.calls,
    failed,
  });
  return assets;
}

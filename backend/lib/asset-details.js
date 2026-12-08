// @ts-check
/**
 * Pure helpers shared by the message builders (Slack, Google Chat, email) for
 * the per-item details that figma-assets.js looks up: a thumbnail, and for
 * components a link into the file. No I/O, so the builders stay pure.
 */

/**
 * Shown under a "Removed" list (Slack and Google Chat). Figma keeps what files
 * already use: "Deleting a main component does not remove instances of that
 * component from your files" (help.figma.com/hc/en-us/articles/360038663154),
 * and objects using a deleted style "will keep their properties, but are
 * detached from the style" (help.figma.com/hc/en-us/articles/360039820134).
 */
export const REMOVED_NOTE = "⚠️ Removed items may affect the files that use them.";

/**
 * @typedef {"component" | "style" | "variable"} ItemKind
 * @typedef {{ link?: string, thumbnail?: string }} AssetDetails
 * @typedef {Map<string, AssetDetails>} AssetIndex  keyed by `assetId(kind, key)`
 */

/**
 * @param {ItemKind} kind
 * @param {string} key
 */
export function assetId(kind, key) {
  return `${kind}:${key}`;
}

/**
 * The details for one payload item, if any were found.
 *
 * @param {AssetIndex | null | undefined} assets
 * @param {ItemKind} kind
 * @param {unknown} item  `{ key, name }` or a plain string
 * @returns {AssetDetails}
 */
export function detailsFor(assets, kind, item) {
  if (!assets || !item || typeof item !== "object") return {};
  const key = /** @type {{ key?: unknown }} */ (item).key;
  if (typeof key !== "string" || !key) return {};
  return assets.get(assetId(kind, key)) ?? {};
}

/**
 * Figma's documented file URL, `https://www.figma.com/:file_type/:file_key/:file_name`,
 * with `?node-id=` (hyphenated) when a node is given.
 *
 * @param {string} fileKey
 * @param {string | null | undefined} fileName
 * @param {string | null} [nodeId]  API form, e.g. "12:34"
 */
export function figmaFileUrl(fileKey, fileName, nodeId = null) {
  const slug =
    String(fileName ?? "")
      .replace(/[^A-Za-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .replace(/-+$/, "") || "Library";
  const base = `https://www.figma.com/design/${encodeURIComponent(fileKey)}/${slug}`;
  return nodeId ? `${base}?node-id=${nodeId.replace(/:/g, "-")}` : base;
}

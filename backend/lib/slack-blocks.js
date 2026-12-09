// @ts-check
/**
 * Build a rich Slack Block Kit message from a Figma `LIBRARY_PUBLISH` payload.
 *
 * Every user-controlled value (file name, publisher handle, item names,
 * description) is escaped through `escapeSlack` before insertion into
 * `mrkdwn` blocks — Slack only treats `&`, `<`, `>` as special there, so a
 * malicious component name like `<!channel>` won't ping the channel.
 */

import { escapeSlack } from "./escape.js";
import { detailsFor, REMOVED_NOTE } from "./asset-details.js";
import { linkSegments } from "./links.js";

const MAX_ITEMS_DISPLAY = 20;
const MAX_DESCRIPTION_CHARS = 1500;
/** Items shown with a thumbnail, per message (each takes one of Slack's 50 blocks). */
const MAX_THUMBNAILS = 10;
/** Slack's section text limit is 3000 characters. */
const MAX_SECTION_CHARS = 2900;

/**
 * Compose the team's custom note into mrkdwn: the free text is escapeSlack'd
 * (so it can never ping or inject), then each picker-chosen mention has its
 * "@label" occurrence swapped for the real Slack token — `<@U…>` for users,
 * `<!subteam^S…>` for user groups. Labels are matched longest-first so
 * "@design" never clobbers "@design-leads". A mention whose label was edited
 * out of the text simply doesn't ping — graceful degradation, never an error.
 *
 * IDs are validated upstream (assertMentionList) — only well-formed U…/W…/S…
 * ids ever reach the token templates, so the un-escaped tokens are safe.
 *
 * @param {string | null | undefined} text
 * @param {Array<{ id: string, type: "user" | "usergroup", label: string }> | null | undefined} mentions
 * @returns {string | null} mrkdwn, or null when there is no note
 */
export function composeCustomNote(text, mentions) {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  let out = escapeSlack(text.trim());
  const list = Array.isArray(mentions) ? [...mentions] : [];
  list.sort((a, b) => (b.label?.length ?? 0) - (a.label?.length ?? 0));
  for (const m of list) {
    if (!m || typeof m.id !== "string" || typeof m.label !== "string") continue;
    const token = m.type === "usergroup" ? `<!subteam^${m.id}>` : `<@${m.id}>`;
    // The text was escaped, so search for the escaped form of "@label".
    out = out.split(`@${escapeSlack(m.label)}`).join(token);
  }
  return out;
}

/**
 * @param {Record<string, any>} payload
 * @param {string} fileKey
 * @param {{ text?: string | null, mentions?: Array<{ id: string, type: "user" | "usergroup", label: string }> } | null} [custom]
 * @param {import("./asset-details.js").AssetIndex | null} [assets]  thumbnails and links (figma-assets.js)
 */
export function buildSlackBlocks(payload, fileKey, custom = null, assets = null) {
  // Figma's LIBRARY_PUBLISH payload only carries triggered_by.{id, handle} —
  // no email (verified against Figma's webhook docs). Prefer email in case
  // Figma ever adds it; otherwise the handle (display name) is what identifies
  // the publisher. The webhook fires for ANY editor who publishes the file, so
  // this correctly reflects whoever actually published, not who set it up.
  const publisher = payload.triggered_by?.email || payload.triggered_by?.handle || "Unknown user";
  const description = typeof payload.description === "string" ? payload.description.trim() : "";
  const fileName = payload.file_name || "Untitled";
  const timestamp = formatWhen(payload.timestamp);
  const figmaLink = `https://www.figma.com/file/${encodeURIComponent(payload.file_key || fileKey)}`;

  /** @type {Array<{ label: string, kind: import("./asset-details.js").ItemKind, created: any[], modified: any[], deleted: any[] }>} */
  const categories = [
    {
      label: "Components",
      kind: "component",
      created: payload.created_components || [],
      modified: payload.modified_components || [],
      deleted: payload.deleted_components || [],
    },
    {
      label: "Styles",
      kind: "style",
      created: payload.created_styles || [],
      modified: payload.modified_styles || [],
      deleted: payload.deleted_styles || [],
    },
    {
      label: "Variables / Tokens",
      kind: "variable",
      created: payload.created_variables || [],
      modified: payload.modified_variables || [],
      deleted: payload.deleted_variables || [],
    },
  ];

  /** @type {any[]} */
  const blocks = [];

  // ── Header ── (plain_text is auto-escaped by Slack)
  blocks.push({
    type: "header",
    text: {
      type: "plain_text",
      text: `📦 Library Published — ${String(fileName).slice(0, 100)}`,
      emoji: true,
    },
  });

  // ── Publisher + timestamp ──
  // `timestamp` is NOT escapeSlack'd: it is either the literal "just now" or a
  // fully server-constructed `<!date^…>` token (see formatWhen) whose angle
  // brackets are the point — Slack renders it in each viewer's own timezone.
  // No user-controlled bytes flow into it (epoch is a number, fallback comes
  // from toLocaleString of a parsed Date).
  blocks.push({
    type: "section",
    fields: [
      { type: "mrkdwn", text: `*Published by:*\n${escapeSlack(publisher)}` },
      { type: "mrkdwn", text: `*When:*\n${timestamp}` },
    ],
  });

  // ── Description ── `verbatim` stops Slack from turning other text in it
  // into links or mentions on its own (docs.slack.dev, "Text object"): the
  // only links are the https:// addresses linked here (lib/links.js).
  if (description) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: descriptionMrkdwn(description), verbatim: true },
    });
  } else {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "⚠️ *Description:* _No description provided — please add one when publishing!_",
      },
    });
  }

  // ── Team custom note (org-shared, set in the plugin; §custom-message) ──
  const note = composeCustomNote(custom?.text, custom?.mentions);
  if (note) {
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `💬 ${note}` },
    });
  }

  blocks.push({ type: "divider" });

  let hasAny = false;
  let thumbnailsLeft = MAX_THUMBNAILS;
  for (const cat of categories) {
    /** @type {Array<[string, string, any[], boolean]>} */
    const lists = [
      ["➕", "Added", cat.created, false],
      ["✏️", "Modified", cat.modified, false],
      ["🗑️", "Removed", cat.deleted, true],
    ];
    const present = lists.filter(([, , items]) => items.length > 0);
    if (present.length === 0) continue;
    hasAny = true;
    blocks.push({ type: "section", text: { type: "mrkdwn", text: `*${cat.label}*` } });

    for (const [emoji, label, items, removed] of present) {
      // Removed items are gone from the library: no thumbnail, no link.
      const entries = toEntries(items, cat.kind, removed ? null : assets);
      const shown = entries.slice(0, MAX_ITEMS_DISPLAY);
      const heading = `${emoji} *${label} (${entries.length}):*`;

      /** @type {Entry[]} */
      const withThumbnail = [];
      /** @type {Entry[]} */
      const plain = [];
      for (const e of shown) {
        if (e.thumbnail && thumbnailsLeft > 0) {
          withThumbnail.push(e);
          thumbnailsLeft--;
        } else plain.push(e);
      }
      const hidden = entries.length - shown.length;

      if (withThumbnail.length === 0) {
        blocks.push({
          type: "section",
          text: { type: "mrkdwn", text: `${heading}\n${fmtEntries(plain, hidden)}` },
        });
      } else {
        blocks.push({ type: "section", text: { type: "mrkdwn", text: heading } });
        for (const e of withThumbnail) {
          blocks.push({
            type: "section",
            text: { type: "mrkdwn", text: `• ${linked(e)}` },
            accessory: {
              type: "image",
              image_url: /** @type {string} */ (e.thumbnail),
              alt_text: e.name.slice(0, 200) || label,
            },
          });
        }
        if (plain.length > 0 || hidden > 0) {
          blocks.push({
            type: "section",
            text: { type: "mrkdwn", text: fmtEntries(plain, hidden) },
          });
        }
      }
      if (removed) {
        blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: REMOVED_NOTE }] });
      }
    }
    blocks.push({ type: "divider" });
  }

  if (!hasAny) {
    blocks.push({
      type: "section",
      text: {
        type: "mrkdwn",
        text: "_No itemized changes were included in the webhook payload._",
      },
    });
    blocks.push({ type: "divider" });
  }

  // ── Footer ──
  blocks.push({
    type: "context",
    elements: [{ type: "mrkdwn", text: `<${figmaLink}|Open in Figma> · Library Pulse` }],
  });

  return blocks;
}

/**
 * The description section's text: the publisher's note, escaped, with each
 * https:// address as a `<href|address as typed>` link. `&`, `<` and `>`
 * are escaped in the address too: "All text in Slack uses the same system of
 * escaping", and Slack decodes those three entities for display (Slack's
 * formatting reference, github.com/slackhq/slack-api-docs page_formatting.md;
 * docs.slack.dev "Escaping text"). Kept under the section limit: if the
 * links' markup (or `&amp;`) makes the text too long, less of the note is
 * shown.
 *
 * @param {string} description  trimmed, non-empty
 * @returns {string}
 */
function descriptionMrkdwn(description) {
  const prefix = "*Description:*\n";
  const budget = MAX_SECTION_CHARS - prefix.length;
  let max = MAX_DESCRIPTION_CHARS;
  for (;;) {
    const body = linkSegments(description, max)
      .map((s) =>
        s.href ? `<${escapeSlack(s.href)}|${escapeSlack(s.text)}>` : escapeSlack(s.text),
      )
      .join("");
    if (body.length <= budget || max <= 0) return prefix + body;
    // Shrink in proportion to the overshoot; always by at least one.
    max = Math.min(max - 1, Math.floor((max * budget) / body.length));
  }
}

/**
 * Render the publish time so each viewer sees it in their OWN timezone, via
 * Slack's date token: `<!date^epoch^{date_short_pretty} at {time}|fallback>`.
 * The fallback (required by Slack for older clients) is the UTC rendering the
 * message used before this change. Missing/invalid timestamp → "just now".
 *
 * @param {unknown} raw
 * @returns {string}
 */
function formatWhen(raw) {
  if (typeof raw !== "string" && typeof raw !== "number") return "just now";
  const ms = new Date(raw).getTime();
  if (!Number.isFinite(ms)) return "just now";
  const epoch = Math.floor(ms / 1000);
  const fallback = new Date(ms).toLocaleString("en-US", {
    dateStyle: "medium",
    timeStyle: "short",
    timeZone: "UTC",
  });
  return `<!date^${epoch}^{date_short_pretty} at {time}|${fallback} UTC>`;
}

/**
 * @typedef {{ name: string, link?: string, thumbnail?: string }} Entry
 */

/**
 * Payload items as display entries: the name (unescaped), plus any link and
 * thumbnail found for it. Accepts `{ key, name }` objects or plain strings.
 *
 * @param {Array<string | { name?: string, key?: string }>} items
 * @param {import("./asset-details.js").ItemKind} kind
 * @param {import("./asset-details.js").AssetIndex | null | undefined} assets
 * @returns {Entry[]}
 */
function toEntries(items, kind, assets) {
  /** @type {Entry[]} */
  const out = [];
  for (const item of items) {
    const name = typeof item === "string" ? item : item?.name || item?.key || "";
    if (typeof name !== "string" || name.length === 0) continue;
    const d = detailsFor(assets, kind, item);
    out.push({
      name,
      ...(d.link ? { link: d.link } : {}),
      ...(d.thumbnail ? { thumbnail: d.thumbnail } : {}),
    });
  }
  return out;
}

/**
 * An entry's name, escaped, as a link when it has one. `|` would end Slack's
 * link label early, so it is shown as a similar-looking character there.
 *
 * @param {Entry} e
 */
function linked(e) {
  const name = escapeSlack(e.name);
  if (!e.link) return name;
  return `<${e.link}|${name.replace(/\|/g, "∣")}>`;
}

/**
 * A bullet list of entries for one section, kept under Slack's 3000-character
 * section limit; whatever doesn't fit joins the "…and N more" count.
 *
 * @param {Entry[]} entries
 * @param {number} hidden  entries already left out
 */
function fmtEntries(entries, hidden) {
  /** @type {string[]} */
  const lines = [];
  let length = 0;
  let rest = hidden;
  for (let i = 0; i < entries.length; i++) {
    const line = `• ${linked(/** @type {Entry} */ (entries[i]))}`;
    if (length + line.length + 1 > MAX_SECTION_CHARS - 40) {
      rest += entries.length - i;
      break;
    }
    lines.push(line);
    length += line.length + 1;
  }
  let result = lines.join("\n");
  if (rest > 0) result += `${result ? "\n" : ""}_…and ${rest} more_`;
  return result;
}

/**
 * The test message the dashboard's "Send test update" posts: it says it is a
 * test and that Library Pulse is connected, names the file, and links to it.
 * The file name is shown as plain text (header) or escaped (mrkdwn), like in
 * an update; nothing in it pings anyone.
 *
 * @param {string | null | undefined} fileName
 * @param {string} fileKey
 */
export function buildTestSlackBlocks(fileName, fileKey) {
  const name = String(fileName || "Untitled").slice(0, 100);
  const figmaLink = `https://www.figma.com/file/${encodeURIComponent(fileKey)}`;
  return [
    {
      type: "header",
      text: {
        type: "plain_text",
        text: "✅ Test message: Library Pulse is connected",
        emoji: true,
      },
    },
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: `This is a test message. Library Pulse is successfully connected: an update will be posted in this channel each time the Figma library *${escapeSlack(name)}* is published.`,
        verbatim: true,
      },
    },
    {
      type: "context",
      elements: [
        {
          type: "mrkdwn",
          text: `An editor of the file sent this test from the Library Pulse plugin. · <${figmaLink}|Open in Figma>`,
        },
      ],
    },
  ];
}

/**
 * The notification text of the test message.
 *
 * @param {string | null | undefined} fileName
 */
export function testFallbackText(fileName) {
  return `✅ Test message: Library Pulse is connected to ${String(fileName || "Untitled").slice(0, 100)}`;
}

/**
 * Plain-text fallback (Slack notifications/unfurls require a `text` field).
 *
 * @param {Record<string, any>} payload
 */
export function fallbackText(payload) {
  const fileName = payload.file_name || "a Figma library";
  const publisher = payload.triggered_by?.email || payload.triggered_by?.handle || "Someone";
  return `📦 ${publisher} published changes to ${fileName}`;
}

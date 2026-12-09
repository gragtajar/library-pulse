// @ts-check
/**
 * The Google Chat text for a Figma `LIBRARY_PUBLISH` payload: the same facts
 * as the Slack message and the email (publisher, time, description, team
 * note, added / modified / removed items per category, link to the file), in
 * Chat's own markup (developers.google.com/workspace/chat/format-messages):
 * `*bold*`, `_italic_`, `<url|text>`, lines starting with `- ` as bullets.
 *
 * Every user-controlled value goes through `escapeChat`, which blanks the
 * two characters Chat gives meaning to inside text: `<` and `>`. Without it a
 * component named `<users/all>` would ping the whole space.
 *
 * Chat has no per-viewer time token, so the time is rendered in the zone of
 * the editor who saved the spaces, followed by the same moment in UTC for
 * readers elsewhere ("… 10:42 America/New_York (GMT-5) · 8 Dec 2026, 15:42
 * UTC"). Google's formatting guide lists a <time> tag for card text, but
 * documents nothing about the reader's zone, so it isn't relied on.
 */

import { formatWhen } from "./email-message.js";
import { CHAT_MESSAGE_MAX_BYTES } from "./google-chat.js";
import { detailsFor, REMOVED_NOTE } from "./asset-details.js";
import { linkSegments } from "./links.js";
import { noteParts } from "./custom-note.js";

/** Items in the preview card (one widget each; a card allows 100). */
const MAX_CARD_ITEMS = 10;

const MAX_ITEMS_DISPLAY = 20;
const MAX_DESCRIPTION_CHARS = 1500;
const MAX_NOTE_CHARS = 500;

/** @param {unknown} v */
export function escapeChat(v) {
  return String(v ?? "")
    .replace(/</g, "‹")
    .replace(/>/g, "›");
}

/**
 * @param {Record<string, any>} payload
 * @param {string} fileKey
 * @param {{ note?: string | null, mentions?: import("./custom-note.js").Mention[] | null, members?: Set<string> | null, timezone?: string | null, assets?: import("./asset-details.js").AssetIndex | null }} [opts]
 *   `assets`: links for items (figma-assets.js); a linked name is `<url|name>`.
 *   `mentions`, `members`: the custom message's picked mentions, and the
 *   people in the space being posted to (see composeChatNote).
 * @returns {string}
 */
export function buildChatText(payload, fileKey, opts = {}) {
  const fileName = escapeChat(String(payload.file_name || "Untitled").slice(0, 100));
  const publisher = escapeChat(
    payload.triggered_by?.email || payload.triggered_by?.handle || "Unknown user",
  );
  const when = withUtc(payload.timestamp, opts.timezone);
  const description = typeof payload.description === "string" ? payload.description.trim() : "";
  const note =
    typeof opts.note === "string"
      ? composeChatNote(
          opts.note.trim().slice(0, MAX_NOTE_CHARS),
          opts.mentions,
          opts.members ?? null,
        )
      : null;
  const link = `https://www.figma.com/file/${encodeURIComponent(payload.file_key || fileKey)}`;

  const assets = opts.assets ?? null;
  const categories = [
    {
      label: "Components",
      kind: /** @type {const} */ ("component"),
      created: payload.created_components,
      modified: payload.modified_components,
      deleted: payload.deleted_components,
    },
    {
      label: "Styles",
      kind: /** @type {const} */ ("style"),
      created: payload.created_styles,
      modified: payload.modified_styles,
      deleted: payload.deleted_styles,
    },
    {
      label: "Variables",
      kind: /** @type {const} */ ("variable"),
      created: payload.created_variables,
      modified: payload.modified_variables,
      deleted: payload.deleted_variables,
    },
  ].map((c) => ({
    label: c.label,
    created: names(c.created, c.kind, assets),
    modified: names(c.modified, c.kind, assets),
    // Removed items are gone from the library: never linked.
    deleted: names(c.deleted, c.kind, null),
  }));

  /** @param {boolean} withNames */
  const compose = (withNames) => {
    const lines = [];
    lines.push(`*📦 Library published: ${fileName}*`);
    lines.push(`Published by *${publisher}* · ${when}`);
    lines.push(
      description
        ? `*Description:* ${linkedDescription(description)}`
        : "_No description provided. Please add one when publishing._",
    );
    if (note) lines.push(`💬 ${note}`);

    let any = false;
    for (const c of categories) {
      const total = c.created.length + c.modified.length + c.deleted.length;
      if (total === 0) continue;
      any = true;
      lines.push("");
      lines.push(
        `*${c.label}:* ${c.created.length} added, ${c.modified.length} modified, ${c.deleted.length} removed`,
      );
      if (withNames) {
        if (c.created.length) lines.push(`- Added: ${list(c.created)}`);
        if (c.modified.length) lines.push(`- Modified: ${list(c.modified)}`);
        if (c.deleted.length) {
          lines.push(`- Removed: ${list(c.deleted)}`);
          lines.push(REMOVED_NOTE);
        }
      }
    }
    if (!any) {
      lines.push("");
      lines.push("_No itemized changes were included in the publish._");
    }
    lines.push("");
    lines.push(`<${link}|Open in Figma> · Library Pulse`);
    return lines.join("\n");
  };

  // Stay under Chat's whole-message limit: first without item names, and if
  // even that is too long, cut the description.
  let text = compose(true);
  if (Buffer.byteLength(text, "utf8") > CHAT_MESSAGE_MAX_BYTES - 500) text = compose(false);
  if (Buffer.byteLength(text, "utf8") > CHAT_MESSAGE_MAX_BYTES - 500) {
    text = text.slice(0, 20_000) + "\n_…_";
  }
  return text;
}

/**
 * The team's custom message in Chat markup (lib/custom-note.js splits it):
 * plain text escaped, each https:// address `<href|address as typed>` (as in
 * the publisher's note), @all `<users/all>`, and a picked person
 * `<users/{id}>` only when `members` says they are in this space. Elsewhere,
 * or when the space's people couldn't be read (`members` null), their name
 * stays plain "@Name": Google lets an app mention someone who isn't in the
 * space but doesn't document what that shows. Mentions of a kind Chat doesn't
 * have are shown as typed.
 *
 * @param {string | null | undefined} text
 * @param {import("./custom-note.js").Mention[] | null | undefined} mentions
 * @param {Set<string> | null} members  "users/…" names of the people in the space
 * @returns {string | null}  null when there is no message
 */
export function composeChatNote(text, mentions, members) {
  const parts = noteParts(text, mentions);
  if (!parts) return null;
  return parts
    .map((p) => {
      if (p.href) return `<${p.href}|${escapeChat(p.text)}>`;
      const m = p.mention;
      if (m?.type === "gchat_all" && m.id === "users/all") return "<users/all>";
      if (m?.type === "gchat_user" && members?.has(m.id)) return `<${m.id}>`;
      return escapeChat(p.text);
    })
    .join("");
}

/**
 * Whether the custom message mentions a person (so posting it needs the
 * space's people, to mention them only where they are).
 *
 * @param {string | null | undefined} text
 * @param {import("./custom-note.js").Mention[] | null | undefined} mentions
 */
export function noteMentionsPeople(text, mentions) {
  return (noteParts(text, mentions) ?? []).some((p) => p.mention?.type === "gchat_user");
}

/**
 * The publisher's note, escaped, with each https:// address as a
 * `<href|address as typed>` link (lib/links.js). Chat links plain addresses
 * in a message by itself ("Google Chat … automatically hyperlinks that
 * text", developers.google.com/workspace/chat/format-messages), so the
 * explicit form is what makes ours exact: where an address ends, and that
 * the link opens the address shown. `href` can't contain `|`, `<`, `>` or
 * whitespace (an address ends at them), so it can't break out of the markup.
 *
 * @param {string} description  trimmed, non-empty
 */
function linkedDescription(description) {
  return linkSegments(description, MAX_DESCRIPTION_CHARS)
    .map((s) => (s.href ? `<${s.href}|${escapeChat(s.text)}>` : escapeChat(s.text)))
    .join("");
}

/**
 * Item names, escaped, each as a `<url|name>` link when it has one.
 *
 * @param {unknown} items
 * @param {import("./asset-details.js").ItemKind} kind
 * @param {import("./asset-details.js").AssetIndex | null} assets
 * @returns {string[]}
 */
function names(items, kind, assets) {
  if (!Array.isArray(items)) return [];
  /** @type {string[]} */
  const out = [];
  for (const it of items) {
    const raw = typeof it === "string" ? it : it?.name;
    if (typeof raw !== "string" || raw.length === 0) continue;
    const name = escapeChat(String(raw).slice(0, 80));
    const { link } = detailsFor(assets, kind, it);
    // `|` would end the link label early; show a similar-looking character.
    out.push(link ? `<${link}|${name.replace(/\|/g, "∣")}>` : name);
  }
  return out;
}

/** @param {string[]} all */
function list(all) {
  const shown = all.slice(0, MAX_ITEMS_DISPLAY);
  const rest = all.length - shown.length;
  return shown.join(", ") + (rest > 0 ? ` _…and ${rest} more_` : "");
}

/**
 * The test message the dashboard's "Send test update" posts in each space:
 * it says it is a test and that Library Pulse is connected, names the file,
 * and links to it. The file name is escaped like in an update.
 *
 * @param {string | null | undefined} fileName
 * @param {string} fileKey
 * @returns {string}
 */
export function buildTestChatText(fileName, fileKey) {
  const name = escapeChat(String(fileName || "Untitled").slice(0, 100));
  const link = `https://www.figma.com/file/${encodeURIComponent(fileKey)}`;
  return [
    "*✅ Test message: Library Pulse is connected*",
    `This is a test message. Library Pulse is successfully connected: an update will be posted in this space each time the Figma library *${name}* is published.`,
    "An editor of the file sent this test from the Library Pulse plugin.",
    "",
    `<${link}|Open in Figma> · Library Pulse`,
  ].join("\n");
}

/** The welcome / help / unknown-command replies the app sends in Chat. */
/**
 * A preview card for the items that have a thumbnail: one `decoratedText` row
 * each, with the thumbnail as its icon and, for components, a tap that opens
 * the component in Figma. Cards need app authentication, which the posts use
 * ("Chat apps can create cards with app authentication":
 * developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages).
 * Returns no card when no item has a thumbnail.
 *
 * @param {Record<string, any>} payload
 * @param {import("./asset-details.js").AssetIndex | null | undefined} assets
 * @returns {Array<{ cardId: string, card: Record<string, any> }>}
 */
export function buildChatCards(payload, assets) {
  if (!assets || assets.size === 0) return [];
  /** @type {Array<[import("./asset-details.js").ItemKind, string, string, unknown]>} */
  const lists = [
    ["component", "Component", "added", payload.created_components],
    ["component", "Component", "modified", payload.modified_components],
    ["style", "Style", "added", payload.created_styles],
    ["style", "Style", "modified", payload.modified_styles],
  ];
  /** @type {any[]} */
  const widgets = [];
  for (const [kind, noun, change, items] of lists) {
    if (!Array.isArray(items)) continue;
    for (const item of items) {
      if (widgets.length >= MAX_CARD_ITEMS) break;
      const { thumbnail, link } = detailsFor(assets, kind, item);
      if (!thumbnail) continue;
      const name = String((typeof item === "string" ? item : item?.name) || "").slice(0, 80);
      if (!name) continue;
      widgets.push({
        decoratedText: {
          startIcon: { iconUrl: thumbnail, altText: name },
          topLabel: `${noun} ${change}`,
          text: link ? `<a href="${escHtml(link)}">${escHtml(name)}</a>` : escHtml(name),
          wrapText: true,
          ...(link ? { onClick: { openLink: { url: link } } } : {}),
        },
      });
    }
  }
  if (widgets.length === 0) return [];
  return [{ cardId: "library-pulse-items", card: { sections: [{ header: "Preview", widgets }] } }];
}

/**
 * Card text accepts a small set of HTML tags; escape user text for it.
 *
 * @param {string} s
 */
function escHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * The publish time in the saved zone, then in UTC, unless the saved zone is
 * UTC already or the time is unknown ("just now").
 *
 * @param {unknown} raw
 * @param {string | null | undefined} timezone
 * @returns {string}
 */
export function withUtc(raw, timezone) {
  const local = formatWhen(raw, timezone);
  if (
    !timezone ||
    /^(utc|etc\/utc|gmt|etc\/gmt|etc\/universal|universal|zulu|etc\/zulu)$/i.test(timezone)
  ) {
    return local;
  }
  const utc = formatWhen(raw, "UTC");
  if (utc === "just now" || local === utc || local.endsWith(" UTC")) return local;
  return `${local} · ${utc}`;
}

export const CHAT_REPLIES = {
  welcome:
    "Hi, I'm *Library Pulse*. I post an update here each time a Figma library that's connected to this space is published.\n" +
    "Connect a library from the Library Pulse plugin in Figma: choose *Google Chat* in step 2 and pick this space.\n" +
    "Mention me with *help* for the commands.",
  help:
    "*Library Pulse* posts an update here each time a connected Figma library is published.\n" +
    "- *help*: this message\n" +
    "- *stop*: pause updates in this space\n" +
    "- *start*: resume updates in this space\n" +
    "To connect or disconnect a library, use the Library Pulse plugin in Figma. Support: https://rajatg.in/library-pulse-plugin#support",
  stopped: "Updates to this space are paused. Mention me with *start* to resume.",
  started: "Updates to this space are on again.",
  unknown: "I didn't understand that. Mention me with *help* for the commands.",
};

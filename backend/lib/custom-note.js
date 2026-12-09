// @ts-check
/**
 * The team's custom message (set in the plugin, shared by everyone who edits
 * the file) split into the pieces each destination renders:
 *
 *   - a mention chosen from the plugin's lists, which becomes a real mention
 *     or channel link (each destination writes its own syntax for it);
 *   - an address that starts with https://, which becomes a link whose text
 *     is the address as typed (lib/links.js, the same rule as the publisher's
 *     note);
 *   - plain text, which each destination escapes, so nothing typed can ping
 *     anyone or turn into markup.
 *
 * What counts as a mention: every non-overlapping occurrence of a picked
 * mention's text in the message, longest first. That text is "#label" for a
 * Slack channel and "@label" for everything else. The plugin's composer
 * (`mentionSegments` in figma-plugin/ui.html) uses the very same rule to
 * highlight what will ping or link, and tests/mention-token-parity.test.js
 * keeps the two identical. A picked mention whose text was edited out of the
 * message simply isn't in it; nothing typed by hand is ever a mention.
 *
 * Mention kinds, per destination (validated by `assertMentionList` in
 * lib/validators.js before they are stored):
 *
 *   Slack        user       "@label"    <@U…>
 *                usergroup  "@label"    <!subteam^S…>
 *                channel    "#label"    <#C…>
 *                special    "@here" / "@channel"   <!here> / <!channel>
 *   Google Chat  gchat_user "@label"    <users/123…>  (in a space they're in)
 *                gchat_all  "@all"      <users/all>
 *   Email        none
 */

import { linkSegments } from "./links.js";

/**
 * @typedef {"user" | "usergroup" | "channel" | "special" | "gchat_user" | "gchat_all"} MentionType
 * @typedef {{ id: string, type: MentionType, label: string }} Mention
 * @typedef {{ text: string, mention?: Mention, href?: string }} NotePart
 */

/** The mention kinds each destination can store and send. */
export const MENTION_TYPES = /** @type {const} */ ({
  slack: ["user", "usergroup", "channel", "special"],
  gchat: ["gchat_user", "gchat_all"],
  email: [],
});

/**
 * The text a mention occupies in the message: "#label" for a Slack channel,
 * "@label" for everything else.
 *
 * @param {{ type?: unknown, label: string }} m
 */
export function mentionText(m) {
  return `${m.type === "channel" ? "#" : "@"}${m.label}`;
}

/**
 * Split the message into plain and mention segments: longest mention text
 * first, then every non-overlapping occurrence of it, earlier (longer) claims
 * winning. Mirrors the plugin's `mentionSegments` exactly.
 *
 * @param {string} text
 * @param {Mention[] | null | undefined} mentions
 * @returns {Array<{ start: number, end: number, mention: Mention | null }>}
 */
export function noteSegments(text, mentions) {
  const list = (Array.isArray(mentions) ? mentions : [])
    .filter((m) => m && typeof m.label === "string" && m.label)
    .slice()
    .sort((a, b) => b.label.length - a.label.length);
  /** @type {Array<{ start: number, end: number, mention: Mention | null }>} */
  let segments = [{ start: 0, end: text.length, mention: null }];
  for (const m of list) {
    const needle = mentionText(m);
    /** @type {typeof segments} */
    const next = [];
    for (const seg of segments) {
      if (seg.mention) {
        next.push(seg);
        continue;
      }
      let pos = seg.start;
      let idx = text.indexOf(needle, pos);
      while (idx !== -1 && idx + needle.length <= seg.end) {
        if (idx > pos) next.push({ start: pos, end: idx, mention: null });
        next.push({ start: idx, end: idx + needle.length, mention: m });
        pos = idx + needle.length;
        idx = text.indexOf(needle, pos);
      }
      if (pos < seg.end) next.push({ start: pos, end: seg.end, mention: null });
    }
    segments = next;
  }
  return segments;
}

/**
 * The trimmed message as mentions, links and plain text, in order. Links are
 * found only in the plain text between mentions.
 *
 * @param {string | null | undefined} text
 * @param {Mention[] | null | undefined} mentions
 * @returns {NotePart[] | null}  null when there is no message
 */
export function noteParts(text, mentions) {
  if (typeof text !== "string" || text.trim().length === 0) return null;
  const source = text.trim();
  /** @type {NotePart[]} */
  const parts = [];
  for (const seg of noteSegments(source, mentions)) {
    const piece = source.slice(seg.start, seg.end);
    if (seg.mention) {
      parts.push({ text: piece, mention: seg.mention });
      continue;
    }
    for (const s of linkSegments(piece)) {
      parts.push(s.href ? { text: s.text, href: s.href } : { text: s.text });
    }
  }
  return parts;
}

/**
 * Join rendered parts, keeping the result within `maxChars`. A part that
 * doesn't fit ends the message with "…": plain text is cut at a character
 * (never inside an escape), a mention or link is left out whole.
 *
 * @param {NotePart[]} parts
 * @param {(part: NotePart) => string} render
 * @param {(raw: string) => string} escapePlain  how this destination escapes plain text
 * @param {number} maxChars
 */
export function joinWithin(parts, render, escapePlain, maxChars) {
  const rendered = parts.map(render);
  const total = rendered.reduce((n, r) => n + r.length, 0);
  if (total <= maxChars) return rendered.join("");

  const room = maxChars - 1; // for the "…"
  let out = "";
  for (let i = 0; i < parts.length; i++) {
    const r = /** @type {string} */ (rendered[i]);
    if (out.length + r.length <= room) {
      out += r;
      continue;
    }
    const part = /** @type {NotePart} */ (parts[i]);
    if (!part.mention && !part.href) {
      for (const ch of part.text) {
        const e = escapePlain(ch);
        if (out.length + e.length > room) break;
        out += e;
      }
    }
    break;
  }
  return `${out}…`;
}

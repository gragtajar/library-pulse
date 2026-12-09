// @ts-check
/**
 * Web links in the publisher's note (Figma's publish description). A part of
 * the text that starts with "https://" and is a valid web address becomes a
 * link in the Slack message, the Google Chat post and the email; nothing else
 * does. "http://", "www." and bare domains stay plain text, and so does any
 * other scheme ("javascript:", "data:" …).
 *
 * The link text is the address exactly as the publisher typed it, so a reader
 * always sees where a link goes; there is no separate label or button.
 *
 * Pure: `linkSegments` splits the text, and each message builder turns the
 * segments into its own markup (escaping the plain parts as it always has).
 */

/**
 * A piece of the text: plain, or a link whose `href` is the parsed address.
 *
 * @typedef {{ text: string, href?: string }} TextSegment
 */

/**
 * A candidate: "https://" (any case, as schemes are case-insensitive) up to
 * the first character that can't be part of an address or would break a
 * message's link markup: whitespace, control characters, `<`, `>`, `"`, `|`
 * and the backtick, plus curly quotes and full-width punctuation, which end
 * an address in prose that has no space after it ("…/DS-12。次"). The
 * lookbehind skips an "https://" in the middle of a word or of another
 * address (the "https://b.example" in "http://a.example/?next=https://b.example"
 * is not a link of its own).
 */
const CANDIDATE =
  /(?<![\p{L}\p{N}/.:?=&%#@-])https:\/\/[^\s<>"|`\p{Cc}“”‘’«»「」『』（）【】《》〈〉。，、；：！？]+/giu;

/** Punctuation that ends a sentence or a quote rather than an address. */
const TRAILING = new Set([
  ".",
  ",",
  ";",
  ":",
  "!",
  "?",
  "'",
  '"',
  "*",
  "_",
  "~",
  "”",
  "’",
  "»",
  "›",
  "。",
  "，",
  "；",
  "：",
  "！",
  "？",
  "、",
  "…",
]);

/** A closing bracket ends the address only when the address didn't open it. */
const CLOSERS = /** @type {Record<string, string>} */ ({ ")": "(", "]": "[", "}": "{" });

/** Longer candidates stay plain text (browsers handle ~2,000 characters reliably). */
const MAX_URL_CHARS = 2000;

/**
 * Split `text` into plain and link segments, keeping at most `maxChars`
 * characters of it. A link the limit would cut in two is left out whole
 * rather than shown (and possibly auto-linked by the app) half-written,
 * unless it starts the text: then its first `maxChars` characters stay, as
 * plain text, so the note never comes out empty.
 *
 * @param {unknown} text
 * @param {number} [maxChars]
 * @returns {TextSegment[]}
 */
export function linkSegments(text, maxChars = Infinity) {
  const source = typeof text === "string" ? text : "";
  let end = Math.max(0, Math.min(source.length, maxChars));
  /** @type {TextSegment[]} */
  const out = [];
  let pos = 0;
  for (const m of source.matchAll(CANDIDATE)) {
    const start = m.index ?? 0;
    if (start >= end) break;
    const typed = trimTrailing(m[0]);
    const href = toHref(typed);
    if (!href) continue;
    const stop = start + typed.length;
    if (stop > end) {
      if (start > 0) end = start;
      break;
    }
    if (start > pos) out.push({ text: source.slice(pos, start) });
    out.push({ text: typed, href });
    pos = stop;
  }
  if (end > pos) out.push({ text: source.slice(pos, end) });
  return out;
}

/**
 * The candidate without the punctuation that follows an address in prose:
 * "See https://x.example/a." links "https://x.example/a"; a ")" stays when
 * the address has its own "(" (Wikipedia-style paths).
 *
 * @param {string} candidate
 */
function trimTrailing(candidate) {
  let s = candidate;
  for (;;) {
    const last = s.slice(-1);
    if (TRAILING.has(last)) {
      s = s.slice(0, -1);
      continue;
    }
    const opener = CLOSERS[last];
    if (opener && count(s, last) > count(s, opener)) {
      s = s.slice(0, -1);
      continue;
    }
    return s;
  }
}

/**
 * @param {string} s
 * @param {string} ch
 */
function count(s, ch) {
  let n = 0;
  for (const c of s) if (c === ch) n++;
  return n;
}

/**
 * The address to open, or null when the text isn't a usable https address.
 * The parsed form (`URL.href`) is what goes into the link: it percent-encodes
 * anything that could break out of an attribute or a link's markup.
 *
 * @param {string} typed
 * @returns {string | null}
 */
function toHref(typed) {
  if (typed.length > MAX_URL_CHARS) return null;
  /** @type {URL} */
  let url;
  try {
    url = new URL(typed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!/[\p{L}\p{N}]/u.test(url.hostname)) return null;
  return url.href;
}

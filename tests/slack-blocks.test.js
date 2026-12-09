// @ts-check
import { describe, it, expect } from "vitest";
import {
  buildSlackBlocks,
  buildTestSlackBlocks,
  fallbackText,
  testFallbackText,
} from "../backend/lib/slack-blocks.js";

function findText(blocks, predicate) {
  for (const b of blocks) {
    const t = b?.text?.text;
    if (typeof t === "string" && predicate(t)) return t;
    if (Array.isArray(b?.fields)) {
      for (const f of b.fields) {
        if (typeof f?.text === "string" && predicate(f.text)) return f.text;
      }
    }
  }
  return null;
}

describe("slack-blocks", () => {
  it("renders the header with the file name", () => {
    const blocks = buildSlackBlocks({ file_name: "DS Core", file_key: "abc" }, "abc");
    expect(blocks[0]).toMatchObject({ type: "header" });
    expect(blocks[0].text.text).toMatch(/Library Published — DS Core/);
  });

  it("escapes <!channel> and other mentions in description", () => {
    const blocks = buildSlackBlocks(
      { file_name: "x", description: "<!channel> please review", file_key: "k" },
      "k",
    );
    const desc = findText(blocks, (t) => t.includes("Description"));
    expect(desc).toContain("&lt;!channel&gt;");
    expect(desc).not.toContain("<!channel>");
  });

  it("links https:// addresses in the description, and only those", () => {
    const blocks = buildSlackBlocks(
      {
        file_name: "x",
        file_key: "k",
        description:
          "Ticket https://jira.example.com/browse/DS-1?a=1&b=2. Old http://legacy.example, #general @here",
      },
      "k",
    );
    const section = blocks.find((b) => b?.text?.text?.startsWith("*Description:*"));
    // Slack's own auto-linking and mention parsing are off for the note.
    expect(section.text).toMatchObject({ type: "mrkdwn", verbatim: true });
    expect(section.text.text).toBe(
      "*Description:*\nTicket <https://jira.example.com/browse/DS-1?a=1&amp;b=2|https://jira.example.com/browse/DS-1?a=1&amp;b=2>. Old http://legacy.example, #general @here",
    );
  });

  it("leaves the description section as before when it has no address", () => {
    const blocks = buildSlackBlocks({ file_name: "x", file_key: "k", description: "a & b" }, "k");
    const section = blocks.find((b) => b?.text?.text?.startsWith("*Description:*"));
    expect(section.text.text).toBe("*Description:*\na &amp; b");
  });

  it("keeps a link-heavy description under Slack's 3000-character section limit", () => {
    const url = `https://jira.example.com/browse/${"A".repeat(60)}?x=1&y=2`;
    const description = Array.from({ length: 40 }, () => url)
      .join(" ")
      .slice(0, 1500);
    const blocks = buildSlackBlocks({ file_name: "x", file_key: "k", description }, "k");
    const text = blocks.find((b) => b?.text?.text?.startsWith("*Description:*")).text.text;
    expect(text.length).toBeLessThanOrEqual(2900);
    // Whole links only: every "<" opens a link that closes.
    expect(text.match(/</g)?.length).toBe(text.match(/>/g)?.length);
    expect(text.match(/<https:\/\//g)?.length).toBeGreaterThan(5);
  });

  it("keeps a long description of escaped characters under the section limit", () => {
    const blocks = buildSlackBlocks(
      { file_name: "x", file_key: "k", description: "&".repeat(1500) },
      "k",
    );
    const text = blocks.find((b) => b?.text?.text?.startsWith("*Description:*")).text.text;
    expect(text.length).toBeLessThanOrEqual(2900);
    expect(text).toMatch(/^\*Description:\*\n(&amp;)+$/);
  });

  it("escapes component names that contain Slack mention syntax", () => {
    const blocks = buildSlackBlocks(
      {
        file_name: "x",
        file_key: "k",
        created_components: [{ name: "<!here> Button" }, { name: "Card" }],
      },
      "k",
    );
    const section = findText(blocks, (t) => t.includes("Added"));
    expect(section).toContain("&lt;!here&gt;");
  });

  it("warns when no description provided", () => {
    const blocks = buildSlackBlocks({ file_name: "x", file_key: "k" }, "k");
    const warn = findText(blocks, (t) => t.includes("No description provided"));
    expect(warn).toBeTruthy();
  });

  it("truncates long item lists with a '…and N more' tail", () => {
    const created = Array.from({ length: 30 }, (_, i) => ({ name: `Comp${i}` }));
    const blocks = buildSlackBlocks(
      { file_name: "x", file_key: "k", created_components: created },
      "k",
    );
    const section = findText(blocks, (t) => t.includes("…and 10 more"));
    expect(section).toBeTruthy();
  });

  it("renders the publish time as a viewer-local <!date> token with a UTC fallback", () => {
    const blocks = buildSlackBlocks(
      { file_name: "x", file_key: "k", timestamp: "2026-07-30T14:15:00Z" },
      "k",
    );
    const when = findText(blocks, (t) => t.includes("*When:*"));
    // 2026-07-30T14:15:00Z → epoch 1785420900; fallback rendered in UTC.
    expect(when).toContain("<!date^1785420900^{date_short_pretty} at {time}|");
    expect(when).toContain("2:15 PM UTC>");
  });

  it("falls back to 'just now' when the timestamp is missing or invalid", () => {
    const none = buildSlackBlocks({ file_name: "x", file_key: "k" }, "k");
    expect(findText(none, (t) => t.includes("*When:*"))).toContain("just now");
    const bad = buildSlackBlocks({ file_name: "x", file_key: "k", timestamp: "not-a-date" }, "k");
    expect(findText(bad, (t) => t.includes("*When:*"))).toContain("just now");
  });

  it("fallbackText produces a non-empty string with publisher and file", () => {
    expect(fallbackText({ file_name: "DS", triggered_by: { handle: "@me" } })).toMatch(/@me .* DS/);
  });

  it("uses encodeURIComponent for the file-link URL", () => {
    const blocks = buildSlackBlocks(
      { file_name: "x", file_key: "weird key/path" },
      "weird key/path",
    );
    const ctx = blocks.find((b) => b.type === "context");
    expect(ctx.elements[0].text).toContain("weird%20key%2Fpath");
  });
});

describe("the test message", () => {
  it("says it is a test and that Library Pulse is connected, and links the file", () => {
    const blocks = buildTestSlackBlocks("DS Core", "abc DEF");
    expect(blocks[0]).toEqual({
      type: "header",
      text: {
        type: "plain_text",
        text: "✅ Test message: Library Pulse is connected",
        emoji: true,
      },
    });
    expect(blocks[1].text).toEqual({
      type: "mrkdwn",
      text: "This is a test message. Library Pulse is successfully connected: an update will be posted in this channel each time the Figma library *DS Core* is published.",
      verbatim: true,
    });
    expect(blocks[2].elements[0].text).toContain(
      "<https://www.figma.com/file/abc%20DEF|Open in Figma>",
    );
    expect(testFallbackText("DS Core")).toBe(
      "✅ Test message: Library Pulse is connected to DS Core",
    );
  });

  it("escapes the file name, so it can't ping or link", () => {
    const blocks = buildTestSlackBlocks("<!channel> & co", "k");
    expect(blocks[1].text.text).toContain("*&lt;!channel&gt; &amp; co*");
    expect(JSON.stringify(blocks)).not.toContain("<!channel>");
    expect(testFallbackText(null)).toBe("✅ Test message: Library Pulse is connected to Untitled");
  });
});

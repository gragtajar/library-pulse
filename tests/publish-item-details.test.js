// @ts-check
/**
 * Item details in the messages: thumbnails and links in Slack and Google
 * Chat, links only in email, a note under removed items in Slack and Chat,
 * and removed items never linked.
 */
import { describe, it, expect, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  return { default: createFakeSupabase() };
});

import { buildSlackBlocks } from "../backend/lib/slack-blocks.js";
import { buildChatCards, buildChatText } from "../backend/lib/gchat-message.js";
import { buildPublishEmail } from "../backend/lib/email-message.js";
import { assetId, REMOVED_NOTE } from "../backend/lib/asset-details.js";

const FILE = "abcDEF123456";
const LINK = `https://www.figma.com/design/${FILE}/DS?node-id=1-2`;
const THUMB = "https://s3-alpha.figma.com/thumb.png?X-Amz-Expires=604800&X-Amz-Signature=x";

const PAYLOAD = {
  file_key: FILE,
  file_name: "DS",
  timestamp: "2026-12-08T10:42:00Z",
  triggered_by: { id: "1", handle: "Maya" },
  description: "New buttons",
  created_components: [
    { key: "c1", name: "Button" },
    { key: "c2", name: "Toast" },
  ],
  modified_styles: [{ key: "s1", name: "Coral" }],
  deleted_components: [{ key: "c9", name: "Slider" }],
  created_variables: [{ key: "v1", name: "space/4" }],
};

/** @type {import("../backend/lib/asset-details.js").AssetIndex} */
const ASSETS = new Map([
  [assetId("component", "c1"), { link: LINK, thumbnail: THUMB }],
  [assetId("component", "c2"), { link: LINK.replace("1-2", "3-4") }],
  [assetId("style", "s1"), { thumbnail: THUMB }],
  // Even if details existed for a removed item, it must not be linked.
  [assetId("component", "c9"), { link: LINK.replace("1-2", "9-9"), thumbnail: THUMB }],
]);

const allText = (/** @type {any[]} */ blocks) => JSON.stringify(blocks);

describe("Slack", () => {
  it("shows thumbnails as section images and links component names", () => {
    const blocks = buildSlackBlocks(PAYLOAD, FILE, null, ASSETS);
    const withImage = blocks.filter((b) => b.accessory?.type === "image");
    expect(
      withImage.map((b) => [b.text.text, b.accessory.image_url, b.accessory.alt_text]),
    ).toEqual([
      [`• <${LINK}|Button>`, THUMB, "Button"],
      ["• Coral", THUMB, "Coral"],
    ]);
    expect(allText(blocks)).toContain(`<${LINK.replace("1-2", "3-4")}|Toast>`);
  });

  it("never links or pictures a removed item, and notes the removal", () => {
    const blocks = buildSlackBlocks(PAYLOAD, FILE, null, ASSETS);
    const text = allText(blocks);
    expect(text).toContain("• Slider");
    expect(text).not.toContain("9-9");
    expect(
      blocks.filter((b) => b.type === "context" && b.elements[0].text === REMOVED_NOTE),
    ).toHaveLength(1);
  });

  it("renders as before when there are no details", () => {
    const plain = buildSlackBlocks(PAYLOAD, FILE, null, null);
    expect(plain.some((b) => b.accessory)).toBe(false);
    expect(allText(plain)).toContain("• Button\\n• Toast");
  });

  it("stays within Slack's limits for a very large publish", () => {
    const many = (/** @type {string} */ p) =>
      Array.from({ length: 300 }, (_, i) => ({
        key: `${p}${i}`,
        name: `${p} item ${i} ${"x".repeat(60)}`,
      }));
    /** @type {import("../backend/lib/asset-details.js").AssetIndex} */
    const assets = new Map();
    for (let i = 0; i < 300; i++) {
      assets.set(assetId("component", `ca${i}`), {
        link: `https://www.figma.com/design/${FILE}/${"D".repeat(40)}?node-id=${i}-${i}`,
        thumbnail: THUMB,
      });
    }
    const big = {
      ...PAYLOAD,
      created_components: many("ca"),
      modified_components: many("cm"),
      deleted_components: many("cd"),
      created_styles: many("sa"),
      modified_styles: many("sm"),
      deleted_styles: many("sd"),
      created_variables: many("va"),
      modified_variables: many("vm"),
      deleted_variables: many("vd"),
    };
    const blocks = buildSlackBlocks(big, FILE, { text: "Note", mentions: [] }, assets);
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(blocks.filter((b) => b.accessory).length).toBeLessThanOrEqual(10);
    for (const b of blocks) {
      if (b.type === "section" && b.text) expect(b.text.text.length).toBeLessThanOrEqual(3000);
    }
  });

  it("keeps a | in a name from breaking the link", () => {
    const blocks = buildSlackBlocks(
      { file_key: FILE, created_components: [{ key: "c1", name: "Icon | Large" }] },
      FILE,
      null,
      new Map([[assetId("component", "c1"), { link: LINK }]]),
    );
    expect(allText(blocks)).toContain(`<${LINK}|Icon ∣ Large>`);
  });
});

describe("Google Chat", () => {
  it("links component names in the text and notes removals", () => {
    const text = buildChatText(PAYLOAD, FILE, { assets: ASSETS });
    expect(text).toContain(`- Added: <${LINK}|Button>, <${LINK.replace("1-2", "3-4")}|Toast>`);
    expect(text).toContain("- Modified: Coral");
    expect(text).toContain("- Removed: Slider");
    expect(text).toContain(REMOVED_NOTE);
    expect(text).not.toContain("9-9");
  });

  it("adds a preview card for items with a thumbnail, tappable when linked", () => {
    const cards = buildChatCards(PAYLOAD, ASSETS);
    expect(cards).toHaveLength(1);
    const widgets = cards[0]?.card.sections[0].widgets;
    expect(widgets).toEqual([
      {
        decoratedText: {
          startIcon: { iconUrl: THUMB, altText: "Button" },
          topLabel: "Component added",
          text: `<a href="${LINK}">Button</a>`,
          wrapText: true,
          onClick: { openLink: { url: LINK } },
        },
      },
      {
        decoratedText: {
          startIcon: { iconUrl: THUMB, altText: "Coral" },
          topLabel: "Style modified",
          text: "Coral",
          wrapText: true,
        },
      },
    ]);
  });

  it("escapes names in the card, and sends no card without thumbnails", () => {
    const cards = buildChatCards(
      { created_components: [{ key: "c1", name: '<b>"x"</b> & y' }] },
      new Map([[assetId("component", "c1"), { thumbnail: THUMB }]]),
    );
    expect(cards[0]?.card.sections[0].widgets[0].decoratedText.text).toBe(
      "&lt;b&gt;&quot;x&quot;&lt;/b&gt; &amp; y",
    );
    expect(
      buildChatCards(PAYLOAD, new Map([[assetId("component", "c2"), { link: LINK }]])),
    ).toEqual([]);
    expect(buildChatCards(PAYLOAD, null)).toEqual([]);
  });
});

describe("Email", () => {
  const mail = buildPublishEmail(PAYLOAD, FILE, {
    recipient: "ana@example.com",
    unsubscribeUrl: "https://library-pulse.vercel.app/api/email?action=unsubscribe&token=t",
    assets: ASSETS,
  });

  it("links component names, with no thumbnails and no removal note", () => {
    expect(mail.html).toContain(`<a href="${LINK.replace(/&/g, "&amp;")}"`);
    expect(mail.html).toContain(">Button</a>");
    expect(mail.html).not.toContain(THUMB.replace(/&/g, "&amp;"));
    expect(mail.html).not.toContain("<img");
    expect(mail.html).not.toContain("may affect");
    expect(mail.text).toContain(`    - Button: ${LINK}`);
    expect(mail.text).toContain("    - Coral\n");
  });

  it("never links a removed item", () => {
    expect(mail.html).not.toContain("9-9");
    expect(mail.text).toContain("    - Slider");
    expect(mail.text).not.toContain("9-9");
  });
});

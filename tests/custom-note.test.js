// @ts-check
import { describe, it, expect } from "vitest";
import { buildSlackBlocks, composeCustomNote } from "../backend/lib/slack-blocks.js";
import { composeChatNote, noteMentionsPeople } from "../backend/lib/gchat-message.js";
import { noteParts } from "../backend/lib/custom-note.js";
import { assertCustomMessage, assertMentionList } from "../backend/lib/validators.js";
import { ValidationError } from "../backend/lib/errors.js";

describe("composeCustomNote", () => {
  it("returns null for empty/missing text", () => {
    expect(composeCustomNote(null, [])).toBeNull();
    expect(composeCustomNote("", [])).toBeNull();
    expect(composeCustomNote("   ", [])).toBeNull();
  });

  it("substitutes a user mention label with the <@id> token", () => {
    const out = composeCustomNote("Heads up @Rajat Garg — new tokens shipped", [
      { id: "U012ABC3DE", type: "user", label: "Rajat Garg" },
    ]);
    expect(out).toBe("Heads up <@U012ABC3DE> — new tokens shipped");
  });

  it("substitutes a usergroup label with the <!subteam^id> token", () => {
    const out = composeCustomNote("FYI @design-team please review", [
      { id: "S0614TZR7", type: "usergroup", label: "design-team" },
    ]);
    expect(out).toBe("FYI <!subteam^S0614TZR7> please review");
  });

  it("escapes free text so typed mention syntax can never ping", () => {
    const out = composeCustomNote("<!channel> <@U999> hello", []);
    expect(out).toBe("&lt;!channel&gt; &lt;@U999&gt; hello");
  });

  it("matches longer labels first so overlapping names don't clobber", () => {
    const out = composeCustomNote("ping @design and @design-leads", [
      { id: "S1111AAAA", type: "usergroup", label: "design" },
      { id: "S2222BBBB", type: "usergroup", label: "design-leads" },
    ]);
    expect(out).toBe("ping <!subteam^S1111AAAA> and <!subteam^S2222BBBB>");
  });

  it("degrades gracefully when a label was edited out of the text", () => {
    const out = composeCustomNote("no mentions here", [
      { id: "U012ABC3DE", type: "user", label: "Rajat Garg" },
    ]);
    expect(out).toBe("no mentions here");
  });

  it("matches labels containing characters that escapeSlack rewrites", () => {
    const out = composeCustomNote("ask @R&D Team about it", [
      { id: "S0614TZR7", type: "usergroup", label: "R&D Team" },
    ]);
    expect(out).toBe("ask <!subteam^S0614TZR7> about it");
  });
});

describe("composeCustomNote — channels, @here/@channel and links", () => {
  const DESIGN = /** @type {const} */ ({ id: "C0DESIGN01", type: "channel", label: "design" });
  const HERE = /** @type {const} */ ({ id: "here", type: "special", label: "here" });
  const CHANNEL = /** @type {const} */ ({ id: "channel", type: "special", label: "channel" });

  it("turns a picked #channel into a channel link, and picked @here/@channel into pings", () => {
    expect(composeCustomNote("@here new tokens, see #design", [HERE, DESIGN])).toBe(
      "<!here> new tokens, see <#C0DESIGN01>",
    );
    expect(composeCustomNote("@channel please review", [CHANNEL])).toBe("<!channel> please review");
  });

  it("leaves a typed #name, @here or @everyone that wasn't picked as plain text", () => {
    expect(composeCustomNote("#design @here @everyone @channel", [])).toBe(
      "#design @here @everyone @channel",
    );
    // "@design" is not the channel's text ("#design" is).
    expect(composeCustomNote("@design", [DESIGN])).toBe("@design");
  });

  it("links https:// addresses only, with the address as typed", () => {
    expect(
      composeCustomNote(
        "Docs: https://x.example/a?b=1&c=2. Old: http://y.example www.z.example",
        [],
      ),
    ).toBe(
      "Docs: <https://x.example/a?b=1&amp;c=2|https://x.example/a?b=1&amp;c=2>. Old: http://y.example www.z.example",
    );
  });

  it("finds links only between mentions, so a picked mention inside an address wins", () => {
    expect(composeCustomNote("https://x.example/#design", [DESIGN])).toBe(
      "<https://x.example/|https://x.example/><#C0DESIGN01>",
    );
  });

  it("never sends a mention of a kind Slack doesn't have", () => {
    expect(
      composeCustomNote("@Asha and @all", [
        { id: "users/1", type: "gchat_user", label: "Asha" },
        { id: "users/all", type: "gchat_all", label: "all" },
      ]),
    ).toBe("@Asha and @all");
    expect(
      composeCustomNote("@everyone", [
        /** @type {any} */ ({ id: "everyone", type: "special", label: "everyone" }),
      ]),
    ).toBe("@everyone");
  });

  it("stays within the limit it is given, ending with …", () => {
    const amp = composeCustomNote("&".repeat(500), [], 100);
    expect(amp).toBe(`${"&amp;".repeat(19)}…`);
    expect(/** @type {string} */ (amp).length).toBeLessThanOrEqual(100);
    // A link or mention that doesn't fit is left out whole.
    const link = composeCustomNote(`See https://x.example/${"a".repeat(80)}`, [], 60);
    expect(link).toBe("See …");
    expect(composeCustomNote("short", [], 100)).toBe("short");
  });

  it("is posted in a verbatim section, so Slack adds no links or mentions of its own", () => {
    const blocks = buildSlackBlocks({ file_name: "DS", file_key: "k" }, "k", {
      text: "@here see #design and https://x.example",
      mentions: [HERE, DESIGN],
    });
    const note = blocks.find((b) => b?.text?.text?.startsWith("💬"));
    expect(note.text).toEqual({
      type: "mrkdwn",
      text: "💬 <!here> see <#C0DESIGN01> and <https://x.example/|https://x.example>",
      verbatim: true,
    });
  });
});

describe("composeChatNote", () => {
  const ASHA = /** @type {const} */ ({ id: "users/111", type: "gchat_user", label: "Asha Rao" });
  const ALL = /** @type {const} */ ({ id: "users/all", type: "gchat_all", label: "all" });

  it("mentions a picked person who is in the space, @all, and links https:// addresses", () => {
    expect(
      composeChatNote(
        "Hi @Asha Rao, @all: https://x.example/a",
        [ASHA, ALL],
        new Set(["users/111"]),
      ),
    ).toBe("Hi <users/111>, <users/all>: <https://x.example/a|https://x.example/a>");
  });

  it("keeps the name plain where the person isn't in the space, or nobody knows", () => {
    expect(composeChatNote("Hi @Asha Rao", [ASHA], new Set(["users/222"]))).toBe("Hi @Asha Rao");
    expect(composeChatNote("Hi @Asha Rao", [ASHA], null)).toBe("Hi @Asha Rao");
  });

  it("neutralises typed mention syntax, Slack mentions and unpicked @all", () => {
    expect(
      composeChatNote(
        "<users/all> @all @here #design",
        [
          { id: "here", type: "special", label: "here" },
          { id: "C0DESIGN01", type: "channel", label: "design" },
        ],
        null,
      ),
    ).toBe("‹users/all› @all @here #design");
  });

  it("returns null without a message, and says whether a person is mentioned", () => {
    expect(composeChatNote("  ", [ALL], null)).toBeNull();
    expect(noteMentionsPeople("Hi @Asha Rao", [ASHA])).toBe(true);
    expect(noteMentionsPeople("Hi @all", [ASHA, ALL])).toBe(false);
    expect(noteMentionsPeople(null, [ASHA])).toBe(false);
  });
});

describe("noteParts", () => {
  it("splits a message into mentions, links and plain text, trimmed", () => {
    expect(
      noteParts("  @PJ see https://x.example.  ", [{ id: "U0PJ00001", type: "user", label: "PJ" }]),
    ).toEqual([
      { text: "@PJ", mention: { id: "U0PJ00001", type: "user", label: "PJ" } },
      { text: " see " },
      { text: "https://x.example", href: "https://x.example/" },
      { text: "." },
    ]);
    expect(noteParts("", [])).toBeNull();
  });
});

describe("buildSlackBlocks with a custom note", () => {
  const payload = { file_name: "DS", file_key: "k" };

  it("inserts the note section before the first divider", () => {
    const blocks = buildSlackBlocks(payload, "k", {
      text: "Ship it @design-team",
      mentions: [{ id: "S0614TZR7", type: "usergroup", label: "design-team" }],
    });
    const idx = blocks.findIndex((b) => b?.text?.text?.includes("<!subteam^S0614TZR7>"));
    const firstDivider = blocks.findIndex((b) => b.type === "divider");
    expect(idx).toBeGreaterThan(-1);
    expect(idx).toBeLessThan(firstDivider);
    expect(blocks[idx].text.text).toContain("💬 ");
  });

  it("emits no note block when custom is absent (backward compatible)", () => {
    const withNull = buildSlackBlocks(payload, "k", null);
    const without = buildSlackBlocks(payload, "k");
    expect(withNull.some((b) => b?.text?.text?.startsWith("💬"))).toBe(false);
    expect(without.length).toBe(withNull.length);
  });
});

describe("assertCustomMessage", () => {
  it("returns trimmed text and null for empty", () => {
    expect(assertCustomMessage("  hello  ")).toBe("hello");
    expect(assertCustomMessage("")).toBeNull();
    expect(assertCustomMessage(null)).toBeNull();
    expect(assertCustomMessage("   ")).toBeNull();
  });

  it("rejects non-strings and over-long messages", () => {
    expect(() => assertCustomMessage(42)).toThrow(ValidationError);
    expect(() => assertCustomMessage("x".repeat(501))).toThrow(ValidationError);
    expect(assertCustomMessage("x".repeat(500))).toHaveLength(500);
  });
});

describe("assertMentionList — per destination", () => {
  const SLACK_ALL = [
    { id: "U012ABC3DE", type: "user", label: "Rajat" },
    { id: "S0614TZR7", type: "usergroup", label: "design-team" },
    { id: "C0DESIGN01", type: "channel", label: "design" },
    { id: "G0PRIVATE1", type: "channel", label: "secret" },
    { id: "here", type: "special", label: "here" },
    { id: "channel", type: "special", label: "channel" },
  ];
  const CHAT_ALL = [
    { id: "users/123456789012345678901", type: "gchat_user", label: "Asha Rao" },
    { id: "users/all", type: "gchat_all", label: "all" },
  ];

  it("accepts Slack's kinds for Slack and Chat's for Google Chat", () => {
    expect(assertMentionList(SLACK_ALL, "slack")).toEqual(SLACK_ALL);
    expect(assertMentionList(CHAT_ALL, "gchat")).toEqual(CHAT_ALL);
  });

  it("drops another destination's kinds, and every mention of an email config", () => {
    expect(assertMentionList([...SLACK_ALL, ...CHAT_ALL], "gchat")).toEqual(CHAT_ALL);
    expect(assertMentionList([...SLACK_ALL, ...CHAT_ALL], "slack")).toEqual(SLACK_ALL);
    expect(assertMentionList([...SLACK_ALL, ...CHAT_ALL], "email")).toEqual([]);
  });

  it("refuses unknown kinds, bad ids, and special mentions under another label", () => {
    const bad = [
      { id: "everyone", type: "special", label: "everyone" },
      { id: "here", type: "special", label: "everyone" },
      { id: "D0DIRECT01", type: "channel", label: "dm" },
      { id: "C0X", type: "channel", label: "short" },
      { id: "users/abc", type: "gchat_user", label: "x" },
      { id: "users/all", type: "gchat_all", label: "everyone" },
      { id: "U012ABC3DE", type: "admin", label: "x" },
    ];
    for (const entry of bad) {
      const dest = String(entry.type).startsWith("gchat") ? "gchat" : "slack";
      expect(() => assertMentionList([entry], dest), JSON.stringify(entry)).toThrow(
        ValidationError,
      );
    }
    // An unknown kind is refused whatever the destination.
    expect(() => assertMentionList([{ id: "x", type: "admin", label: "x" }], "email")).toThrow(
      ValidationError,
    );
  });
});

describe("assertMentionList", () => {
  it("accepts well-formed user and usergroup mentions", () => {
    const out = assertMentionList([
      { id: "U012ABC3DE", type: "user", label: "Rajat" },
      { id: "W012ABC3DE", type: "user", label: "Enterprise W id" },
      { id: "S0614TZR7", type: "usergroup", label: "design-team" },
    ]);
    expect(out).toHaveLength(3);
  });

  it("normalizes null/undefined to []", () => {
    expect(assertMentionList(null)).toEqual([]);
    expect(assertMentionList(undefined)).toEqual([]);
  });

  it("rejects bad ids, bad types, and missing labels", () => {
    expect(() => assertMentionList([{ id: "X123", type: "user", label: "a" }])).toThrow(
      ValidationError,
    );
    expect(() => assertMentionList([{ id: "U012ABC3DE", type: "channel", label: "a" }])).toThrow(
      ValidationError,
    );
    // usergroup id used for a user mention (and vice versa) must fail.
    expect(() => assertMentionList([{ id: "S0614TZR7", type: "user", label: "a" }])).toThrow(
      ValidationError,
    );
    expect(() => assertMentionList([{ id: "U012ABC3DE", type: "usergroup", label: "a" }])).toThrow(
      ValidationError,
    );
    expect(() => assertMentionList([{ id: "U012ABC3DE", type: "user", label: "" }])).toThrow(
      ValidationError,
    );
  });

  it("caps the list size", () => {
    const many = Array.from({ length: 21 }, (_, i) => ({
      id: `U01234567${i % 10}`,
      type: "user",
      label: `u${i}`,
    }));
    expect(() => assertMentionList(many)).toThrow(ValidationError);
  });
});

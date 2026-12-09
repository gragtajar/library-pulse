// @ts-check
import { describe, it, expect } from "vitest";
import { linkSegments } from "../backend/lib/links.js";

/** @param {ReturnType<typeof linkSegments>} parts */
const links = (parts) => parts.filter((p) => p.href).map((p) => [p.text, p.href]);
/** @param {ReturnType<typeof linkSegments>} parts */
const joined = (parts) => parts.map((p) => p.text).join("");

describe("linkSegments", () => {
  it("links an https:// address and keeps the text around it", () => {
    const parts = linkSegments("Ticket: https://jira.example.com/browse/DS-123 please review");
    expect(parts).toEqual([
      { text: "Ticket: " },
      {
        text: "https://jira.example.com/browse/DS-123",
        href: "https://jira.example.com/browse/DS-123",
      },
      { text: " please review" },
    ]);
  });

  it("links nothing but https://", () => {
    const text =
      "http://insecure.example www.example.com example.com ftp://f.example javascript:alert(1) data:text/html,x mailto:a@b.example";
    expect(linkSegments(text)).toEqual([{ text }]);
  });

  it("never changes the text, only marks the links in it", () => {
    const text =
      "A (https://a.example/x), B “https://b.example/y”. Done!\nNext line https://c.example";
    expect(joined(linkSegments(text))).toBe(text);
  });

  it("leaves trailing punctuation out of the address, as GitHub's autolinks do", () => {
    expect(links(linkSegments("See https://a.example/x. Or https://b.example/y, ok?"))).toEqual([
      ["https://a.example/x", "https://a.example/x"],
      ["https://b.example/y", "https://b.example/y"],
    ]);
    expect(links(linkSegments("Done (https://a.example/x)!"))).toEqual([
      ["https://a.example/x", "https://a.example/x"],
    ]);
    expect(links(linkSegments("*https://a.example/b* _https://a.example/c_"))).toEqual([
      ["https://a.example/b", "https://a.example/b"],
      ["https://a.example/c", "https://a.example/c"],
    ]);
  });

  it("keeps a closing bracket the address itself opened", () => {
    expect(links(linkSegments("(https://en.wikipedia.org/wiki/Foo_(bar))"))).toEqual([
      ["https://en.wikipedia.org/wiki/Foo_(bar)", "https://en.wikipedia.org/wiki/Foo_(bar)"],
    ]);
  });

  it("ends an address at curly quotes and full-width punctuation", () => {
    expect(links(linkSegments("“https://q.example/x”and"))).toEqual([
      ["https://q.example/x", "https://q.example/x"],
    ]);
    const parts = linkSegments("詳細は https://例え.jp/パス。次へ");
    expect(links(parts)).toEqual([
      ["https://例え.jp/パス", "https://xn--r8jz45g.jp/%E3%83%91%E3%82%B9"],
    ]);
    expect(joined(parts)).toBe("詳細は https://例え.jp/パス。次へ");
  });

  it("doesn't link an https:// inside a word or another address", () => {
    expect(links(linkSegments("http://a.example/?next=https://b.example"))).toEqual([]);
    expect(links(linkSegments("xhttps://b.example"))).toEqual([]);
  });

  it("accepts the scheme in any case and links the parsed address", () => {
    expect(links(linkSegments("HTTPS://Docs.Example/Path?q=1&r=2#top"))).toEqual([
      ["HTTPS://Docs.Example/Path?q=1&r=2#top", "https://docs.example/Path?q=1&r=2#top"],
    ]);
  });

  it("stops at characters that would break a message's link markup", () => {
    const parts = linkSegments('<https://evil.example|here> "https://q.example/a"`');
    expect(links(parts)).toEqual([
      ["https://evil.example", "https://evil.example/"],
      ["https://q.example/a", "https://q.example/a"],
    ]);
    for (const [, href] of links(parts)) expect(href).not.toMatch(/[\s<>"|`]/);
  });

  it("skips text that isn't a usable address", () => {
    const text = "https:// and https://. and https://-- and https://%zz";
    expect(links(linkSegments(text))).toEqual([]);
    expect(joined(linkSegments(text))).toBe(text);
  });

  it("leaves very long addresses as plain text", () => {
    const long = `https://a.example/${"x".repeat(2100)}`;
    expect(links(linkSegments(long))).toEqual([]);
  });

  it("cuts at maxChars, before a link the limit would split", () => {
    const text = "abc https://long.example/xyz tail";
    expect(linkSegments(text, 10)).toEqual([{ text: "abc " }]);
    expect(linkSegments(text, 30)).toEqual([
      { text: "abc " },
      { text: "https://long.example/xyz", href: "https://long.example/xyz" },
      { text: " t" },
    ]);
    expect(linkSegments("no links here", 5)).toEqual([{ text: "no li" }]);
  });

  it("keeps the start of an address the limit splits when nothing comes before it", () => {
    expect(linkSegments("https://long.example/xyz", 10)).toEqual([{ text: "https://lo" }]);
  });

  it("handles empty and non-string input", () => {
    expect(linkSegments("")).toEqual([]);
    expect(linkSegments(undefined)).toEqual([]);
    expect(linkSegments(42)).toEqual([]);
  });
});

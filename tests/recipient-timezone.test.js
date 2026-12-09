// @ts-check
/**
 * Each email recipient's own time zone: captured by the confirmation page,
 * stored on their entry, used for their emails, and never sent to the
 * plugin. Google Chat posts add the UTC time after the saved zone.
 */
import { createHash } from "node:crypto";
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.PUBLIC_URL = "https://library-pulse.vercel.app";
  return {
    db: /** @type {import("./helpers/fake-supabase.js").FakeSupabase} */ (
      /** @type {unknown} */ (null)
    ),
    sendEmail: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
  };
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  h.db = createFakeSupabase();
  return { default: h.db };
});
vi.mock("../backend/lib/email-send.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/email-send.js")} */ (
    await importOriginal()
  );
  h.sendEmail = vi.fn(async () => ({ messageId: "m-1" }));
  return { ...actual, sendEmail: h.sendEmail };
});

import emailHandler from "../backend/api/email.js";
import configHandler from "../backend/api/config.js";
import { mintEmailToken } from "../backend/lib/email-tokens.js";
import { mintSession } from "../backend/lib/session.js";
import { TIMEZONE_SCRIPT } from "../backend/lib/email-pages.js";
import {
  mergeRecipients,
  normalizeRecipientList,
  recipientsForClient,
  setRecipientTimezone,
} from "../backend/lib/email-recipients.js";
import { sendPublishEmails } from "../backend/lib/email-delivery.js";
import { buildChatText, withUtc } from "../backend/lib/gchat-message.js";
import { createFakeResponse } from "./helpers/fake-supabase.js";

const NOW = "2026-12-01T10:00:00.000Z";
const ID = "6f1c1b4e-6d0b-4a2e-9d1c-0b1c2d3e4f50";
const FILE = "abcDEF123456";
const SETTER = "111111111";

function seed() {
  h.db.reset({
    configurations: [
      {
        id: ID,
        figma_file_key: FILE,
        figma_file_name: "DS Core",
        created_by: SETTER,
        figma_user_id: SETTER,
        is_active: true,
        destination: "email",
        email_timezone: "America/New_York",
        email_recipients: [
          {
            email: "ana@example.com",
            status: "confirmed",
            added_at: NOW,
            confirmed_at: NOW,
            timezone: "Asia/Kolkata",
          },
          { email: "ben@example.com", status: "confirmed", added_at: NOW, confirmed_at: NOW },
          { email: "cho@example.com", status: "pending", added_at: NOW, confirmed_at: null },
        ],
      },
    ],
    notification_log: [],
  });
}
beforeEach(() => {
  seed();
  h.sendEmail.mockClear();
});

const entry = (/** @type {string} */ email) => {
  /** @type {any[]} */
  const list = (h.db.tables.configurations ?? [])[0]?.email_recipients ?? [];
  return list.find((r) => r.email === email);
};

/**
 * @param {{ method: string, token: string, body?: unknown }} o
 */
async function confirmCall({ method, token, body }) {
  const res = createFakeResponse();
  await emailHandler(
    { method, url: "/api/email", headers: {}, query: { action: "confirm", token }, body },
    res,
  );
  return res;
}

describe("the confirmation page", () => {
  it("asks the browser for its time zone, with a CSP that allows only that script", async () => {
    const token = mintEmailToken("confirm", ID, "cho@example.com");
    const res = await confirmCall({ method: "GET", token });
    expect(res.body).toContain('<input type="hidden" name="tz" id="tz" value="">');
    expect(res.body).toContain(`<script>${TIMEZONE_SCRIPT}</script>`);
    const hash = createHash("sha256").update(TIMEZONE_SCRIPT).digest("base64");
    const csp = res.headers["content-security-policy"];
    expect(csp).toContain(`script-src 'sha256-${hash}'`);
    expect(csp).toContain("default-src 'none'");
    expect(entry("cho@example.com").status).toBe("pending"); // GET still changes nothing
  });

  it("allows no script on the other pages", async () => {
    const token = mintEmailToken("unsubscribe", ID, "ana@example.com");
    const res = createFakeResponse();
    await emailHandler(
      {
        method: "GET",
        url: "/api/email",
        headers: {},
        query: { action: "unsubscribe", token },
        body: undefined,
      },
      res,
    );
    expect(res.headers["content-security-policy"]).not.toContain("script-src");
    expect(res.body).not.toContain("<script>");
  });
});

describe("confirming stores the reported time zone", () => {
  it("from a parsed form body", async () => {
    const token = mintEmailToken("confirm", ID, "cho@example.com");
    const res = await confirmCall({ method: "POST", token, body: { tz: "Europe/Berlin" } });
    expect(res.statusCode).toBe(200);
    expect(entry("cho@example.com")).toMatchObject({
      status: "confirmed",
      timezone: "Europe/Berlin",
    });
  });

  it("from a raw form body", async () => {
    const token = mintEmailToken("confirm", ID, "cho@example.com");
    await confirmCall({ method: "POST", token, body: "tz=Australia%2FSydney" });
    expect(entry("cho@example.com")).toMatchObject({
      status: "confirmed",
      timezone: "Australia/Sydney",
    });
  });

  it("confirms without one when it's missing or not a real zone", async () => {
    for (const body of [
      undefined,
      {},
      { tz: "" },
      { tz: "Mars/Olympus_Mons" },
      { tz: "<b>x</b>" },
    ]) {
      seed();
      const token = mintEmailToken("confirm", ID, "cho@example.com");
      const res = await confirmCall({ method: "POST", token, body });
      expect(res.statusCode).toBe(200);
      expect(entry("cho@example.com").status).toBe("confirmed");
      expect(entry("cho@example.com")).not.toHaveProperty("timezone");
    }
  });
});

describe("the recipient list keeps it", () => {
  it("through normalising and re-saving, and drops anything that isn't a zone name", () => {
    const list = normalizeRecipientList([
      {
        email: "a@x.com",
        status: "confirmed",
        added_at: NOW,
        confirmed_at: NOW,
        timezone: "Asia/Tokyo",
      },
      {
        email: "b@x.com",
        status: "confirmed",
        added_at: NOW,
        confirmed_at: NOW,
        timezone: "<script>",
      },
    ]);
    expect(list[0]?.timezone).toBe("Asia/Tokyo");
    expect(list[1]).not.toHaveProperty("timezone");
    const { recipients } = mergeRecipients(list, ["a@x.com", "c@x.com"], NOW);
    expect(recipients[0]?.timezone).toBe("Asia/Tokyo");
    expect(setRecipientTimezone(list, "nobody@x.com", "UTC")).toBeNull();
  });

  it("but never sends it to the plugin", () => {
    const stripped = /** @type {any[]} */ (
      recipientsForClient([{ email: "a@x.com", status: "confirmed", timezone: "Asia/Tokyo" }])
    );
    expect(stripped).toEqual([{ email: "a@x.com", status: "confirmed" }]);
    expect(recipientsForClient(null)).toBeNull();
  });

  it("is absent from what the config API returns", async () => {
    const res = createFakeResponse();
    await configHandler(
      {
        method: "GET",
        url: `/api/config?fileKey=${FILE}`,
        headers: { authorization: `Bearer ${mintSession(SETTER)}`, origin: "null" },
        query: { fileKey: FILE },
        body: undefined,
      },
      res,
    );
    expect(res.statusCode).toBe(200);
    const recipients = /** @type {any} */ (res.body).config.email_recipients;
    expect(recipients.map((/** @type {any} */ r) => r.email)).toEqual([
      "ana@example.com",
      "ben@example.com",
      "cho@example.com",
    ]);
    expect(JSON.stringify(res.body)).not.toContain("Asia/Kolkata");
    expect(/** @type {any} */ (res.body).config.email_timezone).toBe("America/New_York");
  });
});

describe("emails use it", () => {
  it("each recipient's own zone, else the zone saved with the list", async () => {
    const config = /** @type {any} */ ((h.db.tables.configurations ?? [])[0]);
    const r = await sendPublishEmails({
      config,
      payload: {
        file_key: FILE,
        file_name: "DS Core",
        timestamp: "2026-12-08T15:42:00Z",
        triggered_by: { handle: "Maya" },
      },
      fileKey: FILE,
      eventKey: "ev-tz",
    });
    expect(r.sent).toBe(2);
    const byTo = Object.fromEntries(h.sendEmail.mock.calls.map((c) => [c[0].to, c[0].text]));
    expect(byTo["ana@example.com"]).toContain("When: 8 Dec 2026, 21:12 Asia/Kolkata (GMT+5:30)");
    expect(byTo["ben@example.com"]).toContain("When: 8 Dec 2026, 10:42 America/New_York (GMT-5)");
  });
});

describe("Google Chat adds UTC", () => {
  it("after the saved zone's time", () => {
    const text = buildChatText(
      {
        file_key: FILE,
        file_name: "DS Core",
        timestamp: "2026-12-08T15:42:00Z",
        triggered_by: { handle: "Maya" },
      },
      FILE,
      { timezone: "America/New_York" },
    );
    expect(text).toContain(
      "Published by *Maya* · 8 Dec 2026, 10:42 America/New_York (GMT-5) · 8 Dec 2026, 15:42 UTC",
    );
  });

  it("but not when the saved zone is UTC, or the time is unknown", () => {
    expect(withUtc("2026-12-08T15:42:00Z", "UTC")).toBe("8 Dec 2026, 15:42 UTC");
    expect(withUtc("2026-12-08T15:42:00Z", "Etc/UTC")).toBe("8 Dec 2026, 15:42 Etc/UTC");
    expect(withUtc("2026-12-08T15:42:00Z", null)).toBe("8 Dec 2026, 15:42 UTC");
    expect(withUtc(undefined, "Asia/Kolkata")).toBe("just now");
  });
});

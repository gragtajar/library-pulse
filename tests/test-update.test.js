// @ts-check
/**
 * The dashboard's "Send test update" (PUT /api/config { sendTestUpdate: true },
 * lib/test-update.js): where it goes for each destination, when it's refused,
 * the daily limit, what it logs, and how it sets the delivery status.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.PUBLIC_URL = "https://library-pulse.vercel.app";
  return {
    db: /** @type {import("./helpers/fake-supabase.js").FakeSupabase} */ (
      /** @type {unknown} */ (null)
    ),
    sendEmail: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    assertFileAccess: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    postMessage: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    getAppAccessToken: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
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
vi.mock("../backend/lib/figma-access.js", () => {
  h.assertFileAccess = vi.fn(async () => undefined);
  return {
    assertFileAccess: h.assertFileAccess,
    getFigmaAccessToken: vi.fn(async () => ({ token: "figma-access" })),
  };
});
vi.mock("../backend/lib/google-chat.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/google-chat.js")} */ (
    await importOriginal()
  );
  h.postMessage = vi.fn(async () => ({ name: "spaces/x/messages/1" }));
  return { ...actual, postMessage: h.postMessage };
});
vi.mock("../backend/lib/google-app-auth.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/google-app-auth.js")} */ (
    await importOriginal()
  );
  h.getAppAccessToken = vi.fn(async () => "app-token");
  return { ...actual, getAppAccessToken: h.getAppAccessToken };
});

import handler from "../backend/api/config.js";
import { EmailSendError } from "../backend/lib/email-send.js";
import { encrypt } from "../backend/lib/encryption.js";
import { ChatApiError } from "../backend/lib/google-chat.js";
import { mintSession } from "../backend/lib/session.js";
import { TEST_UPDATES_PER_DAY } from "../backend/lib/test-update.js";
import { TEST_UPDATE_EVENT } from "../backend/lib/idempotency.js";
import { createFakeResponse } from "./helpers/fake-supabase.js";

const FILE = "abcDEF123456";
const OWNER = "111111111";
const EDITOR = "222222222";
const ID = "6f1c1b4e-6d0b-4a2e-9d1c-0b1c2d3e4f50";
const NOW = "2026-12-09T10:00:00.000Z";

/** @type {import("vitest").Mock} */
let slackFetch;

/**
 * @param {Record<string, unknown>} body
 * @param {string} [as]
 */
async function put(body, as = OWNER) {
  const res = createFakeResponse();
  await handler(
    {
      method: "PUT",
      url: "/api/config",
      headers: { authorization: `Bearer ${mintSession(as)}` },
      query: {},
      body,
    },
    res,
  );
  return res;
}

/** @param {Record<string, unknown>} over */
function seed(over) {
  h.db.tables.configurations = [
    {
      id: ID,
      figma_user_id: OWNER,
      created_by: OWNER,
      figma_file_key: FILE,
      figma_file_name: "DS Core",
      is_active: true,
      delivery_status: "ok",
      last_delivery_error: null,
      custom_message: null,
      custom_mentions: [],
      ...over,
    },
  ];
}

const SLACK = () => ({
  destination: "slack",
  slack_team_id: "T0123",
  slack_installations: { bot_token_enc: encrypt("xoxb-test-token"), slack_team_name: "Acme" },
  channels: [
    { id: "C0123456", name: "#design" },
    { id: "C0ABCDEF", name: "#eng" },
  ],
});
const EMAIL = {
  destination: "email",
  slack_team_id: null,
  channels: [],
  email_timezone: "Asia/Kolkata",
  email_recipients: [
    {
      email: "ana@example.com",
      status: "confirmed",
      added_at: NOW,
      confirmed_at: NOW,
      timezone: "Europe/Paris",
    },
    { email: "ben@example.com", status: "confirmed", added_at: NOW, confirmed_at: NOW },
    { email: "cho@example.com", status: "pending", added_at: NOW, confirmed_at: null },
    { email: "dee@example.com", status: "unsubscribed", added_at: NOW, confirmed_at: null },
    { email: "eve@example.com", status: "bounced", added_at: NOW, confirmed_at: NOW },
  ],
};
const GCHAT = {
  destination: "gchat",
  slack_team_id: null,
  channels: [],
  gchat_timezone: "Europe/London",
  gchat_spaces: [
    { name: "spaces/AAA", display_name: "Design" },
    { name: "spaces/BBB", display_name: "Ops" },
    { name: "spaces/CCC", display_name: "Muted" },
  ],
};

const log = () => h.db.tables.notification_log ?? [];
const config = () => (h.db.tables.configurations ?? [])[0] ?? {};
/** A delivered test run, `hoursAgo` in the past. */
const pastRun = (/** @type {string} */ key, /** @type {number} */ hoursAgo, status = "sent") => ({
  id: `log-${key}`,
  configuration_id: ID,
  figma_file_key: FILE,
  event_type: TEST_UPDATE_EVENT,
  event_key: key,
  slack_channel_id: "C0123456",
  status,
  created_at: new Date(Date.now() - hoursAgo * 3600_000).toISOString(),
});

beforeEach(() => {
  h.db.reset({
    configurations: [],
    notification_log: [],
    gchat_spaces: [
      { space_name: "spaces/AAA", app_member: true, muted: false },
      { space_name: "spaces/BBB", app_member: true, muted: false },
      { space_name: "spaces/CCC", app_member: true, muted: true },
    ],
  });
  h.sendEmail.mockReset();
  h.sendEmail.mockImplementation(async () => ({ messageId: "m-1" }));
  h.assertFileAccess.mockReset();
  h.assertFileAccess.mockImplementation(async () => undefined);
  h.postMessage.mockReset();
  h.postMessage.mockImplementation(async () => ({ name: "spaces/x/messages/1" }));
  h.getAppAccessToken.mockReset();
  h.getAppAccessToken.mockImplementation(async () => "app-token");
  slackFetch = vi.fn(async () => ({ json: async () => ({ ok: true, ts: "1.0" }) }));
  vi.stubGlobal("fetch", slackFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Send test update — Slack", () => {
  it("posts the test message to every chosen channel and logs each post", async () => {
    seed(SLACK());
    const res = await put({ fileKey: FILE, sendTestUpdate: true });

    expect(res.statusCode).toBe(200);
    expect(res.body.testUpdate).toEqual({ sent: 2, failed: 0, skipped: 0, total: 2, errors: [] });
    expect(slackFetch).toHaveBeenCalledTimes(2);
    const posts = slackFetch.mock.calls.map((c) => JSON.parse(c[1].body));
    expect(posts.map((p) => p.channel).sort()).toEqual(["C0123456", "C0ABCDEF"]);
    expect(slackFetch.mock.calls[0][1].headers.Authorization).toBe("Bearer xoxb-test-token");
    const message = JSON.stringify(posts[0].blocks);
    expect(message).toContain("Test message: Library Pulse is connected");
    expect(message).toContain("This is a test message. Library Pulse is successfully connected");
    expect(posts[0].text).toBe("✅ Test message: Library Pulse is connected to DS Core");

    expect(log()).toHaveLength(2);
    for (const row of log()) {
      expect(row).toMatchObject({
        configuration_id: ID,
        event_type: TEST_UPDATE_EVENT,
        status: "sent",
        error_message: null,
      });
      expect(row.event_key).toMatch(/^test:[0-9a-f-]{36}$/);
    }
    // Both posts belong to the same press.
    expect(new Set(log().map((r) => r.event_key)).size).toBe(1);
    expect(res.body).toMatchObject({ id: ID, isOwner: true });
  });

  it("sets the status like an update: a failing channel shows, a revoked token asks to reconnect", async () => {
    seed(SLACK());
    slackFetch.mockImplementation(async (_url, init) => {
      const { channel } = JSON.parse(init.body);
      return {
        json: async () =>
          channel === "C0123456" ? { ok: true } : { ok: false, error: "channel_not_found" },
      };
    });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.testUpdate).toMatchObject({
      sent: 1,
      failed: 1,
      errors: ["channel_not_found"],
    });
    expect(config()).toMatchObject({
      delivery_status: "send_failing",
      last_delivery_error: "channel_not_found",
    });
    expect(res.body.delivery_status).toBe("send_failing");

    slackFetch.mockImplementation(async () => ({
      json: async () => ({ ok: false, error: "token_revoked" }),
    }));
    await put({ fileKey: FILE, sendTestUpdate: true });
    expect(config().delivery_status).toBe("slack_revoked");
  });

  it("clears 'Deliveries failing' once a test reaches every channel", async () => {
    seed({ ...SLACK(), delivery_status: "send_failing", last_delivery_error: "channel_not_found" });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.testUpdate.sent).toBe(2);
    expect(config()).toMatchObject({ delivery_status: "ok", last_delivery_error: null });
  });

  it("asks to add Library Pulse to Slack again when the installation is gone", async () => {
    seed({ ...SLACK(), slack_installations: null });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(slackFetch).not.toHaveBeenCalled();
    expect(res.body.testUpdate).toMatchObject({ sent: 0, failed: 2, errors: ["invalid_auth"] });
    expect(config().delivery_status).toBe("slack_revoked");
  });

  it("fails without touching the config when the stored token can't be decrypted", async () => {
    seed({ ...SLACK(), slack_installations: { bot_token_enc: "not-a-token" } });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.statusCode).toBe(502);
    expect(slackFetch).not.toHaveBeenCalled();
    expect(config().delivery_status).toBe("ok");
    expect(log()).toHaveLength(0);
  });
});

describe("Send test update — email", () => {
  it("emails the confirmed addresses only, with the unsubscribe link and a 'test' tag", async () => {
    seed(EMAIL);
    const res = await put({ fileKey: FILE, sendTestUpdate: true });

    expect(res.statusCode).toBe(200);
    expect(res.body.testUpdate).toEqual({ sent: 2, failed: 0, skipped: 0, total: 2, errors: [] });
    const mails = h.sendEmail.mock.calls.map((c) => c[0]);
    expect(mails.map((m) => m.to).sort()).toEqual(["ana@example.com", "ben@example.com"]);
    for (const m of mails) {
      expect(m.subject).toBe("Test message: Library Pulse is connected to DS Core");
      expect(m.text).toContain("This is a test message. Library Pulse is successfully connected");
      expect(m.html).toContain("Library Pulse is connected");
      expect(m.unsubscribeUrl).toMatch(
        /^https:\/\/library-pulse\.vercel\.app\/api\/email\?action=unsubscribe&token=/,
      );
      expect(m.text).toContain(m.unsubscribeUrl);
      expect(m.tags).toEqual({ config_id: ID, kind: "test" });
    }
    expect(
      log()
        .map((r) => [r.recipient, r.event_type, r.status])
        .sort(),
    ).toEqual([
      ["ana@example.com", TEST_UPDATE_EVENT, "sent"],
      ["ben@example.com", TEST_UPDATE_EVENT, "sent"],
    ]);
    // A recipient's own time zone is used for their emails, never sent to the plugin.
    expect(res.body.email_recipients).toHaveLength(5);
    for (const r of res.body.email_recipients) expect(r).not.toHaveProperty("timezone");
  });

  it("is refused while nobody has confirmed", async () => {
    seed({
      ...EMAIL,
      email_recipients: EMAIL.email_recipients.filter((r) => r.status !== "confirmed"),
    });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("test_update_no_targets");
    expect(h.sendEmail).not.toHaveBeenCalled();
  });

  it("reports a failed send and flags the config", async () => {
    seed(EMAIL);
    h.sendEmail.mockImplementation(async (/** @type {any} */ m) => {
      if (m.to === "ben@example.com") throw new EmailSendError("MessageRejected");
      return { messageId: "m-1" };
    });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.testUpdate).toMatchObject({ sent: 1, failed: 1, errors: ["MessageRejected"] });
    expect(config()).toMatchObject({
      delivery_status: "send_failing",
      last_delivery_error: "MessageRejected",
    });
  });
});

describe("Send test update — Google Chat", () => {
  it("posts in each space that still wants updates, as the app", async () => {
    seed(GCHAT);
    const res = await put({ fileKey: FILE, sendTestUpdate: true });

    expect(res.statusCode).toBe(200);
    expect(res.body.testUpdate).toEqual({ sent: 2, failed: 0, skipped: 1, total: 3, errors: [] });
    expect(h.postMessage.mock.calls.map((c) => c[1]).sort()).toEqual(["spaces/AAA", "spaces/BBB"]);
    const [token, , message, key] = h.postMessage.mock.calls[0];
    expect(token).toBe("app-token");
    expect(message.text).toContain("*✅ Test message: Library Pulse is connected*");
    expect(message.text).toContain(
      "This is a test message. Library Pulse is successfully connected",
    );
    expect(key).toMatch(/^test:[0-9a-f-]{36}:spaces\//);
    expect(log().every((r) => r.event_type === TEST_UPDATE_EVENT)).toBe(true);
    expect(res.body.gchat_memberships).toHaveLength(3);
  });

  it("remembers a space the app was removed from, so the dashboard says so", async () => {
    seed(GCHAT);
    h.postMessage.mockImplementation(async (_t, space) => {
      if (space === "spaces/BBB") throw new ChatApiError("not_found", 404);
      return { name: "m" };
    });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.testUpdate).toMatchObject({ sent: 1, failed: 1, errors: ["not_found"] });
    const bbb = (h.db.tables.gchat_spaces ?? []).find((r) => r.space_name === "spaces/BBB");
    expect(bbb?.app_member).toBe(false);
    expect(config().delivery_status).toBe("send_failing");
  });

  it("sends nothing, and counts nothing, when every space is removed or muted", async () => {
    seed(GCHAT);
    h.db.tables.gchat_spaces = GCHAT.gchat_spaces.map((s) => ({
      space_name: s.name,
      app_member: false,
      muted: false,
    }));
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.testUpdate).toEqual({ sent: 0, failed: 0, skipped: 3, total: 3, errors: [] });
    expect(h.postMessage).not.toHaveBeenCalled();
    expect(config().delivery_status).toBe("ok");
  });
});

describe("Send test update — when it's refused", () => {
  it("while the file is paused", async () => {
    seed({ ...SLACK(), is_active: false });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.statusCode).toBe(400);
    expect(res.body.error).toBe("test_update_paused");
    expect(slackFetch).not.toHaveBeenCalled();
  });

  it("while the Figma connection behind the file is revoked", async () => {
    seed({ ...SLACK(), delivery_status: "figma_revoked" });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.error).toBe("test_update_figma_revoked");
  });

  it("with no channels", async () => {
    seed({ ...SLACK(), channels: [] });
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(res.body.error).toBe("test_update_no_targets");
  });

  it("for anything but `true`", async () => {
    seed(SLACK());
    const res = await put({ fileKey: FILE, sendTestUpdate: "yes" });
    expect(res.statusCode).toBe(400);
    expect(slackFetch).not.toHaveBeenCalled();
  });

  it("after five delivered presses in 24 hours; older or undelivered ones don't count", async () => {
    seed(SLACK());
    h.db.tables.notification_log = [
      pastRun("test:a", 1),
      pastRun("test:a", 1), // the same press, second channel
      pastRun("test:b", 2),
      pastRun("test:c", 3),
      pastRun("test:d", 23),
      pastRun("test:old", 25),
      pastRun("test:failed", 1, "failed"),
    ];
    const fifth = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(fifth.statusCode).toBe(200);
    expect(TEST_UPDATES_PER_DAY).toBe(5);

    const sixth = await put({ fileKey: FILE, sendTestUpdate: true });
    expect(sixth.statusCode).toBe(400);
    expect(sixth.body.error).toBe("test_update_limit");
    expect(slackFetch).toHaveBeenCalledTimes(2);
  });

  it("fails closed when the day's count can't be read", async () => {
    seed(SLACK());
    h.db.missingTables.add("notification_log");
    const res = await put({ fileKey: FILE, sendTestUpdate: true });
    h.db.missingTables.delete("notification_log");
    expect(res.statusCode).toBe(502);
    expect(slackFetch).not.toHaveBeenCalled();
  });
});

describe("Send test update — who may", () => {
  it("any editor of the file, checked against Figma like every other edit", async () => {
    seed(SLACK());
    const res = await put({ fileKey: FILE, sendTestUpdate: true }, EDITOR);
    expect(res.statusCode).toBe(200);
    expect(h.assertFileAccess).toHaveBeenCalledWith(EDITOR, FILE);
    expect(res.body.isOwner).toBe(false);
  });

  it("not someone without access", async () => {
    seed(SLACK());
    const { ForbiddenError } = await import("../backend/lib/errors.js");
    h.assertFileAccess.mockImplementation(async () => {
      throw new ForbiddenError("figma_file_access_denied");
    });
    const res = await put({ fileKey: FILE, sendTestUpdate: true }, EDITOR);
    expect(res.statusCode).toBe(403);
    expect(slackFetch).not.toHaveBeenCalled();
  });

  it("keeps its rows out of the publish dedupe and the publish-email cap", async () => {
    seed(EMAIL);
    await put({ fileKey: FILE, sendTestUpdate: true });
    // A publish counts only LIBRARY_PUBLISH rows; tests are their own type.
    expect(log().some((r) => r.event_type === "LIBRARY_PUBLISH")).toBe(false);
    expect(log().every((r) => String(r.event_key).startsWith("test:"))).toBe(true);
  });
});

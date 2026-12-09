// @ts-check
import { describe, it, expect, beforeEach, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  return {
    db: /** @type {import("./helpers/fake-supabase.js").FakeSupabase} */ (
      /** @type {unknown} */ (null)
    ),
    addAppToSpace: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    postMessage: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    listPeople: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    getAppAccessToken: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
    userAccessToken: /** @type {import("vitest").Mock} */ (/** @type {unknown} */ (null)),
  };
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  h.db = createFakeSupabase();
  return { default: h.db };
});
vi.mock("../backend/lib/google-chat.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/google-chat.js")} */ (
    await importOriginal()
  );
  h.addAppToSpace = vi.fn(async () => undefined);
  h.postMessage = vi.fn(async () => ({ name: "spaces/X/messages/1" }));
  h.listPeople = vi.fn();
  return {
    ...actual,
    addAppToSpace: h.addAppToSpace,
    postMessage: h.postMessage,
    listSpacePeople: h.listPeople,
  };
});
vi.mock("../backend/lib/google-app-auth.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/google-app-auth.js")} */ (
    await importOriginal()
  );
  h.getAppAccessToken = vi.fn(async () => "app-token");
  return { ...actual, getAppAccessToken: h.getAppAccessToken };
});
vi.mock("../backend/lib/google-installations.js", async (importOriginal) => {
  const actual = /** @type {typeof import("../backend/lib/google-installations.js")} */ (
    await importOriginal()
  );
  h.userAccessToken = vi.fn(async () => "user-token");
  return { ...actual, userAccessToken: h.userAccessToken };
});

import {
  ensureAppMemberships,
  normalizeSpaceList,
  sendPublishChats,
  spacesNeedingApp,
} from "../backend/lib/gchat-delivery.js";
import { ChatApiError } from "../backend/lib/google-chat.js";
import { AppAuthError } from "../backend/lib/google-app-auth.js";
import { UpstreamError } from "../backend/lib/errors.js";
import { logger } from "../backend/lib/logger.js";

const INST = /** @type {any} */ ({ id: "inst-1", refresh_token_enc: "x", revoked_at: null });
const CONFIG = {
  id: "cfg-1",
  figma_file_key: "abcDEF123456",
  gchat_spaces: [
    { name: "spaces/AAA", display_name: "Design" },
    { name: "spaces/BBB", display_name: "Ops" },
  ],
  gchat_timezone: "Asia/Kolkata",
  custom_message: "Heads up",
  google_installation_id: "inst-1",
};
const PAYLOAD = {
  file_key: "abcDEF123456",
  file_name: "DS",
  timestamp: "2026-07-30T14:15:00Z",
  triggered_by: { handle: "rajat" },
  created_components: [{ key: "k", name: "Button" }],
};

beforeEach(() => {
  h.db.reset({ gchat_spaces: [], notification_log: [] });
  h.addAppToSpace.mockClear();
  h.postMessage.mockClear();
  h.listPeople.mockReset();
  h.getAppAccessToken.mockClear();
  h.userAccessToken.mockClear();
});

describe("normalizeSpaceList", () => {
  it("keeps well-formed, unique space names only", () => {
    expect(
      normalizeSpaceList([
        "spaces/AAA",
        { name: "spaces/AAA", display_name: "dup" },
        { name: "spaces/BBB", display_name: "Ops" },
        { name: "users/1" },
        null,
      ]),
    ).toEqual([
      { name: "spaces/AAA", display_name: "" },
      { name: "spaces/BBB", display_name: "Ops" },
    ]);
    expect(normalizeSpaceList("nope")).toEqual([]);
  });
});

describe("ensureAppMemberships", () => {
  it("adds the app to each space with the user's token and remembers the membership", async () => {
    const r = await ensureAppMemberships(INST, CONFIG.gchat_spaces);
    expect(r).toEqual({ added: 2, failed: 0, errors: [] });
    expect(h.addAppToSpace.mock.calls.map((c) => c)).toEqual([
      ["user-token", "spaces/AAA"],
      ["user-token", "spaces/BBB"],
    ]);
    expect(h.db.tables.gchat_spaces.map((s) => [s.space_name, s.app_member])).toEqual([
      ["spaces/AAA", true],
      ["spaces/BBB", true],
    ]);
  });

  it("counts a refused space without giving up on the others", async () => {
    h.addAppToSpace.mockImplementationOnce(async () => {
      throw new ChatApiError("permission_denied", 403);
    });
    const r = await ensureAppMemberships(INST, CONFIG.gchat_spaces);
    expect(r).toEqual({ added: 1, failed: 1, errors: ["permission_denied"] });
  });

  it("fails every space when the user's grant is gone", async () => {
    h.userAccessToken.mockImplementationOnce(async () => {
      throw new UpstreamError("google_revoked");
    });
    const r = await ensureAppMemberships(INST, CONFIG.gchat_spaces);
    expect(r).toEqual({ added: 0, failed: 2, errors: ["google_revoked", "google_revoked"] });
    expect(h.addAppToSpace).not.toHaveBeenCalled();
  });

  it("logs what Google said when a space refuses the app, never the token", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    h.addAppToSpace.mockImplementationOnce(async () => {
      throw new ChatApiError(
        "permission_denied",
        403,
        "The caller does not have permission",
        "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      );
    });
    await ensureAppMemberships(INST, [CONFIG.gchat_spaces[0]]);
    expect(warn).toHaveBeenCalledWith("gchat_add_app_failed", {
      space: "spaces/AAA",
      code: "permission_denied",
      status: 403,
      reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT",
      detail: "The caller does not have permission",
    });
    expect(JSON.stringify(warn.mock.calls)).not.toContain("user-token");
    warn.mockRestore();
  });

  it("nothing was remembered for a refused space, so it is still 'needing the app'", async () => {
    h.addAppToSpace.mockImplementationOnce(async () => {
      throw new ChatApiError("permission_denied", 403);
    });
    await ensureAppMemberships(INST, CONFIG.gchat_spaces);
    expect(await spacesNeedingApp(CONFIG.gchat_spaces)).toEqual([CONFIG.gchat_spaces[0]]);
  });
});

describe("spacesNeedingApp", () => {
  it("returns spaces with no membership row, or one that says the app was removed", async () => {
    h.db.tables.gchat_spaces.push(
      { space_name: "spaces/AAA", app_member: true },
      { space_name: "spaces/BBB", app_member: false },
    );
    const spaces = [
      { name: "spaces/AAA", display_name: "Design" },
      { name: "spaces/BBB", display_name: "Ops" },
      { name: "spaces/CCC", display_name: "New" },
    ];
    expect(await spacesNeedingApp(spaces)).toEqual([spaces[1], spaces[2]]);
    expect(await spacesNeedingApp([spaces[0]])).toEqual([]);
    expect(await spacesNeedingApp([])).toEqual([]);
  });
});

describe("sendPublishChats", () => {
  const log = () => h.db.tables.notification_log;

  it("posts to every space as the app, once, and logs each", async () => {
    const r = await sendPublishChats({
      config: CONFIG,
      payload: PAYLOAD,
      fileKey: "abcDEF123456",
      eventKey: "ev1",
    });
    expect(r).toEqual({ sent: 2, failed: 0, skipped: 0, total: 2, errorCodes: [] });
    expect(h.getAppAccessToken).toHaveBeenCalledTimes(1);
    expect(h.postMessage.mock.calls.map((c) => [c[0], c[1], c[3]])).toEqual([
      ["app-token", "spaces/AAA", "ev1:cfg-1:spaces/AAA"],
      ["app-token", "spaces/BBB", "ev1:cfg-1:spaces/BBB"],
    ]);
    const { text, cardsV2 } = h.postMessage.mock.calls[0][2];
    expect(cardsV2).toBeUndefined(); // no item details → no preview card
    expect(text).toContain("Published by *rajat*");
    expect(text).toContain("19:45 Asia/Kolkata");
    expect(text).toContain("💬 Heads up");
    expect(log().map((l) => [l.recipient, l.status, l.event_key])).toEqual([
      ["spaces/AAA", "sent", "ev1"],
      ["spaces/BBB", "sent", "ev1"],
    ]);
  });

  it("adds a preview card for items with a thumbnail, and posts text alone if Chat refuses it", async () => {
    const thumb = "https://s3-alpha.figma.com/thumb.png";
    const link = "https://www.figma.com/design/abcDEF123456/DS?node-id=1-2";
    const payload = { ...PAYLOAD, created_components: [{ key: "c1", name: "Button" }] };
    h.postMessage.mockImplementationOnce(async () => {
      throw new ChatApiError("http_400", 400, "Invalid image URL");
    });

    const r = await sendPublishChats({
      config: CONFIG,
      payload,
      fileKey: "abcDEF123456",
      eventKey: "ev1",
      assets: new Map([["component:c1", { thumbnail: thumb, link }]]),
    });

    expect(r).toMatchObject({ sent: 2, failed: 0 });
    const calls = h.postMessage.mock.calls.map((c) => ({ space: c[1], msg: c[2], key: c[3] }));
    // AAA: card refused → the text alone, under its own request ID.
    expect(
      calls[0]?.msg.cardsV2[0].card.sections[0].widgets[0].decoratedText.startIcon.iconUrl,
    ).toBe(thumb);
    expect(calls[1]).toMatchObject({ space: "spaces/AAA", key: "ev1:cfg-1:spaces/AAA:text" });
    expect(calls[1]?.msg.cardsV2).toBeUndefined();
    expect(calls[1]?.msg.text).toContain(`<${link}|Button>`);
    // BBB: card accepted.
    expect(calls[2]).toMatchObject({ space: "spaces/BBB", key: "ev1:cfg-1:spaces/BBB" });
    expect(calls[2]?.msg.cardsV2).toHaveLength(1);
  });

  it("re-drives only the spaces a retry missed", async () => {
    h.db.tables.notification_log.push({
      configuration_id: "cfg-1",
      event_key: "ev1",
      recipient: "spaces/AAA",
      status: "sent",
    });
    const r = await sendPublishChats({
      config: CONFIG,
      payload: PAYLOAD,
      fileKey: "k",
      eventKey: "ev1",
    });
    expect(r).toMatchObject({ sent: 1, skipped: 1 });
    expect(h.postMessage.mock.calls.map((c) => c[1])).toEqual(["spaces/BBB"]);
  });

  it("skips spaces the app was removed from or that said stop", async () => {
    h.db.tables.gchat_spaces.push(
      { space_name: "spaces/AAA", app_member: false, muted: false },
      { space_name: "spaces/BBB", app_member: true, muted: true },
    );
    const r = await sendPublishChats({
      config: CONFIG,
      payload: PAYLOAD,
      fileKey: "k",
      eventKey: "ev2",
    });
    expect(r).toEqual({ sent: 0, failed: 0, skipped: 2, total: 2, errorCodes: [] });
    expect(h.getAppAccessToken).not.toHaveBeenCalled();
  });

  it("records a space that no longer has the app, and keeps going", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    h.postMessage.mockImplementationOnce(async () => {
      throw new ChatApiError("not_found", 404, "Space not found.");
    });
    const r = await sendPublishChats({
      config: CONFIG,
      payload: PAYLOAD,
      fileKey: "k",
      eventKey: "ev3",
    });
    expect(r).toMatchObject({ sent: 1, failed: 1, errorCodes: ["not_found"] });
    expect(warn).toHaveBeenCalledWith("gchat_post_failed", {
      config_id: "cfg-1",
      space: "spaces/AAA",
      code: "not_found",
      status: 404,
      detail: "Space not found.",
    });
    warn.mockRestore();
    expect(log().find((l) => l.recipient === "spaces/AAA")).toMatchObject({
      status: "failed",
      error_message: "not_found",
    });
    expect(h.db.tables.gchat_spaces.find((s) => s.space_name === "spaces/AAA")).toMatchObject({
      app_member: false,
    });
  });

  it("fails every pending space, with the reason, when the app can't authenticate", async () => {
    h.getAppAccessToken.mockImplementationOnce(async () => {
      throw new AppAuthError("app_auth_unconfigured");
    });
    const r = await sendPublishChats({
      config: CONFIG,
      payload: PAYLOAD,
      fileKey: "k",
      eventKey: "ev4",
    });
    expect(r).toEqual({
      sent: 0,
      failed: 2,
      skipped: 0,
      total: 2,
      errorCodes: ["app_auth_unconfigured", "app_auth_unconfigured"],
    });
    expect(h.postMessage).not.toHaveBeenCalled();
    expect(log()).toHaveLength(2);
  });

  it("does nothing for a config with no spaces", async () => {
    const r = await sendPublishChats({
      config: { ...CONFIG, gchat_spaces: [] },
      payload: PAYLOAD,
      fileKey: "k",
      eventKey: "ev5",
    });
    expect(r).toEqual({ sent: 0, failed: 0, skipped: 0, total: 0, errorCodes: [] });
  });
});

describe("sendPublishChats — the custom message's mentions", () => {
  const ASHA = { id: "users/111", type: "gchat_user", label: "Asha Rao" };
  const ALL = { id: "users/all", type: "gchat_all", label: "all" };
  const withNote = (
    /** @type {any[]} */ mentions,
    text = "Hi @Asha Rao and @all, see https://x.example/a",
  ) => /** @type {any} */ ({ ...CONFIG, custom_message: text, custom_mentions: mentions });
  /** @param {string} space */
  const textIn = (space) => h.postMessage.mock.calls.find((c) => c[1] === space)?.[2]?.text ?? "";

  it("mentions a person only in the spaces they're in; @all and links everywhere", async () => {
    h.listPeople.mockImplementation(async (_t, space) => ({
      members: space === "spaces/AAA" ? [{ name: "users/111", displayName: "Asha Rao" }] : [],
      truncated: false,
    }));
    const r = await sendPublishChats({
      config: withNote([ASHA, ALL]),
      payload: PAYLOAD,
      fileKey: "abcDEF123456",
      eventKey: "evt",
    });
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect(textIn("spaces/AAA")).toContain(
      "💬 Hi <users/111> and <users/all>, see <https://x.example/a|https://x.example/a>",
    );
    expect(textIn("spaces/BBB")).toContain(
      "💬 Hi @Asha Rao and <users/all>, see <https://x.example/a|https://x.example/a>",
    );
    expect(h.listPeople.mock.calls.map((c) => c[1])).toEqual(["spaces/AAA", "spaces/BBB"]);
  });

  it("reads no space's people when nobody is mentioned by name", async () => {
    await sendPublishChats({
      config: withNote([ALL], "Ping @all"),
      payload: PAYLOAD,
      fileKey: "abcDEF123456",
      eventKey: "evt",
    });
    expect(h.listPeople).not.toHaveBeenCalled();
    expect(textIn("spaces/AAA")).toContain("💬 Ping <users/all>");
  });

  it("keeps names plain where the space's people can't be read, and still posts", async () => {
    h.listPeople.mockRejectedValue(new ChatApiError("http_500", 500));
    const r = await sendPublishChats({
      config: withNote([ASHA]),
      payload: PAYLOAD,
      fileKey: "abcDEF123456",
      eventKey: "evt",
    });
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    expect(textIn("spaces/AAA")).toContain("💬 Hi @Asha Rao and @all");
  });

  it("posts once more with plain names when Chat refuses the mentions", async () => {
    h.listPeople.mockResolvedValue({
      members: [{ name: "users/111", displayName: "Asha Rao" }],
      truncated: false,
    });
    h.postMessage.mockImplementation(async (_t, _space, message) => {
      if (message.text.includes("<users/")) throw new ChatApiError("http_400", 400);
      return { name: "spaces/X/messages/1" };
    });
    const r = await sendPublishChats({
      config: withNote([ASHA, ALL]),
      payload: PAYLOAD,
      fileKey: "abcDEF123456",
      eventKey: "evt",
    });
    expect(r).toMatchObject({ sent: 2, failed: 0 });
    // The async mock rejects rather than throws, so the posts that went
    // through are the ones without a mention token.
    const delivered = h.postMessage.mock.calls
      .filter((c) => !c[2].text.includes("<users/"))
      .map((call) => ({ call }));
    expect(delivered).toHaveLength(2);
    expect(h.postMessage).toHaveBeenCalledTimes(4);
    for (const { call } of delivered) {
      expect(call[2].text).toContain("💬 Hi @Asha Rao and @all");
      expect(call[3]).toMatch(/:plain(:text)?$/);
    }
    h.postMessage.mockImplementation(async () => ({ name: "spaces/X/messages/1" }));
  });

  it("doesn't retry a refusal when the message has no mentions", async () => {
    h.postMessage.mockImplementation(async () => {
      throw new ChatApiError("http_400", 400);
    });
    const r = await sendPublishChats({
      config: withNote([], "Plain note"),
      payload: PAYLOAD,
      fileKey: "abcDEF123456",
      eventKey: "evt",
    });
    expect(r).toMatchObject({ sent: 0, failed: 2 });
    expect(h.postMessage.mock.calls.some((c) => String(c[3]).includes(":plain"))).toBe(false);
    h.postMessage.mockImplementation(async () => ({ name: "spaces/X/messages/1" }));
  });
});

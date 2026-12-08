// @ts-check
/**
 * Handler-level tests for one message per publish: Figma's separate
 * LIBRARY_PUBLISH events for one publish are stored as parts, and the
 * invocation holding the last part sends them as one Slack message.
 *
 * The quiet window is a gate the test opens: every part is stored first, then
 * the waiting invocations run, as they would 20 s later in production.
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
    /** @type {Promise<unknown>[]} */
    tasks: [],
  };
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  h.db = createFakeSupabase();
  return { default: h.db };
});

// Vercel's waitUntil: the test collects the work and awaits it itself.
vi.mock("@vercel/functions", () => ({
  waitUntil: (/** @type {Promise<unknown>} */ p) => {
    h.tasks.push(p);
  },
}));

import handler from "../backend/api/webhook.js";
import { batchRuntime } from "../backend/lib/publish-batch.js";
import { encrypt } from "../backend/lib/encryption.js";
import { createFakeResponse } from "./helpers/fake-supabase.js";

const FILE = "abcDEF123456";
const PASSCODE = "p".repeat(48);
const CONFIG_ID = "6f1c1b4e-6d0b-4a2e-9d1c-0b1c2d3e4f50";
const T0 = Date.UTC(2026, 10, 4, 12, 53, 2);

const BASE = {
  event_type: "LIBRARY_PUBLISH",
  webhook_id: 4242,
  file_key: FILE,
  file_name: "DS Core",
  timestamp: "2026-11-04T12:53:02Z",
  triggered_by: { id: "1", handle: "rajat" },
  description: "New buttons",
};
const COMPONENTS = { ...BASE, created_components: [{ key: "k1", name: "Button" }] };
const STYLES = { ...BASE, modified_styles: [{ key: "s1", name: "Coral green" }] };

/** @type {import("vitest").Mock} */
let slackFetch;
let clock = T0;
/** @type {() => void} */
let openGate = () => {};

/**
 * @param {Record<string, unknown>} body
 * @param {number} [atMs] when the part arrives
 */
async function publish(body, atMs = clock) {
  clock = atMs;
  const res = createFakeResponse();
  await handler(
    {
      method: "POST",
      url: "/api/webhook",
      headers: { "x-figma-passcode": PASSCODE },
      query: {},
      body: { ...body, passcode: PASSCODE },
    },
    res,
  );
  return res;
}

/** Let the quiet window pass and every waiting invocation finish. */
async function settle() {
  openGate();
  await Promise.all(h.tasks);
}

const posts = () =>
  slackFetch.mock.calls.map(([, init]) => /** @type {any} */ (JSON.parse(init.body)));
const postedText = (/** @type {any} */ body) => JSON.stringify(body.blocks);
const parts = () => h.db.tables.publish_parts ?? [];

beforeEach(() => {
  h.tasks = [];
  clock = T0;
  /** @type {Promise<void>} */
  const gate = new Promise((resolve) => {
    openGate = resolve;
  });
  batchRuntime.sleep = () => gate;
  batchRuntime.now = () => clock;

  h.db.reset({
    figma_webhooks: [
      {
        id: "wh-1",
        webhook_id: "4242",
        passcode: PASSCODE,
        status: "active",
        figma_user_id: "111111111",
        context_id: FILE,
      },
    ],
    configurations: [
      {
        id: CONFIG_ID,
        figma_file_key: FILE,
        figma_file_name: "DS Core",
        is_active: true,
        delivery_status: "ok",
        last_delivery_error: null,
        custom_message: null,
        custom_mentions: [],
        slack_team_id: "T0123",
        slack_installations: { bot_token_enc: encrypt("xoxb-test-token"), slack_team_name: "Acme" },
        channels: [{ id: "C0123456", name: "#design" }],
      },
    ],
    notification_log: [],
    publish_parts: [],
  });

  slackFetch = vi.fn(async () => ({ json: async () => ({ ok: true, ts: "1.0" }) }));
  vi.stubGlobal("fetch", slackFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("/api/webhook — one message per publish", () => {
  it("answers Figma at once, then sends a components part and a styles part as one message", async () => {
    const a = await publish(COMPONENTS);
    const b = await publish(STYLES, T0 + 200);
    expect(a.statusCode).toBe(200);
    expect(a.body).toEqual({ status: "accepted" });
    expect(b.body).toEqual({ status: "accepted" });
    expect(slackFetch).not.toHaveBeenCalled();

    await settle();

    expect(slackFetch).toHaveBeenCalledTimes(1);
    const text = postedText(posts()[0]);
    expect(text).toContain("Button");
    expect(text).toContain("Coral green");

    const logged = h.db.tables.notification_log ?? [];
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatchObject({ status: "sent", slack_channel_id: "C0123456" });
    expect(String(logged[0]?.event_key)).toMatch(/^figma:batch:/);
  });

  it("keeps no publish details once sent, and never stores the passcode", async () => {
    await publish(COMPONENTS);
    const stored = parts()[0];
    expect(stored?.payload).not.toHaveProperty("passcode");
    expect(stored?.payload.created_components).toEqual([{ key: "k1", name: "Button" }]);

    await settle();

    expect(parts()).toHaveLength(1);
    expect(parts()[0]?.payload).toBeNull();
    expect(String(parts()[0]?.batch_key)).toMatch(/^figma:batch:/);
  });

  it("sends a single-part publish on its own after the window", async () => {
    await publish(COMPONENTS);
    await settle();
    expect(slackFetch).toHaveBeenCalledTimes(1);
  });

  it("sends parts more than the window apart as separate publishes", async () => {
    await publish(COMPONENTS);
    await publish(STYLES, T0 + batchRuntime.quietMs + 5_000);
    await settle();

    expect(slackFetch).toHaveBeenCalledTimes(2);
    const texts = posts().map(postedText);
    expect(texts.filter((t) => t.includes("Button") && !t.includes("Coral green"))).toHaveLength(1);
    expect(texts.filter((t) => t.includes("Coral green") && !t.includes("Button"))).toHaveLength(1);
  });

  it("treats a Figma retry of a waiting part as the same part", async () => {
    await publish(COMPONENTS);
    const retry = await publish(COMPONENTS, T0 + 1_000);
    expect(retry.body).toEqual({ status: "duplicate" });
    expect(parts()).toHaveLength(1);

    await settle();
    expect(slackFetch).toHaveBeenCalledTimes(1);
  });

  it("ignores a retry of a part that was already sent", async () => {
    await publish(COMPONENTS);
    await settle();
    h.tasks = [];

    const retry = await publish(COMPONENTS, T0 + 300_000);
    expect(retry.body).toEqual({ status: "duplicate" });
    expect(h.tasks).toHaveLength(0);
    expect(slackFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps other publishers' parts apart", async () => {
    await publish(COMPONENTS);
    await publish({ ...STYLES, triggered_by: { id: "2", handle: "maya" } }, T0 + 100);
    await settle();
    expect(slackFetch).toHaveBeenCalledTimes(2);
  });

  it("stores nothing for a file with no active setup", async () => {
    const cfg = /** @type {any[]} */ (h.db.tables.configurations)[0];
    cfg.is_active = false;
    const res = await publish(COMPONENTS);
    expect(res.body).toEqual({ status: "no_configs" });
    expect(parts()).toHaveLength(0);
    expect(h.tasks).toHaveLength(0);
  });

  it("asks Figma to retry when the part cannot be stored", async () => {
    const original = h.db.from.bind(h.db);
    const spy = vi.spyOn(h.db, "from").mockImplementation((name) => {
      const q = original(name);
      if (name === "publish_parts") {
        q.run = async () => ({ data: null, error: { message: "connection reset" } });
      }
      return q;
    });
    try {
      const res = await publish(COMPONENTS);
      expect(res.statusCode).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(h.tasks).toHaveLength(0);
    expect(slackFetch).not.toHaveBeenCalled();
  });

  it("sends each event on its own before migration 009", async () => {
    h.db.missingTables.add("publish_parts");
    const a = await publish(COMPONENTS);
    const b = await publish(STYLES, T0 + 200);
    expect(a.body.status).toBe("processed");
    expect(b.body.status).toBe("processed");
    expect(h.tasks).toHaveLength(0);
    expect(slackFetch).toHaveBeenCalledTimes(2);
  });
});

describe("publish_parts housekeeping", () => {
  it("erases stray payloads after ten minutes and rows after a day", async () => {
    const old = (/** @type {number} */ ms) => new Date(T0 - ms).toISOString();
    /** @type {any[]} */ (h.db.tables.publish_parts).push(
      { id: 90, part_key: "stray", payload: { file_name: "x" }, received_at: old(11 * 60_000) },
      { id: 91, part_key: "fresh", payload: { file_name: "y" }, received_at: old(60_000) },
      { id: 92, part_key: "ancient", payload: null, received_at: old(25 * 3600_000) },
    );
    await publish(COMPONENTS);
    await settle();

    const byKey = Object.fromEntries(parts().map((p) => [p.part_key, p]));
    expect(byKey.stray?.payload).toBeNull();
    expect(byKey.fresh?.payload).toEqual({ file_name: "y" });
    expect(byKey.ancient).toBeUndefined();
  });
});

describe("/api/webhook — item details", () => {
  const THUMB = "https://s3-alpha.figma.com/thumb.png?X-Amz-Expires=604800";

  /** @param {Array<{ ok: boolean, error?: string }>} slackReplies */
  function stubFetch(slackReplies) {
    const replies = [...slackReplies];
    const fetchMock = vi.fn(async (/** @type {string} */ url) => {
      if (String(url).startsWith("https://api.figma.com/v1/components/k1")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ meta: { file_key: FILE, node_id: "1:2", thumbnail_url: THUMB } }),
        };
      }
      if (String(url).startsWith("https://api.figma.com/")) {
        return { ok: false, status: 404, json: async () => ({}) };
      }
      const r = replies.shift() ?? { ok: true };
      return { ok: true, status: 200, json: async () => ({ ...r, ts: "1.0" }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    return fetchMock;
  }

  beforeEach(() => {
    /** @type {any} */ (h.db.tables).figma_tokens = [
      {
        figma_user_id: "111111111",
        access_token_enc: encrypt("owner-token"),
        refresh_token_enc: null,
        expires_at: new Date(Date.now() + 60 * 24 * 3600_000).toISOString(),
        scopes: "webhooks:write webhooks:read library_assets:read",
      },
    ];
  });

  it("looks items up with the webhook owner's token and shows them in Slack", async () => {
    const fetchMock = stubFetch([{ ok: true }]);
    await publish(COMPONENTS);
    await settle();

    const figmaCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("api.figma.com"));
    expect(figmaCalls[0]?.[1].headers.Authorization).toBe("Bearer owner-token");
    const slackCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("slack.com"));
    expect(slackCalls).toHaveLength(1);
    const blocks = JSON.parse(slackCalls[0]?.[1].body).blocks;
    const item = blocks.find((/** @type {any} */ b) => b.accessory);
    expect(item.accessory.image_url).toBe(THUMB);
    expect(item.text.text).toBe(
      `• <https://www.figma.com/design/${FILE}/DS-Core?node-id=1-2|Button>`,
    );
  });

  it("posts again without images when Slack refuses the blocks, keeping the links", async () => {
    const fetchMock = stubFetch([{ ok: false, error: "invalid_blocks" }, { ok: true }]);
    await publish(COMPONENTS);
    await settle();

    const slackCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("slack.com"));
    expect(slackCalls).toHaveLength(2);
    const retry = JSON.stringify(JSON.parse(slackCalls[1]?.[1].body).blocks);
    expect(retry).not.toContain(THUMB);
    expect(retry).toContain("node-id=1-2|Button>");

    const logged = h.db.tables.notification_log ?? [];
    expect(logged.map((r) => r.status)).toEqual(["sent"]);
  });

  it("sends the update without details when the owner has no usable token", async () => {
    /** @type {any} */ (h.db.tables).figma_tokens = [];
    const fetchMock = stubFetch([{ ok: true }]);
    await publish(COMPONENTS);
    await settle();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("api.figma.com"))).toBe(false);
    const slackCalls = fetchMock.mock.calls.filter(([u]) => String(u).includes("slack.com"));
    expect(JSON.stringify(JSON.parse(slackCalls[0]?.[1].body).blocks)).toContain("• Button");
  });
});

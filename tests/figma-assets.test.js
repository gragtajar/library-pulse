// @ts-check
/**
 * lib/figma-assets.js: which items are looked up, what Figma's answers turn
 * into, the per-publish call budget, and refreshing the owner's token.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";

const h = vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
  process.env.ENCRYPTION_KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
  process.env.FIGMA_CLIENT_ID = "client-id";
  process.env.FIGMA_CLIENT_SECRET = "client-secret";
  return {
    db: /** @type {import("./helpers/fake-supabase.js").FakeSupabase} */ (
      /** @type {unknown} */ (null)
    ),
  };
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  h.db = createFakeSupabase();
  return { default: h.db };
});

import { assetsToLookUp, lookupAssets, MAX_ASSET_LOOKUPS } from "../backend/lib/figma-assets.js";
import { assetId, detailsFor, figmaFileUrl } from "../backend/lib/asset-details.js";
import { decrypt, encrypt } from "../backend/lib/encryption.js";

const OWNER = "111111111";
const FILE = "abcDEF123456";
const DAY = 24 * 60 * 60 * 1000;
const THUMB =
  "https://s3-alpha.figma.com/checkpoints/abc.png?X-Amz-Expires=604800&X-Amz-Signature=x";

/** @param {Partial<Record<string, unknown>>} [over] */
function seedToken(over = {}) {
  h.db.reset({
    figma_tokens: [
      {
        figma_user_id: OWNER,
        access_token_enc: encrypt("access-1"),
        refresh_token_enc: encrypt("refresh-1"),
        expires_at: new Date(Date.now() + 60 * DAY).toISOString(),
        scopes: "webhooks:write webhooks:read library_assets:read",
        ...over,
      },
    ],
  });
}

/**
 * @param {number} status
 * @param {unknown} [body]
 */
const reply = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
});

/** @type {import("vitest").Mock} */
let fetchMock;
/** @type {Record<string, ReturnType<typeof reply>>} */
let routes;

beforeEach(() => {
  routes = {};
  fetchMock = vi.fn(async (/** @type {string} */ url) => {
    const path = String(url).replace("https://api.figma.com/v1/", "");
    return routes[path] ?? reply(404, { status: 404, error: true });
  });
  vi.stubGlobal("fetch", fetchMock);
  seedToken();
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const PAYLOAD = {
  file_key: FILE,
  file_name: "Acme Design System",
  created_components: [{ key: "c1", name: "Button" }],
  modified_components: [{ key: "c2", name: "Card" }],
  deleted_components: [{ key: "c9", name: "Slider" }],
  modified_styles: [{ key: "s1", name: "Coral" }],
  created_variables: [{ key: "v1", name: "space/4" }],
};

describe("assetsToLookUp", () => {
  it("takes added and modified components, then styles; never removed items or variables", () => {
    expect(assetsToLookUp(PAYLOAD)).toEqual([
      { kind: "component", key: "c1" },
      { kind: "component", key: "c2" },
      { kind: "style", key: "s1" },
    ]);
  });

  it(`stops at ${MAX_ASSET_LOOKUPS}, skips repeats and odd keys`, () => {
    const many = Array.from({ length: 15 }, (_, i) => ({ key: `k${i}`, name: `C${i}` }));
    const picked = assetsToLookUp({
      created_components: [{ key: "k0", name: "dup" }, { key: "../x", name: "bad" }, ...many],
    });
    expect(picked).toHaveLength(MAX_ASSET_LOOKUPS);
    expect(new Set(picked.map((p) => p.key)).size).toBe(MAX_ASSET_LOOKUPS);
    expect(picked.some((p) => p.key === "../x")).toBe(false);
  });
});

describe("figmaFileUrl", () => {
  it("builds Figma's documented file URL, with a hyphenated node-id", () => {
    expect(figmaFileUrl(FILE, "Acme Design System", "12:34")).toBe(
      `https://www.figma.com/design/${FILE}/Acme-Design-System?node-id=12-34`,
    );
    expect(figmaFileUrl(FILE, "  ")).toBe(`https://www.figma.com/design/${FILE}/Library`);
  });
});

describe("lookupAssets", () => {
  it("gives components a thumbnail and a link, and styles a thumbnail only", async () => {
    routes["components/c1"] = reply(200, {
      meta: { file_key: FILE, node_id: "1:2", thumbnail_url: THUMB },
    });
    routes["components/c2"] = reply(200, { meta: { file_key: FILE, node_id: "3:4" } });
    routes["styles/s1"] = reply(200, {
      meta: { file_key: FILE, node_id: "5:6", thumbnail_url: THUMB },
    });

    const assets = await lookupAssets(PAYLOAD, OWNER);

    expect(assets.get(assetId("component", "c1"))).toEqual({
      thumbnail: THUMB,
      link: `https://www.figma.com/design/${FILE}/Acme-Design-System?node-id=1-2`,
    });
    expect(assets.get(assetId("component", "c2"))).toEqual({
      link: `https://www.figma.com/design/${FILE}/Acme-Design-System?node-id=3-4`,
    });
    expect(assets.get(assetId("style", "s1"))).toEqual({ thumbnail: THUMB });
    expect(detailsFor(assets, "component", { key: "c9", name: "Slider" })).toEqual({});

    const auth = fetchMock.mock.calls.map(([, init]) => init.headers.Authorization);
    expect(new Set(auth)).toEqual(new Set(["Bearer access-1"]));
  });

  it("tries the component-set endpoint when a component key isn't found", async () => {
    routes["component_sets/c1"] = reply(200, { meta: { node_id: "7:8", thumbnail_url: THUMB } });
    const assets = await lookupAssets({ ...PAYLOAD, modified_components: [] }, OWNER);
    expect(assets.get(assetId("component", "c1"))?.link).toContain("node-id=7-8");
  });

  it("ignores a thumbnail that isn't https and a node id it doesn't recognise", async () => {
    routes["components/c1"] = reply(200, {
      meta: { node_id: "I1:2;3:4", thumbnail_url: "http://example.com/x.png" },
    });
    const assets = await lookupAssets({ created_components: [{ key: "c1", name: "B" }] }, OWNER);
    expect(assets.size).toBe(0);
  });

  it("makes no more calls after a 429", async () => {
    routes["components/c1"] = reply(429);
    const assets = await lookupAssets({ created_components: [{ key: "c1", name: "B" }] }, OWNER);
    expect(assets.size).toBe(0);
    // The 404 fallback to component_sets is skipped once the budget is spent.
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([
      "https://api.figma.com/v1/components/c1",
    ]);
  });

  it("does nothing without an owner, a token, or the library_assets:read scope", async () => {
    expect((await lookupAssets(PAYLOAD, null)).size).toBe(0);
    seedToken({ scopes: "webhooks:write webhooks:read" });
    expect((await lookupAssets(PAYLOAD, OWNER)).size).toBe(0);
    h.db.reset({ figma_tokens: [] });
    expect((await lookupAssets(PAYLOAD, OWNER)).size).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes a token that expires within a week, stores it, and uses it", async () => {
    seedToken({ expires_at: new Date(Date.now() + 2 * DAY).toISOString() });
    routes["oauth/refresh"] = reply(200, {
      access_token: "access-2",
      token_type: "bearer",
      expires_in: 90 * 24 * 3600,
    });
    routes["components/c1"] = reply(200, { meta: { node_id: "1:2" } });

    await lookupAssets({ created_components: [{ key: "c1", name: "B" }] }, OWNER);

    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.figma.com/v1/oauth/refresh");
    expect(init.method).toBe("POST");
    expect(init.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(init.headers.Authorization).toBe(
      `Basic ${Buffer.from("client-id:client-secret").toString("base64")}`,
    );
    expect(String(init.body)).toBe("refresh_token=refresh-1");

    const row = /** @type {any[]} */ (h.db.tables.figma_tokens)[0];
    expect(decrypt(row.access_token_enc)).toBe("access-2");
    expect(new Date(row.expires_at).getTime()).toBeGreaterThan(Date.now() + 80 * DAY);
    expect(fetchMock.mock.calls[1][1].headers.Authorization).toBe("Bearer access-2");
  });

  it("keeps using a still-valid token when the refresh fails, and stops when it has expired", async () => {
    seedToken({ expires_at: new Date(Date.now() + 2 * DAY).toISOString() });
    routes["oauth/refresh"] = reply(400);
    routes["components/c1"] = reply(200, { meta: { node_id: "1:2" } });
    const one = await lookupAssets({ created_components: [{ key: "c1", name: "B" }] }, OWNER);
    expect(one.size).toBe(1);

    fetchMock.mockClear();
    seedToken({ expires_at: new Date(Date.now() - DAY).toISOString() });
    const none = await lookupAssets({ created_components: [{ key: "c1", name: "B" }] }, OWNER);
    expect(none.size).toBe(0);
    expect(fetchMock.mock.calls.map(([u]) => String(u))).toEqual([
      "https://api.figma.com/v1/oauth/refresh",
    ]);
  });
});

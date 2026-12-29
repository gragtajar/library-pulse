// @ts-check
/**
 * The daily database check (api/keepalive.js): enough real reads to count as
 * activity for Supabase, never a write, nothing from the database in the
 * response, and scheduled the way Vercel's Hobby plan accepts.
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createFakeResponse, createFakeSupabase } from "./helpers/fake-supabase.js";

const { db } = vi.hoisted(() => ({ db: /** @type {{ current: any }} */ ({ current: null }) }));
vi.mock("../backend/lib/supabase.js", () => ({
  default: { from: (/** @type {string} */ name) => db.current.from(name) },
}));

const { default: handler } = await import("../backend/api/keepalive.js");

const here = dirname(fileURLToPath(import.meta.url));
const vercelJson = JSON.parse(readFileSync(resolve(here, "../backend/vercel.json"), "utf8"));
const schema = readFileSync(resolve(here, "../database/schema.sql"), "utf8");

const SEED = {
  configurations: [{ id: "config-1", figma_file_name: "Secret library" }],
  figma_tokens: [{ id: "token-1", access_token_enc: "ciphertext" }],
};

/** @type {{ table: string, columns: string | undefined }[]} */
let reads;

/** @param {string} [method] */
async function call(method = "GET") {
  const res = createFakeResponse();
  await handler(/** @type {any} */ ({ method, headers: {}, url: "/api/keepalive" }), res);
  return res;
}

beforeEach(() => {
  reads = [];
  const fake = createFakeSupabase(structuredClone(SEED));
  const from = fake.from;
  fake.from = (table) => {
    const query = from(table);
    const select = query.select.bind(query);
    query.select = (columns, opts) => {
      reads.push({ table, columns });
      return select(columns, opts);
    };
    return query;
  };
  db.current = fake;
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("GET /api/keepalive", () => {
  it("makes a few reads, of row ids only, and changes nothing", async () => {
    const res = await call();
    expect(res.statusCode).toBe(200);
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const read of reads) expect(read.columns, read.table).toBe("id");
    expect(db.current.tables).toMatchObject(SEED);
    for (const [table, rows] of Object.entries(db.current.tables)) {
      expect(rows, table).toHaveLength(/** @type {any} */ (SEED)[table]?.length ?? 0);
    }
  });

  it("reads tables that exist and have an id", async () => {
    await call();
    for (const { table } of reads) {
      const start = schema.indexOf(`CREATE TABLE ${table} (`);
      expect(start, table).toBeGreaterThanOrEqual(0);
      expect(schema.slice(start, schema.indexOf(");", start)), table).toMatch(/^\s+id\s/m);
    }
  });

  it("returns nothing from the database, and is never cached", async () => {
    const res = await call();
    expect(res.body).toEqual({ status: "ok" });
    expect(res.headers["cache-control"]).toBe("no-store");
  });

  it("fails visibly when a read fails, after trying the rest", async () => {
    db.current.missingTables = new Set(["configurations"]);
    const res = await call();
    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ error: "Upstream service error", code: "UpstreamError" });
    expect(reads.length).toBeGreaterThanOrEqual(3);
  });

  it("refuses anything but GET without touching the database", async () => {
    const res = await call("POST");
    expect(res.statusCode).toBe(405);
    expect(reads).toEqual([]);
  });
});

describe("the schedule", () => {
  // "Hobby accounts are limited to cron jobs that run once per day. Cron
  // expressions that would run more frequently will fail during deployment."
  // (vercel.com/docs/cron-jobs/usage-and-pricing)
  it("runs once a day, on a path that has a route", () => {
    expect(vercelJson.crons).toHaveLength(1);
    const [cron] = vercelJson.crons;
    expect(cron.schedule).toMatch(/^\d{1,2} \d{1,2} \* \* \*$/);
    expect(vercelJson.routes).toContainEqual({ src: cron.path, dest: "/api/keepalive.js" });
  });
});

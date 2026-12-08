// @ts-check
/**
 * Unit tests for lib/publish-batch.js: merging the parts of one publish, and
 * deciding which parts belong together.
 */
import { describe, it, expect, vi } from "vitest";

vi.hoisted(() => {
  process.env.LOG_LEVEL = "error";
});

vi.mock("../backend/lib/supabase.js", async () => {
  const { createFakeSupabase } = await import("./helpers/fake-supabase.js");
  return { default: createFakeSupabase() };
});

import {
  batchKeyFor,
  isMissingTable,
  mergeParts,
  partGroup,
  splitRuns,
} from "../backend/lib/publish-batch.js";

const BASE = {
  event_type: "LIBRARY_PUBLISH",
  file_key: "FILE1",
  file_name: "DS Core",
  webhook_id: 4242,
  passcode: "secret",
  triggered_by: { id: "7", handle: "Maya" },
  description: "New buttons",
  timestamp: "2026-11-04T12:53:02Z",
};

describe("mergeParts", () => {
  it("joins a components part and a styles part into one publish", () => {
    const merged = mergeParts([
      { ...BASE, created_components: [{ key: "c1", name: "Button" }] },
      { ...BASE, modified_styles: [{ key: "s1", name: "Coral" }] },
    ]);
    expect(merged.created_components).toEqual([{ key: "c1", name: "Button" }]);
    expect(merged.modified_styles).toEqual([{ key: "s1", name: "Coral" }]);
    expect(merged.description).toBe("New buttons");
    expect(merged.file_name).toBe("DS Core");
    expect(merged.triggered_by).toEqual({ id: "7", handle: "Maya" });
  });

  it("never carries the passcode", () => {
    expect(mergeParts([BASE, BASE])).not.toHaveProperty("passcode");
  });

  it("concatenates a chunked list and drops repeats", () => {
    const merged = mergeParts([
      {
        ...BASE,
        created_components: [
          { key: "a", name: "A" },
          { key: "b", name: "B" },
        ],
      },
      {
        ...BASE,
        created_components: [
          { key: "b", name: "B" },
          { key: "c", name: "C" },
        ],
      },
    ]);
    expect(merged.created_components.map((/** @type {any} */ i) => i.key)).toEqual(["a", "b", "c"]);
  });

  it("keeps items that share a name but not a key", () => {
    const merged = mergeParts([
      { ...BASE, modified_components: [{ key: "x1", name: "Icon" }] },
      { ...BASE, modified_components: [{ key: "x2", name: "Icon" }] },
    ]);
    expect(merged.modified_components).toHaveLength(2);
  });

  it("uses the earliest timestamp and the first description that has text", () => {
    const merged = mergeParts([
      { ...BASE, timestamp: "2026-11-04T12:53:05Z", description: "" },
      { ...BASE, timestamp: "2026-11-04T12:53:01Z", description: "Spacing tokens" },
    ]);
    expect(merged.timestamp).toBe("2026-11-04T12:53:01Z");
    expect(merged.description).toBe("Spacing tokens");
  });

  it("leaves out lists no part had", () => {
    const merged = mergeParts([{ ...BASE, created_variables: [] }]);
    expect(merged).not.toHaveProperty("created_variables");
    expect(merged).not.toHaveProperty("deleted_components");
  });

  it("handles no parts", () => {
    expect(mergeParts([])).toEqual({});
  });
});

describe("splitRuns", () => {
  const at = (/** @type {number} */ s, /** @type {string} */ id) => ({
    id,
    part_key: `k${id}`,
    payload: {},
    received_at: new Date(Date.UTC(2026, 10, 4, 12, 0, s)).toISOString(),
  });

  it("keeps parts within the quiet window together", () => {
    const runs = splitRuns([at(0, "1"), at(0, "2"), at(13, "3"), at(17, "4")], 20_000);
    expect(runs.map((r) => r.map((p) => p.id))).toEqual([["1", "2", "3", "4"]]);
  });

  it("starts a new run after a gap longer than the window", () => {
    const runs = splitRuns([at(0, "1"), at(25, "2"), at(30, "3")], 20_000);
    expect(runs.map((r) => r.map((p) => p.id))).toEqual([["1"], ["2", "3"]]);
  });

  it("returns no runs for no parts", () => {
    expect(splitRuns([], 20_000)).toEqual([]);
  });
});

describe("helpers", () => {
  it("groups by file, webhook and publisher", () => {
    expect(partGroup(BASE)).toEqual({
      figma_file_key: "FILE1",
      webhook_id: "4242",
      publisher_id: "7",
    });
    expect(partGroup({ ...BASE, triggered_by: undefined }).publisher_id).toBe("");
  });

  it("keys a batch by its parts, in any order", () => {
    expect(batchKeyFor(["b", "a"])).toBe(batchKeyFor(["a", "b"]));
    expect(batchKeyFor(["a"])).not.toBe(batchKeyFor(["a", "b"]));
    expect(batchKeyFor(["a"])).toMatch(/^figma:batch:[0-9a-f]{64}$/);
  });

  it("recognises a missing table, and only that", () => {
    expect(isMissingTable({ code: "PGRST205", message: "Could not find the table" })).toBe(true);
    expect(
      isMissingTable({ code: "42P01", message: 'relation "publish_parts" does not exist' }),
    ).toBe(true);
    expect(isMissingTable({ code: "23505", message: "duplicate key value" })).toBe(false);
    expect(isMissingTable(null)).toBe(false);
  });
});

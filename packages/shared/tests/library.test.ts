import assert from "node:assert/strict";
import { test } from "bun:test";
import { LibraryCommandSchema, LibraryIndexSchema } from "../src/library";

test("the library index accepts only adventures, systems, and draft", () => {
  const index = { adventures: [], systems: [], draft: null };
  assert.deepEqual(LibraryIndexSchema.parse(index), index);
  assert.equal(LibraryIndexSchema.safeParse({ ...index, extra: [] }).success, false);
});

test("the library index preserves legacy minute-precision UTC last-played timestamps", () => {
  const index = (lastPlayed: string | null) => ({
    adventures: [{
      id: "lantern-vault",
      title: "Lantern Vault",
      system: "freeform",
      character: "Kael",
      artStyle: "",
      lastPlayed,
      art: { enabled: false, status: "off", version: null },
    }],
    systems: [],
    draft: null,
  });

  for (const timestamp of ["2026-12-18T19:10", "2026-12-18T19:10:00+01:00", "2026-12-18T19:60Z"]) {
    assert.equal(LibraryIndexSchema.safeParse(index(timestamp)).success, false, timestamp);
  }
  for (const timestamp of [null, "2026-12-18T19:10:00Z", "2026-12-18T19:10:00.123Z", "2026-12-18T19:10Z"]) {
    const catalog = index(timestamp);
    assert.deepEqual(LibraryIndexSchema.parse(catalog), catalog);
  }
});

test("the library command parser admits exactly the supported actions", () => {
  assert.deepEqual(LibraryCommandSchema.options.map((option) => option.shape.kind.value).sort(),
    ["art", "begin", "chat", "create", "discard", "open"]);
});

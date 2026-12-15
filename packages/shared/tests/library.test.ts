import assert from "node:assert/strict";
import { test } from "bun:test";
import { LibraryCommandSchema, LibraryIndexSchema } from "../src/library";

test("the library index accepts only adventures, systems, and draft", () => {
  const index = { adventures: [], systems: [], draft: null };
  assert.deepEqual(LibraryIndexSchema.parse(index), index);
  assert.equal(LibraryIndexSchema.safeParse({ ...index, extra: [] }).success, false);
});

test("the library command parser admits exactly the supported actions", () => {
  assert.deepEqual([...LibraryCommandSchema.optionsMap.keys()].sort(),
    ["art", "begin", "chat", "create", "discard", "open"]);
});

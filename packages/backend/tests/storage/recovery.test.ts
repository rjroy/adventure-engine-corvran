import { expect, test } from "bun:test";
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Checkpoint, Decision, Document } from "./contract";
import { initialMarkdown, withAdventure } from "./process-fixture";

const worldPath = "world/state.md";
const sheetPath = "characters/miriam/character.md";
const world = { kind: "world" } satisfies Document;
const sheet = { kind: "character-sheet", owner: "miriam" } satisfies Document;
const originalWorld = initialMarkdown[worldPath];
const originalSheet = initialMarkdown[sheetPath];
const openedWorld = "# Library\nThe door stands open.\n";
const openedSheet = "# Miriam\nMiriam left the key in the lock.\n";
const ownerEdit = "# Library\nThe owner notes that the door is painted blue.\n";
const observation = { text: "Miriam opens the door." };
const narration = { id: "narrate-open-door", payload: { recipient: "kael", observation } };

const openDoor: Decision = {
  key: "command-open-door",
  outcome: { opened: true },
  edits: [
    { document: world, before: originalWorld, after: openedWorld },
    { document: sheet, before: originalSheet, after: openedSheet },
  ],
  deliveries: [{ to: "kael", payload: observation }],
  enqueue: [narration],
};

const checkpoints = [
  { label: "durable decision", point: { phase: "decision-recorded" }, files: [originalWorld, originalSheet] },
  { label: "first replacement", point: { phase: "markdown-applied", count: 1 }, files: [openedWorld, originalSheet] },
  { label: "publication", point: { phase: "published" }, files: [openedWorld, openedSheet] },
] satisfies ReadonlyArray<{ label: string; point: Checkpoint; files: string[] }>;

for (const { label, point, files } of checkpoints) {
  test(`recovers one decision and one delivery after process death at ${label}`, async () => {
    await withAdventure(async ({ root, open }) => {
      const disk = () => Promise.all([worldPath, sheetPath].map((path) => readFile(join(root, path), "utf8")));
      const first = await open();
      expect(first.status).toBe("ready");
      expect(await first.checkpoint(openDoor, point)).toEqual(point);
      expect(await disk()).toEqual(files);
      await first.kill();

      const reopened = await open();
      expect(reopened.status).toBe("ready");
      expect(await disk()).toEqual([openedWorld, openedSheet]);
      const published = await reopened.replay("kael");
      expect(published.map(({ payload }) => payload)).toEqual([observation]);

      // Retry the original submission twice. A receipt or cursor must not be regenerated.
      for (let attempt = 0; attempt < 2; attempt++) {
        expect(await reopened.commit(openDoor)).toEqual({ status: "committed", outcome: openDoor.outcome });
        expect(await reopened.replay("kael")).toEqual(published);
        for (const { cursor } of published) expect(await reopened.replay("kael", cursor)).toEqual([]);
      }
      expect(await disk()).toEqual([openedWorld, openedSheet]);
      expect((await reopened.request({ kind: "pending" }, "pending")).work).toEqual([narration]);
    });
  }, 10_000);
}

test("an intervening Markdown edit pauses incomplete recovery without overwriting or publishing", async () => {
  await withAdventure(async ({ root, open }) => {
    const first = await open();
    expect(first.status).toBe("ready");
    expect(await first.checkpoint(openDoor, { phase: "markdown-applied", count: 1 }))
      .toEqual({ phase: "markdown-applied", count: 1 });
    await first.kill();

    const changedSheet = "# Miriam\nThe owner records that the key is lost.\n";
    await writeFile(join(root, sheetPath), changedSheet);
    const reopened = await open();
    expect(await readFile(join(root, sheetPath), "utf8")).toBe(changedSheet);
    expect(await reopened.replay("kael")).toEqual([]);
    expect(reopened.status).toBe("conflict");
    expect(await reopened.commit({ key: "unrelated", outcome: "new work" })).toEqual({ status: "conflict" });
    expect(await readFile(join(root, worldPath), "utf8")).toBe(openedWorld);
  });
}, 10_000);

test("a finished decision never restores old bytes over a later owner edit", async () => {
  await withAdventure(async ({ root, open }) => {
    const first = await open();
    expect(first.status).toBe("ready");
    expect(await first.commit(openDoor)).toEqual({ status: "committed", outcome: openDoor.outcome });
    await first.kill();

    await writeFile(join(root, worldPath), ownerEdit);
    const reopened = await open();
    expect(reopened.status).toBe("ready");
    const readWorld = () => reopened.request({ kind: "markdown", document: world }, "markdown");
    expect((await readWorld()).text).toBe(ownerEdit);
    expect(await reopened.commit(openDoor)).toEqual({ status: "committed", outcome: openDoor.outcome });
    expect((await readWorld()).text).toBe(ownerEdit);
  });
}, 10_000);

test("document IDs cannot read Markdown beyond the adventure through traversal or a symlink", async () => {
  await withAdventure(async ({ sandbox, root, open }) => {
    const outside = join(sandbox, "outside");
    await mkdir(outside);
    await writeFile(join(outside, "character.md"), "# Outside adventure canary\n");
    await symlink(outside, join(root, "characters/escape"), "dir");

    const writer = await open();
    expect(writer.status).toBe("ready");
    const read = async (document: Document) => (await writer.request({ kind: "markdown", document }, "markdown")).text;
    expect(await read(sheet)).toBe(originalSheet);
    expect(await read({ kind: "character-sheet", owner: "../../outside" })).toBeNull();
    expect(await read({ kind: "character-sheet", owner: "escape" })).toBeNull();
  });
}, 10_000);

test("canonical adventure ownership refuses a second process and releases on process death", async () => {
  await withAdventure(async ({ sandbox, root, open }) => {
    const first = await open();
    expect(first.status).toBe("ready");
    const alias = join(sandbox, "same-adventure");
    await symlink(root, alias, "dir");

    const contender = await open(alias);
    // If admitted, exercise this writer with a real mutation so a red result is
    // evidence of two writable handles, not a missing lock API.
    if (contender.status === "ready") {
      await contender.commit({ key: "contender", outcome: null, deliveries: [{ to: "kael", payload: "intruder" }] });
    }
    expect(await first.commit(openDoor)).toEqual({ status: "committed", outcome: openDoor.outcome });
    expect((await first.replay("kael")).map(({ payload }) => payload)).toEqual([observation]);
    expect(contender.status).toBe("busy");
    await first.kill();
    const successor = await open(alias);
    expect(successor.status).toBe("ready");
    expect(await successor.commit(openDoor)).toEqual({ status: "committed", outcome: openDoor.outcome });
    expect((await successor.replay("kael")).map(({ payload }) => payload)).toEqual([observation]);
  });
}, 10_000);

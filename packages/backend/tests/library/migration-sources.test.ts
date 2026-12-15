import assert from "node:assert/strict";
import { link, lstat, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "bun:test";
import { collectLegacySources, discoverLegacy } from "../../src/library/legacy";

const characterIndex = "# Test Scout\n\n[Full sheet](characters/scout.md)\n";
const sheet = "# Test Scout\n\nHP: 7/11\n";
const worldIndex = "# Test Adventure\n";
const adventure = "test-adventure";

async function put(root: string, path: string, text: string) {
  const file = join(root, path);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, text, { mode: 0o600 });
}

async function withStory(run: (fixture: {
  root: string;
  sources: string[];
  story: string;
  selected: string;
}) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), "corvran-migration-sources-"));
  try {
    const sources = [join(root, "legacy")];
    const story = join(sources[0], adventure);
    await put(story, "character.md", characterIndex);
    await put(story, "characters/scout.md", sheet);
    await put(story, "world.md", worldIndex);
    const [entry] = await discoverLegacy(sources);
    assert.ok(entry);
    await run({ root, sources, story, selected: entry.id });
  } finally {
    await rm(root, { recursive: true, force: true });
    await assert.rejects(lstat(root), { code: "ENOENT" });
  }
}

const linuxTest = test.skipIf(process.platform !== "linux");

linuxTest("collects individual legacy documents verbatim and keeps recognized journals separate", async () => {
  await withStory(async ({ root, sources, story, selected }) => {
    const world = [
      worldIndex,
      "[Chronicle](lore/chronicle.md) `places/gate.md` [Again](./lore/chronicle.md)",
      "[Witness](characters/witness.md)",
      "[Outside](../outside.md) [Remote](https://invalid.test/lore/remote.md)",
      "[Scout's notes](characters/scout/journal.md) [Other notes](characters/witness/journal.md)",
      "",
    ].join("\n");
    const chronicle = "# Chronicle\n\nEarly clue: the moon key.\n"
      + "A café stands beside the stone bridge.\n".repeat(4_600)
      + "\nFinal clue: the copper seal.\n";
    const gate = "# Gate\n\nSee [Unlisted](places/unlisted.md).\n";
    const witness = "# Witness\n\nThe keeper saw the bridge open.\n";
    const history = "# Current history\r\n\r\n**Player:** I inspect the gate.\r\n";
    const scene = "# Scene 001\n\nThe party crossed the bridge.\n";
    const archived = "# Archived transcript\n\nThe party left the inn.\n";
    const journal = "# Scout's journal\n\nSYNTHETIC_SCOUT_PRIVATE_BELIEF\n";
    const files = {
      "character.md": characterIndex,
      "characters/scout.md": sheet,
      "world.md": world,
      "lore/chronicle.md": chronicle,
      "places/gate.md": gate,
      "characters/witness.md": witness,
      "history.md": history,
      "past/scene-001.md": scene,
      "past/1700000000000-history.md": archived,
      "characters/scout/journal.md": journal,
      "characters/witness/journal.md": "SYNTHETIC_UNMAPPED_PRIVATE_BELIEF\n",
      "past/world-001.md": "SYNTHETIC_WORLD_BACKUP\n",
      "past/notes.md": "SYNTHETIC_UNLISTED_ARCHIVE\n",
      "places/unlisted.md": "SYNTHETIC_UNLISTED_REFERENCE\n",
      "lore/remote.md": "SYNTHETIC_URL_SUFFIX\n",
    };
    for (const [path, text] of Object.entries(files)) await put(story, path, text);
    await put(sources[0], "outside.md", "SYNTHETIC_OUTSIDE_ADVENTURE\n");
    const otherSource = join(root, "other-legacy");
    await put(otherSource, `${adventure}/character.md`, "# Another Scout\n");
    await put(otherSource, `${adventure}/world.md`, "# Another Adventure\n");
    await put(otherSource, `${adventure}/history.md`, "SYNTHETIC_OTHER_ADVENTURE\n");

    const before = (await readdir(story, { recursive: true })).sort();
    const result = await collectLegacySources([otherSource, ...sources], selected);
    assert.ok(result);
    assert.deepEqual([...result.sources].sort((a, b) => a.path.localeCompare(b.path)), [
      { kind: "character-index", path: "character.md", text: characterIndex },
      { kind: "character-sheet", path: "characters/scout.md", text: sheet },
      { kind: "world-index", path: "world.md", text: world },
      { kind: "world-reference", path: "lore/chronicle.md", text: chronicle },
      { kind: "world-reference", path: "places/gate.md", text: gate },
      { kind: "world-reference", path: "characters/witness.md", text: witness },
      { kind: "history", path: "history.md", text: history },
      { kind: "archive", path: "past/scene-001.md", text: scene },
      { kind: "archive", path: "past/1700000000000-history.md", text: archived },
    ].sort((a, b) => a.path.localeCompare(b.path)));
    assert.deepEqual(result.journals, [{ owner: "scout", path: "characters/scout/journal.md", text: journal }]);
    assert.equal(JSON.stringify(result).includes(root), false, "provenance should be adventure-relative");
    assert.deepEqual((await readdir(story, { recursive: true })).sort(), before);
    for (const [path, text] of Object.entries(files)) {
      assert.equal(await readFile(join(story, path), "utf8"), text, path);
    }
  });
});

linuxTest("allows missing optional history, archives, and recognized journal", async () => {
  await withStory(async ({ sources, story, selected }) => {
    // The recognized owner directory can also exist before a journal is written.
    for (const ownerDirectoryExists of [false, true]) {
      if (ownerDirectoryExists) await mkdir(join(story, "characters/scout"));
      const result = await collectLegacySources(sources, selected);
      assert.ok(result);
      assert.deepEqual(result.sources.map(({ path }) => path).sort(), ["character.md", "characters/scout.md", "world.md"]);
      assert.deepEqual(result.journals, []);
    }
  });
});

linuxTest("collects scene archives in sequence past the three-digit boundary", async () => {
  await withStory(async ({ sources, story, selected }) => {
    const earlier = { kind: "archive", path: "past/scene-999.md", text: "# Scene 999\n" };
    const later = { kind: "archive", path: "past/scene-1000.md", text: "# Scene 1000\n" };
    await put(story, later.path, later.text);
    await put(story, earlier.path, earlier.text);

    const result = await collectLegacySources(sources, selected);
    assert.ok(result);
    assert.deepEqual(result.sources.filter(({ kind }) => kind === "archive"), [earlier, later]);
  });
});

linuxTest("does not treat a missing explicit reference or a directory in place of history as optional", async () => {
  await withStory(async ({ sources, story, selected }) => {
    await put(story, "world.md", `${worldIndex}\n[Missing](lore/missing.md)\n`);
    await mkdir(join(story, "lore"));
    assert.equal(await collectLegacySources(sources, selected), undefined);

    await put(story, "lore/missing.md", "# A recovered reference\n");
    assert.ok(await collectLegacySources(sources, selected));
    await mkdir(join(story, "history.md"));
    assert.equal(await collectLegacySources(sources, selected), undefined);
  });
});

const unsafeEntries = [
  { label: "linked current history", path: "history.md", type: "file" },
  { label: "hard-linked current history", path: "history.md", type: "hardlink" },
  { label: "dangling current history link", path: "history.md", type: "dangling" },
  { label: "linked archive directory", path: "past", type: "dir" },
  { label: "linked archive document", path: "past/scene-001.md", type: "file" },
  { label: "linked journal owner directory", path: "characters/scout", type: "dir" },
  { label: "linked recognized journal", path: "characters/scout/journal.md", type: "file" },
  { label: "linked world reference", path: "lore/chronicle.md", type: "reference" },
] as const;

for (const { label, path, type } of unsafeEntries) {
  linuxTest(`refuses ${label} without returning a partial collection`, async () => {
    await withStory(async ({ root, sources, story, selected }) => {
      const outside = join(root, "outside");
      await put(outside, "note.md", "SYNTHETIC_LINK_TARGET\n");
      await put(outside, "scene-001.md", "SYNTHETIC_OUTSIDE_SCENE\n");
      await put(outside, "journal.md", "SYNTHETIC_OUTSIDE_JOURNAL\n");
      const destination = join(story, path);
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      if (type === "reference") await put(story, "world.md", `${worldIndex}\n[lore](lore/chronicle.md)\n`);
      if (type === "hardlink") {
        await link(join(outside, "note.md"), destination);
      } else {
        const target = type === "dir" ? outside : join(outside, type === "dangling" ? "missing.md" : "note.md");
        await symlink(target, destination);
      }
      assert.equal(await collectLegacySources(sources, selected), undefined);
    });
  });
}

linuxTest("requires the opaque ID of the original directory, not a slug, path, or replacement", async () => {
  await withStory(async ({ root, sources, story, selected }) => {
    for (const invalid of [adventure, story, `../${adventure}`]) {
      assert.equal(await collectLegacySources(sources, invalid), undefined);
    }

    const original = join(root, "original");
    await rename(story, original);
    await symlink(original, story);
    assert.equal(await collectLegacySources(sources, selected), undefined);
    await rm(story);
    await put(story, "character.md", "# Replacement Scout\n");
    await put(story, "world.md", "# Replacement World\n");
    assert.equal(await collectLegacySources(sources, selected), undefined);

    const [replacement] = await discoverLegacy(sources);
    assert.ok(replacement);
    assert.notEqual(replacement.id, selected);
    assert.ok(await collectLegacySources(sources, replacement.id));
  });
});

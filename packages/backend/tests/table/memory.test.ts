import { expect, test } from "bun:test";
import {
  openTable, restoreTable, type Agent, type Participant, type Table, type ToolResult,
} from "../../src/table/index";

const participants: readonly Participant[] = [
  { id: "gm", name: "GM", role: "gm", controller: "agent" },
  { id: "kael", name: "Kael", role: "character", controller: "human" },
  { id: "miriam", name: "Miriam", role: "character", controller: "agent" },
  { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
  { id: "narrator", name: "Narrator", role: "narrator", controller: "agent" },
];

const inviteMiriam: Agent = async ({ call }) => {
  await call({ name: "invite", character: "miriam" });
};

async function takeTurn(table: Table, key: string, character = "miriam") {
  expect(table.submit({
    key, expectedRevision: table.inspect().sceneRevision, intent: { kind: "wait" },
  }).ok).toBe(true);
  expect(await table.step()).toBe("gm");
  expect(await table.step()).toBe(character);
  expect(table.humanView().floor).toBe("human");
}

type MemoryMatch = { id: string; excerpt: string; source?: string };
type SearchResult = ToolResult & { matches?: readonly MemoryMatch[] };

function matches(result: SearchResult | undefined): readonly MemoryMatch[] {
  if (!result?.ok || !result.matches) throw new Error(`Expected search matches, got ${JSON.stringify(result)}`);
  return result.matches;
}

function remembered(table: Table, actor: string) {
  return table.inspect().participants.find(({ participant }) => participant.id === actor)?.memory;
}

test("private memory search selects case-insensitive matches and bounds result count and excerpt size", async () => {
  const promise = "I promised to meet the Glassmaker at dawn.";
  let selective: SearchResult | undefined;
  let broad: SearchResult | undefined;
  let absent: SearchResult | undefined;
  let fullRecord: ToolResult | undefined;
  const table = await openTable({
    system: "freeform", participants,
    agents: {
      gm: inviteMiriam,
      async miriam({ call }) {
        await call({ name: "remember", text: promise });
        for (let i = 0; i < 14; i++) {
          await call({ name: "remember", text: `Lighthouse watch ${i}: ${"the lamp burned steadily. ".repeat(25)}` });
        }
        selective = await call({ name: "search_memory", query: "gLaSsMaKeR" });
        broad = await call({ name: "search_memory", query: "lighthouse" });
        absent = await call({ name: "search_memory", query: "drawbridge" });
        const [match] = matches(selective);
        if (match) fullRecord = await call({ name: "read_memory", id: match.id });
      },
    },
  });

  await takeTurn(table, "search");
  expect(table.systemView("miriam").tools).toEqual(expect.arrayContaining([
    "remember", "search_memory", "read_memory", "update_memory",
  ]));
  expect(matches(selective)).toHaveLength(1);
  expect(fullRecord).toMatchObject({ ok: true, text: promise });
  expect(matches(absent)).toEqual([]);
  const hits = matches(broad);
  expect(hits.length).toBeGreaterThan(0);
  expect(hits.length).toBeLessThanOrEqual(10);
  expect(new Set(hits.map(({ id }) => id)).size).toBe(hits.length);
  for (const { excerpt } of hits) {
    expect(excerpt.length).toBeGreaterThan(0);
    expect(excerpt.length).toBeLessThanOrEqual(200);
  }
});

test("another character and the GM cannot use a known private memory ID", async () => {
  const secret = "The Moonstone is hidden in my boot.";
  const ownNote = "I owe the tailor a favor.";
  let miriamSearch: SearchResult | undefined;
  let caldrisSearch: SearchResult | undefined;
  let caldrisRead: ToolResult | undefined;
  const denied: ToolResult[] = [];
  const table = await openTable({
    system: "freeform", participants,
    agents: {
      async gm({ call }) {
        if (!miriamSearch) {
          await call({ name: "invite", character: "miriam" });
          return;
        }
        const [foreign] = matches(miriamSearch);
        if (!foreign) return;
        denied.push(await call({ name: "search_memory", query: "moonstone" }));
        denied.push(await call({ name: "read_memory", id: foreign.id }));
        denied.push(await call({ name: "update_memory", id: foreign.id, text: "GM overwrite" }));
        await call({ name: "invite", character: "caldris" });
      },
      async miriam({ call }) {
        await call({ name: "remember", text: secret });
        miriamSearch = await call({ name: "search_memory", query: "moonstone" });
      },
      async caldris({ call }) {
        const [foreign] = matches(miriamSearch);
        if (!foreign) return;
        // Caldris has a note in the same slot. A bare array index would let the foreign ID address it.
        await call({ name: "remember", text: ownNote });
        caldrisSearch = await call({ name: "search_memory", query: "moonstone" });
        denied.push(await call({ name: "read_memory", id: foreign.id }));
        denied.push(await call({ name: "update_memory", id: foreign.id, text: "Caldris overwrite" }));
        const [own] = matches(await call({ name: "search_memory", query: "tailor" }));
        if (own) caldrisRead = await call({ name: "read_memory", id: own.id });
      },
    },
  });

  await takeTurn(table, "write");
  expect(matches(miriamSearch)).toHaveLength(1);
  await takeTurn(table, "probe", "caldris");

  expect(matches(caldrisSearch)).toEqual([]);
  expect(caldrisRead).toMatchObject({ ok: true, text: ownNote });
  expect(denied.map(({ ok }) => ok)).toEqual([false, false, false, false, false]);
  expect(JSON.stringify(denied)).not.toContain(secret);
  expect(remembered(table, "miriam")).toEqual([secret]);
  expect(remembered(table, "caldris")).toEqual([ownNote]);
  for (const actor of ["gm", "narrator"]) {
    const { tools } = table.systemView(actor);
    for (const tool of ["remember", "search_memory", "read_memory", "update_memory"]) {
      expect(tools).not.toContain(tool);
    }
  }
});

test("editing a private record keeps its ID and replacement text across Table restore", async () => {
  const initial = "I promised to bring a silver bell.";
  const revised = "I promised to bring a bronze bell.";
  const other = "The glass door faces east.";
  let id: string | undefined;
  let updated: ToolResult | undefined;
  const original = await openTable({
    system: "freeform", participants,
    agents: {
      gm: inviteMiriam,
      async miriam({ call }) {
        await call({ name: "remember", text: initial });
        await call({ name: "remember", text: other });
        const [match] = matches(await call({ name: "search_memory", query: "silver bell" }));
        id = match?.id;
        if (id) updated = await call({ name: "update_memory", id, text: revised });
      },
    },
  });
  await takeTurn(original, "revise");
  if (!id) throw new Error("Search did not return a memory ID");
  expect(updated?.ok).toBe(true);
  expect(remembered(original, "miriam")).toEqual([revised, other]);

  const recordId = id;
  let read: ToolResult | undefined;
  let newMatch: SearchResult | undefined;
  let oldMatch: SearchResult | undefined;
  const restored = await restoreTable(original.inspect(), {
    agents: {
      gm: inviteMiriam,
      async miriam({ call }) {
        read = await call({ name: "read_memory", id: recordId });
        newMatch = await call({ name: "search_memory", query: "bronze bell" });
        oldMatch = await call({ name: "search_memory", query: "silver bell" });
      },
    },
  });
  await takeTurn(restored, "reopen");
  expect(read).toMatchObject({ ok: true, text: revised });
  expect(matches(newMatch).map(({ id }) => id)).toEqual([recordId]);
  expect(matches(oldMatch)).toEqual([]);
});

test("the GM can edit a world note without replacing the briefing, but an AI character cannot access it", async () => {
  const briefing = "The party is waiting at the western gate.";
  const initial = "The watch captain collects a copper toll.";
  const revised = "The watch captain now collects a silver toll.";
  const intrusion = "The watch captain surrendered the gate.";
  let created: ToolResult | undefined;
  let updated: ToolResult | undefined;
  let verified: ToolResult | undefined;
  let found: ToolResult | undefined;
  let injected: ToolResult | undefined;
  const denied: ToolResult[] = [];
  const table = await openTable({
    system: "freeform", participants, world: briefing,
    agents: {
      async gm({ call }) {
        if (created?.ok && created.id) {
          verified = await call({ name: "read_world", id: created.id });
          found = await call({ name: "search_world", query: "silver toll" });
          injected = await call({ name: "search_world", query: "surrendered the gate" });
          return;
        }
        created = await call({ name: "update_world", text: initial });
        if (!created.ok || !created.id) return;
        updated = await call({ name: "update_world", id: created.id, text: revised });
        await call({ name: "invite", character: "miriam" });
      },
      async miriam({ call }) {
        if (!created?.ok || !created.id) return;
        for (const tool of [
          { name: "search_world", query: "silver toll" },
          { name: "read_world", id: created.id },
          { name: "update_world", id: created.id, text: intrusion },
          { name: "update_world", text: intrusion },
        ]) denied.push(await call(tool));
      },
    },
  });
  const requestTurn = async (key: string) => {
    expect(table.submit({
      key, expectedRevision: table.inspect().sceneRevision, intent: { kind: "wait" },
    }).ok).toBe(true);
    expect(await table.step()).toBe("gm");
  };

  await requestTurn("edit-world");
  if (!created?.ok || !created.id) throw new Error(`GM could not create a world note: ${JSON.stringify(created)}`);
  expect(updated?.ok).toBe(true);
  expect(await table.step()).toBe("miriam");
  for (const tool of ["search_world", "read_world", "update_world"]) {
    expect(table.systemView("miriam").tools).not.toContain(tool);
  }
  expect(denied.map(({ ok }) => ok)).toEqual([false, false, false, false]);
  expect(JSON.stringify(denied)).not.toContain("watch captain");

  await requestTurn("verify-world");
  expect(verified).toMatchObject({ ok: true, text: revised });
  expect(matches(found).map(({ id }) => id)).toContain(created.id);
  expect(matches(injected)).toEqual([]);
  expect(table.inspect().world).toBe(briefing);
});

test("direct world read pages retain the source label from search", async () => {
  const source = {
    kind: "world-reference", path: "lore/sluice.md",
    text: `Sluice register\n${"The keeper checked the café gate. ".repeat(100)}\nEnd of register.`,
  };
  let search: ToolResult | undefined;
  const reads: ToolResult[] = [];
  const table = await openTable({
    system: "freeform", participants, worldSources: [source],
    agents: {
      async gm({ call }) {
        search = await call({ name: "search_world", query: "Sluice register" });
        const hit = search.ok ? search.matches?.[0] : undefined;
        if (!hit) return;
        const first = await call({ name: "read_world", id: hit.id });
        reads.push(first);
        if (first.ok && first.nextOffset !== undefined) {
          // A later activation context may contain only this read, not the search.
          reads.push(await call({ name: "read_world", id: hit.id, offset: first.nextOffset }));
        }
        await call({ name: "invite", character: "miriam" });
      },
      async miriam() {},
    },
  });

  await takeTurn(table, "read-world-pages");
  const label = `${source.kind}: ${source.path}`;
  expect(matches(search)).toHaveLength(1);
  expect(matches(search)[0]).toMatchObject({ source: label });
  expect(reads).toHaveLength(2);
  expect(reads[0]).toMatchObject({ ok: true, source: label, nextOffset: expect.any(Number) });
  expect(reads[1]).toMatchObject({ ok: true, source: label });
  const text = reads.map((reply) => reply.ok ? reply.text ?? "" : "").join("");
  expect(text.length).toBeGreaterThan(0);
  expect(source.text.startsWith(text)).toBe(true);
});

test("world search cursors expose later bounded results only to the GM", async () => {
  const query = "lantern tally";
  const privateText = `${query}: I secretly falsified the marks.`;
  const sources = Array.from({ length: 15 }, (_, i) => ({
    kind: "world-reference", path: `lore/watch-${i}.md`,
    text: i === 4 ? "A report about the gate." : `${query} ${i}: ${'The café owes "two wicks". '.repeat(10)}`,
  }));
  const pages: ToolResult[] = [];
  let denied: ToolResult | undefined;
  let characterTurns = 0;
  const table = await openTable({
    system: "freeform", participants, worldSources: sources,
    agents: {
      async gm({ call }) {
        if (characterTurns > 0) {
          let offset: number | undefined;
          for (let i = 0; i < sources.length; i++) {
            const page = await call({ name: "search_world", query, ...(offset === undefined ? {} : { offset }) });
            pages.push(page);
            if (!page.ok || page.nextOffset === undefined || page.nextOffset <= (offset ?? 0)) break;
            offset = page.nextOffset;
          }
        }
        await call({ name: "invite", character: "miriam" });
      },
      async miriam({ call }) {
        if (characterTurns++ === 0) {
          await call({ name: "remember", text: privateText });
          return;
        }
        const first = pages[0];
        if (first?.ok && first.nextOffset !== undefined) {
          denied = await call({ name: "search_world", query, offset: first.nextOffset });
        }
      },
    },
  });

  await takeTurn(table, "private-tally");
  await takeTurn(table, "page-tallies");
  expect(pages.length).toBeGreaterThan(1);
  let previous = 0;
  for (const [i, page] of pages.entries()) {
    const hits = matches(page);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.length).toBeLessThanOrEqual(10);
    expect(Buffer.byteLength(JSON.stringify(JSON.stringify(page)))).toBeLessThanOrEqual(2_400);
    if (!page.ok) throw new Error("World search failed");
    if (i === pages.length - 1) {
      expect(page.nextOffset).toBeUndefined();
    } else {
      expect(Number.isSafeInteger(page.nextOffset)).toBe(true);
      if (page.nextOffset === undefined) throw new Error("World search did not return a cursor");
      expect(page.nextOffset).toBeGreaterThan(previous);
      previous = page.nextOffset;
    }
  }
  expect(pages.flatMap((page) => matches(page).map(({ source }) => source)).sort()).toEqual(
    sources.filter(({ text }) => text.includes(query)).map(({ kind, path }) => `${kind}: ${path}`).sort(),
  );
  expect(JSON.stringify(pages)).not.toContain("falsified");
  expect(denied).toMatchObject({ ok: false });
  expect(JSON.stringify(denied)).not.toContain("two wicks");
});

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

type MemoryMatch = { id: string; excerpt: string };
type SearchResult = ToolResult & { matches?: readonly MemoryMatch[] };

function matches(result: SearchResult | undefined): readonly MemoryMatch[] {
  if (!result?.ok || !result.matches) throw new Error(`Expected memory matches, got ${JSON.stringify(result)}`);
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

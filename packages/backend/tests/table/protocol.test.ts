import { expect, test } from "bun:test";
import { tableTool, type CharacterIntent, type Tool } from "../../src/table/index";

const tools: readonly Tool[] = [
  { name: "observe", to: "kael", text: "You see a key." },
  { name: "update_scene_art", scene: "Paper moons hang from gilded trapezes." },
  { name: "answer", request: "request", text: "Yes." },
  { name: "refuse", request: "request", reason: "The drawer is locked." },
  { name: "adjudicate", request: "request", world: "The drawer opens." },
  { name: "invite", character: "miriam" },
  { name: "advance_scene" },
  { name: "handoff" },
  { name: "remember", text: "I saw a key." },
  { name: "recall" },
  { name: "intent", intent: { kind: "wait" } },
  { name: "read_world" },
  { name: "write_world", text: "The drawer opens." },
  { name: "read_roster" },
  { name: "read_character", character: "kael" },
  { name: "change_character", character: "kael", sheet: "Sheet", text: "Kael changes." },
  { name: "create_character", id: "witness", label: "Witness", sheet: "Sheet" },
  { name: "system_reference", id: "rules" },
  { name: "offer_check", request: "request", difficulty: 14, stakes: "The guard hears you." },
  { name: "roll_check", id: "check" },
  { name: "roll_dice", id: "damage", groups: [{ count: 2, sides: 6, label: "Damage", modifier: 3 }] },
];

test("every Table tool rejects unexpected fields instead of silently stripping them", () => {
  expect(tools.filter((tool) => !tableTool.safeParse(tool).success).map(({ name }) => name)).toEqual([]);
  expect(tools.filter((tool) => tableTool.safeParse({ ...tool, actor: "gm" }).success)
    .map(({ name }) => name)).toEqual([]);
});

test("private memory tool inputs cannot select an owner or a file", () => {
  const calls = [
    { name: "search_memory", query: "key" },
    { name: "read_memory", id: "record-1" },
    { name: "update_memory", id: "record-1", text: "The key is brass." },
  ];
  for (const call of calls) {
    expect(tableTool.safeParse(call).success).toBe(true);
    for (const field of ["actor", "owner", "character", "path"]) {
      expect(tableTool.safeParse({ ...call, [field]: "miriam" }).success).toBe(false);
    }
  }
  expect(tableTool.safeParse({ name: "search_memory", query: "  " }).success).toBe(false);
});

test("a tool rejects unexpected fields on every nested character intent", () => {
  const intents: readonly CharacterIntent[] = [
    { kind: "ask_gm", text: "Is it locked?" },
    { kind: "perform_action", text: "Open the drawer." },
    { kind: "say", text: "Wait here.", to: "miriam" },
    { kind: "request_character_change", text: "Change my oath." },
    { kind: "wait" },
    { kind: "check_response", id: "check", choice: "accept" },
  ];
  expect(intents.filter((intent) => !tableTool.safeParse({ name: "intent", intent }).success)).toEqual([]);
  expect(intents.filter((intent) => tableTool.safeParse({
    name: "intent", intent: { ...intent, from: "miriam" },
  }).success).map(({ kind }) => kind)).toEqual([]);
});

test("adjudication rejects unexpected fields inside targeted observations", () => {
  const tool = { name: "adjudicate", request: "request" };
  const observation = { to: "kael", text: "You see a key." };
  expect(tableTool.safeParse({ ...tool, observations: [observation] }).success).toBe(true);
  expect(tableTool.safeParse({
    ...tool, observations: [observation, { ...observation, alsoTo: "caldris" }],
  }).success).toBe(false);
});

test("scene art accepts 600 characters after trimming, but rejects blank or oversized excerpts", () => {
  const scene = "x".repeat(600);
  expect(tableTool.parse({ name: "update_scene_art", scene: ` ${scene} ` }))
    .toEqual({ name: "update_scene_art", scene });
  expect(tableTool.safeParse({ name: "update_scene_art", scene: " " }).success).toBe(false);
  expect(tableTool.safeParse({ name: "update_scene_art", scene: `${scene}!` }).success).toBe(false);
});

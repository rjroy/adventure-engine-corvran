import { describe, expect, test } from "bun:test";
import { resolveSystem } from "../../src/table/systems";
import { openTable } from "./driver";
import { drain, type PackageFixture } from "./contract";
import { openLibrary } from "./library";

describe("Table system selection", () => {
  for (const { id, name, dice, sheet } of [
    { id: "d20", name: /d20/i, dice: [{ label: "d20", sides: 20 }], sheet: /proficiency bonus/i },
    {
      id: "daggerheart", name: /daggerheart/i,
      dice: [{ label: "hope", sides: 12 }, { label: "fear", sides: 12 }], sheet: /evasion/i,
    },
  ]) {
    test(`discovers ${id} with its own check dice and scoped references`, async () => {
      const system = await resolveSystem(id);
      expect(system.id).toBe(id);
      expect(system.checkDice).toEqual(dice);
      for (const role of ["gm", "character"] as const) {
        expect(system.introduction(role)).toMatch(name);
        expect(system.introduction(role)).not.toContain("mcp__corvran__roll_dice");
        expect(system.reference(role, "character-sheet")).toMatch(sheet);
      }

      const characterRefs = new Set(system.references("character").map((ref) => ref.id));
      const privateRefs = system.references("gm").filter((ref) => !characterRefs.has(ref.id));
      expect(privateRefs.length).toBeGreaterThan(0);
      for (const { id: refId, text } of privateRefs) {
        expect(system.reference("gm", refId)).toBe(text);
        expect(system.reference("character", refId)).toBeNull();
      }
      expect(system.references("narrator")).toEqual([]);
      expect(system.reference("narrator", "character-sheet")).toBeNull();
    });
  }

  test("explicit freeform needs no package", async () => {
    const table = await openLibrary(openTable, { system: "freeform", packages: [] });
    expect((await table.submit({ kind: "wait" })).ok).toBe(true);
    await drain(table);
    expect(table.inspect().floor).toBe("human");
    expect(table.inspect().rolls).toEqual([]);
  });

  test("Apocrypha grants role-scoped references without bleeding into freeform", async () => {
    const apocrypha = await openLibrary(openTable, { system: "apocrypha" });
    const freeform = await openLibrary(openTable, { system: "freeform" });
    for (const table of [apocrypha, freeform]) {
      await table.submit({ kind: "wait" });
      await drain(table);
    }

    const human = await apocrypha.systemView("kael");
    const ai = await apocrypha.systemView("miriam");
    const gm = await apocrypha.systemView("gm");
    const narrator = await apocrypha.systemView("narrator");
    const unruled = await freeform.systemView("gm");
    expect(gm.introduction).toMatch(/Apocrypha/i);
    expect(gm.introduction).not.toContain("mcp__corvran__roll_dice");
    expect(unruled.introduction).not.toMatch(/Apocrypha|Hope die|Fear die/i);
    expect(await unruled.reference("player-rules")).toBeNull();
    expect(unruled.tools).toContain("roll_dice");
    expect(unruled.tools).not.toContain("roll_check");
    expect(gm.tools).toContain("roll_dice");
    expect(gm.tools).toContain("roll_check");
    expect(human.introduction).toMatch(/Apocrypha/i);
    const playerRules = await human.reference("player-rules");
    expect(playerRules).toMatch(/hope/i);
    expect(await ai.reference("player-rules")).toBe(playerRules);
    expect(await gm.reference("adversaries")).toMatch(/adversar/i);
    for (const view of [human, ai, narrator]) {
      expect(await view.reference("adversaries")).toBeNull();
      expect(view.tools).not.toContain("roll_dice");
      expect(view.tools).not.toContain("roll_check");
    }
  });

  const invalidSystems: { caseName: string; packages: PackageFixture[]; reason: RegExp }[] = [
    { caseName: "missing", packages: [], reason: /not installed|no matching|not found|missing/i },
    {
      caseName: "ambiguous",
      packages: [{ directory: "first", id: "apocrypha" }, { directory: "second", id: "apocrypha" }],
      reason: /duplicate|ambiguous/i,
    },
    {
      caseName: "incompatible",
      packages: [{ directory: "apocrypha", id: "apocrypha", version: 999 }],
      reason: /version|incompatible|unsupported/i,
    },
    {
      caseName: "escaping reference",
      packages: [{ directory: "apocrypha", id: "apocrypha", bootstrap: "../outside.md" }],
      reason: /path|outside|escape|reference/i,
    },
  ];

  for (const { caseName, packages, reason } of invalidSystems) {
    test(`rejects a selected ${caseName} system instead of falling back`, async () => {
      const result = await openTable({ system: "apocrypha", packages });
      if (result.ok) throw new Error(`The ${caseName} system unexpectedly opened`);
      expect(result.reason).toMatch(reason);
    });
  }

  test("Apocrypha records one Hope/Fear pair only after the revised stakes are accepted", async () => {
    const draw = [0.75, 0.25];
    let draws = 0;
    const prematureRolls: boolean[] = [];
    const table = await openLibrary(openTable, {
      system: "apocrypha",
      random: () => draw[draws++] ?? 0,
      scripts: {
        async gm({ request, call }) {
          if (!request) return;
          const { intent } = request;
          if (intent.kind === "perform_action" || (intent.kind === "check_response" && intent.choice === "negotiate")) {
            const offered = await call({
              name: "offer_check", request: request.id,
              stakes: intent.kind === "perform_action" ? "The guard hears a failed attempt." : "A failed attempt leaves a scratch.",
              difficulty: 14,
            });
            if (offered.id) prematureRolls.push((await call({ name: "roll_check", id: offered.id })).ok);
          } else if (intent.kind === "check_response" && intent.choice === "accept") {
            await call({ name: "roll_check", id: intent.id });
            await call({ name: "roll_check", id: intent.id }); // same check, not a new attempt
          }
          if (intent.kind === "check_response" && intent.choice === "decline") {
            prematureRolls.push((await call({ name: "roll_check", id: intent.id })).ok);
          }
          await call({ name: "handoff" });
        },
      },
    });

    const attempt = { kind: "perform_action", text: "Open the drawer quietly." } as const;
    await table.submit(attempt);
    await drain(table);
    const [first] = table.inspect().checks;
    expect(first).toMatchObject({ difficulty: 14, stakes: "The guard hears a failed attempt." });
    expect(prematureRolls).toEqual([false]);
    expect(draws).toBe(0);
    expect(table.inspect().rolls).toEqual([]);

    await table.submit({ kind: "check_response", id: first.id, choice: "decline" });
    await drain(table);
    expect(prematureRolls).toEqual([false, false]);
    expect(draws).toBe(0);
    expect(table.inspect().rolls).toEqual([]);

    await table.submit(attempt);
    await drain(table);
    const second = table.inspect().checks.at(-1);
    if (!second) throw new Error("The new attempt did not expose its proposed check");
    await table.submit({ kind: "check_response", id: second.id, choice: "negotiate", text: "Can it just leave a scratch?" });
    await drain(table);
    const revised = table.inspect().checks.find((check) => check.stakes === "A failed attempt leaves a scratch.");
    expect(revised).toMatchObject({ difficulty: 14 });
    expect(draws).toBe(0);
    expect(table.inspect().rolls).toEqual([]);

    if (!revised) throw new Error("The negotiated offer was not presented");
    const accept = { kind: "check_response", id: revised.id, choice: "accept" } as const;
    expect((await table.submit(accept, "accept-once")).ok).toBe(true);
    await drain(table);
    expect((await table.submit(accept, "accept-once")).ok).toBe(true);
    await drain(table);
    expect(draws).toBe(2);
    expect(table.inspect().rolls).toEqual([{
      check: revised.id, dice: [{ label: "hope", value: 10 }, { label: "fear", value: 4 }],
    }]);
  });
});

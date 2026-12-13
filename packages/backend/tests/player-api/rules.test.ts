import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PlayerErrorSchema, PlayerSnapshotSchema } from "@corvran/shared";
import { z } from "zod";
import { openGame } from "../../src/game";
import { createPlayerApp } from "../../src/player-api";
import { openStore } from "../../src/storage";

const browserOrigin = "http://localhost:3000";
const authority = "localhost:4312";
const human = { id: "kael", name: "Kael", role: "character", controller: "human" } as const;
const apocrypha = new URL("../../../../plugins/apocrypha-system/", import.meta.url);
const manifestSchema = z.object({
  introductions: z.object({ character: z.string() }),
  references: z.array(z.object({ id: z.string(), path: z.string(), roles: z.array(z.string()) })),
});

async function withPlayerApp(
  system: "apocrypha" | "freeform",
  verify: (app: ReturnType<typeof createPlayerApp>, characterIntroduction: string) => Promise<void>,
) {
  const root = await mkdtemp(join(tmpdir(), "corvran-player-rules-"));
  try {
    const opened = await openStore(root);
    if (opened.status === "busy") throw new Error("The test adventure unexpectedly has an owner");
    const { store } = opened;
    try {
      expect(opened.status).toBe("ready");
      let providerCalls = 0;
      const game = await openGame({
        adventureID: "player-rules",
        system,
        store,
        provider: {
          baseURL: "http://unused.invalid/v1",
          apiKey: "unused",
          model: "unused",
          fetch() {
            providerCalls++;
            return Promise.reject(new Error("Reading player rules must not call a model"));
          },
        },
        participants: [{ id: "gm", name: "GM", role: "gm", controller: "agent" }, human],
      });
      try {
        const app = createPlayerApp({ game: game.player, browserOrigin, authority });
        await verify(app, game.table.systemView(human.id).introduction);
        expect(providerCalls).toBe(0);
      } finally {
        await game.close();
      }
    } finally {
      store.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function requestSnapshot(app: ReturnType<typeof createPlayerApp>, query = "") {
  return app.request(`http://${authority}/player/snapshot${query}`, { headers: { Origin: browserOrigin } });
}

async function readSnapshot(app: ReturnType<typeof createPlayerApp>) {
  const response = await requestSnapshot(app);
  expect(response.status).toBe(200);
  const body: unknown = await response.json();
  const snapshot = PlayerSnapshotSchema.parse(body);
  expect(body).toEqual(snapshot);
  expect(snapshot.character).toEqual({ id: human.id, name: human.name });
  return snapshot;
}

const linuxTest = test.skipIf(process.platform !== "linux");

linuxTest("Apocrypha snapshot includes the full character introduction and only character references", async () => {
  const manifest = manifestSchema.parse(await Bun.file(new URL("table-system.json", apocrypha)).json());
  const introduction = await Bun.file(new URL(manifest.introductions.character, apocrypha)).text();
  const references = await Promise.all(manifest.references
    .filter(({ roles }) => roles.includes("character"))
    .map(async ({ id, path }) => ({ id, text: await Bun.file(new URL(path, apocrypha)).text() })));
  expect(references.map(({ id }) => id)).toContain("player-rules");
  expect(manifest.references.some(({ id, roles }) => id === "gm-guide" && !roles.includes("character"))).toBe(true);

  await withPlayerApp("apocrypha", async (app) => {
    const denied = await requestSnapshot(app, "?role=gm&reference=gm-guide");
    expect(denied.status).toBe(400);
    const rawDenial = await denied.text();
    expect(rawDenial).not.toContain("gm-guide");
    expect(PlayerErrorSchema.parse(JSON.parse(rawDenial)).error.code).toBe("invalid_request");

    const snapshot = await readSnapshot(app);
    expect(snapshot).toHaveProperty("rules.introduction", introduction);
    expect(snapshot).toHaveProperty("rules.references", expect.arrayContaining(references));
    expect(snapshot).toHaveProperty("rules.references.length", references.length);
  });
});

linuxTest("freeform snapshot does not expose any package references", () =>
  withPlayerApp("freeform", async (app, characterIntroduction) => {
    const snapshot = await readSnapshot(app);
    if ("rules" in snapshot) {
      expect(snapshot.rules).toEqual({ introduction: characterIntroduction, references: [] });
    }
  }));

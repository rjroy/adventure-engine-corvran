import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  openTable as openProductionTable, SYSTEM_MANIFEST, type Agent, type Participant, type Table,
} from "../../src/table/index";
import { actors, type OpenTable, type PackageFixture, type TableDriver } from "./contract";
import { library } from "./library";

const apocryphaDirectory = fileURLToPath(new URL(
  "../../../../plugins/apocrypha-system/", import.meta.url,
));

const participants: readonly Participant[] = [
  { id: "gm", name: "GM", role: "gm", controller: "agent" },
  { id: "kael", name: "Kael", role: "character", controller: "human" },
  { id: "miriam", name: "Miriam", role: "character", controller: "agent" },
  { id: "caldris", name: "Caldris", role: "character", controller: "agent" },
  { id: "guard", name: "Guard", role: "character", controller: "agent" },
  { id: "narrator", name: "Narrator", role: "narrator", controller: "agent" },
];

async function writePackage(root: string, fixture: PackageFixture): Promise<string> {
  const directory = join(root, fixture.directory);
  await mkdir(directory);
  await Promise.all([
    writeFile(join(directory, SYSTEM_MANIFEST), JSON.stringify({
      id: fixture.id,
      version: fixture.version ?? 1,
      bootstrap: fixture.bootstrap ?? "bootstrap.md",
      introductions: { character: "player.md" },
      references: [],
      capabilities: [],
    })),
    writeFile(join(directory, "bootstrap.md"), "# Test GM introduction\n"),
    writeFile(join(directory, "player.md"), "# Test player introduction\n"),
  ]);
  return directory;
}

export const openTable: OpenTable = async ({ system, scripts, random, activationBudget, packages }) => {
  const agents: Partial<Record<string, Agent>> = {};
  for (const actor of actors) {
    const script = scripts?.[actor];
    if (script) {
      agents[actor] = (activation) => script({
        request: activation.request,
        inbox: activation.inbox.map(({ text }) => text),
        memory: activation.memory,
        call: (tool) => activation.call(tool),
      });
    }
  }

  async function open(packageDirectories: readonly string[]): ReturnType<OpenTable> {
    let table: Table;
    try {
      table = await openProductionTable({
        system, participants, world: library.world, packageDirectories, agents, random, activationBudget,
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return { ok: false, reason: error.message };
    }

    let nextKey = 0;
    const driver: TableDriver = {
      submit(intent, key = `fixture-${++nextKey}`) {
        return Promise.resolve(table.submit({ key, expectedRevision: table.inspect().sceneRevision, intent }));
      },
      async step() {
        const id = await table.step();
        if (id === null) return null;
        const actor = actors.find((candidate) => candidate === id);
        if (!actor) throw new Error(`Unexpected fixture actor: ${id}`);
        return actor;
      },
      pause() {
        table.pause();
        return Promise.resolve();
      },
      resume() {
        table.resume();
        return Promise.resolve();
      },
      inspect() {
        const state = table.inspect();
        function record(actor: string) {
          const entry = state.participants.find(({ participant }) => participant.id === actor);
          if (!entry) throw new Error(`Missing fixture actor: ${actor}`);
          return entry;
        }
        function inbox(actor: string) {
          return record(actor).inbox.map(({ text }) => text);
        }
        return {
          inboxes: {
            gm: inbox("gm"), kael: inbox("kael"), miriam: inbox("miriam"),
            caldris: inbox("caldris"), guard: inbox("guard"), narrator: inbox("narrator"),
          },
          memories: {
            kael: record("kael").memory, miriam: record("miriam").memory,
            caldris: record("caldris").memory, guard: record("guard").memory,
          },
          world: state.world,
          pending: state.pending,
          floor: state.floor,
          pauseReason: state.pauseReason,
          checks: state.checks,
          rolls: state.rolls,
        };
      },
      systemView(actor) {
        const view = table.systemView(actor);
        return Promise.resolve({
          introduction: view.introduction,
          // The fixture uses "roll_dice" as its name for the dice capability.
          tools: view.tools.map((tool) => tool === "roll_check" ? "roll_dice" : tool),
          reference(kind) { return Promise.resolve(view.reference(kind)); },
        });
      },
    };
    return { ok: true, table: driver };
  }

  if (!packages) return open([apocryphaDirectory]);
  if (!packages.length) return open([]);

  const sandbox = await mkdtemp(join(tmpdir(), "corvran-table-system-"));
  try {
    await writeFile(join(sandbox, "outside.md"), "# Outside the package\n");
    const directories = await Promise.all(packages.map((fixture) => writePackage(sandbox, fixture)));
    return await open(directories);
  } finally {
    // The resolver loads all package material before open returns.
    await rm(sandbox, { recursive: true, force: true });
  }
};

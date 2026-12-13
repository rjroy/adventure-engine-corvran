import { expect, test } from "bun:test";
import { openStore, type Store } from "../../src/storage";
import { initialMarkdown, withAdventure } from "./process-fixture";

async function withStore(root: string, run: (store: Store) => Promise<void>) {
  const opened = await openStore(root);
  if (opened.status === "busy") throw new Error("Fixture adventure was locked");
  try {
    expect(opened.status).toBe("ready");
    await run(opened.store);
  } finally {
    opened.store.close();
  }
}

async function expectRejection(operation: Promise<unknown>, label: string) {
  try {
    await operation;
  } catch (error) {
    expect(error).toBeInstanceOf(Error);
    return;
  }
  throw new Error(`Expected ${label} to reject, but it resolved`);
}

const active = { id: "active", payload: "awaiting adjudication" };
const finished = { id: "finished", payload: "prior adjudication" };
const seed = { key: "seed", outcome: null, enqueue: [active, finished] };
const finish = { key: "finish", outcome: "finished", complete: [finished.id] };

for (const { label, complete } of [
  { label: "the same work twice in one decision", complete: [active.id, active.id] },
  { label: "previously completed work", complete: [active.id, finished.id] },
  { label: "unknown work", complete: [active.id, "unknown"] },
]) {
  test(`ST-02 rejects completing ${label} before any decision effects`, async () => {
    await withAdventure(async ({ root }) => {
      await withStore(root, async (store) => {
        expect(await store.commit(seed)).toEqual({ status: "committed", outcome: null });
        expect(await store.commit(finish)).toEqual({ status: "committed", outcome: finish.outcome });
        const original = initialMarkdown["world/state.md"];
        const world = { kind: "world" } as const;
        const key = "attempt-completion";
        const checkpoints: string[] = [];
        const rejection = store.commit({
          key, complete, outcome: "invalid completion",
          edits: [{ document: world, before: original, after: "# Invalid completion\n" }],
          enqueue: [{ id: "invalid-next-work", payload: null }],
          deliveries: [{ to: "kael", payload: "Invalid completion" }],
        }, ({ phase }) => { checkpoints.push(phase); });
        await expectRejection(rejection, "invalid completion");
        expect(checkpoints).toEqual([]);
        expect(await store.pending()).toEqual([active]);
        expect(await store.readMarkdown(world)).toBe(original);
        expect(await store.replay("kael", 0)).toEqual([]);
        expect(await store.commit({ key, complete: [active.id], outcome: "valid completion" }))
          .toEqual({ status: "committed", outcome: "valid completion" });
        expect(await store.pending()).toEqual([]);
      });
    });
  });
}

for (const { label, workId, operationId } of [
  { label: "completed", workId: finished.id, operationId: "roll-2" },
  { label: "unknown", workId: "unknown", operationId: "roll-1" },
]) {
  test(`ST-02 rejects a new roll for ${label} work without drawing but replays an existing receipt`, async () => {
    await withAdventure(async ({ root }) => {
      const result = { hope: 7, fear: 3 };
      await withStore(root, async (store) => {
        expect(await store.commit(seed)).toEqual({ status: "committed", outcome: null });
        expect(await store.once(finished.id, "roll-1", () => result)).toEqual(result);
        expect(await store.commit(finish)).toEqual({ status: "committed", outcome: finish.outcome });
      });

      await withStore(root, async (store) => {
        let draws = 0;
        const draw = () => {
          draws++;
          return { hope: 1, fear: 12 };
        };
        expect(await store.once(finished.id, "roll-1", draw)).toEqual(result);
        await expectRejection(store.once(workId, operationId, draw), "invalid roll");
        expect(draws).toBe(0);
        expect(await store.pending()).toEqual([active]);
      });
    });
  });
}

import { rollDice } from "../../src/services/dice-tool";
import { openStore } from "../../src/storage";
import type { OpenStore, Store } from "./contract";
import type { Request, Response } from "./process-protocol";

const openWriter: OpenStore = openStore;
let store: Store | undefined;
let opening = false;

function send(message: Response) {
  if (!process.send) throw new Error("Storage fixture requires Bun IPC");
  process.send(message);
}

async function dispatch(request: Request): Promise<Response> {
  if (request.kind === "open") {
    if (opening) throw new Error("Open a fresh process for each ownership attempt");
    opening = true;
    const result = await openWriter(request.root);
    if (result.status !== "busy") store = result.store;
    return { kind: "opened", status: result.status };
  }

  if (!store) throw new Error("Request sent to a process without an open store");
  switch (request.kind) {
    case "commit": {
      const result = await store.commit(request.decision, async (point) => {
        const stopAt = request.stopAt;
        if (stopAt?.phase !== point.phase) return;
        if (point.phase === "markdown-applied" &&
            (stopAt.phase !== "markdown-applied" || stopAt.count !== point.count)) return;
        send({ kind: "checkpoint", point });
        // No cleanup or close: the parent kills this process at the observed boundary.
        await new Promise<never>(() => {});
      });
      return { kind: "committed", result };
    }
    case "pending":
      return { kind: "pending", work: await store.pending() };
    case "markdown":
      return { kind: "markdown", text: await store.readMarkdown(request.document, request.scope) };
    case "replay":
      return { kind: "replay", items: await store.replay(request.recipient, request.after) };
    case "roll": {
      let draws = 0;
      const result = await store.once(request.workId, request.operationId, () => {
        const roll = rollDice({ groups: [
          { n: 1, d: 12, label: "hope" },
          { n: 1, d: 12, label: "fear" },
        ] }, () => {
          draws++;
          return request.random;
        });
        return {
          groups: roll.groups.map(({ label, rolls }) => ({ label: label ?? "", rolls })),
          modifier: roll.modifier,
          total: roll.total,
        };
      });
      return { kind: "roll", result, draws };
    }
  }
}

// The parent fixture sends one request at a time over private IPC.
process.on("message", (request) => {
  void dispatch(request as Request).then(send, (error: unknown) => {
    send({ kind: "error", message: error instanceof Error ? error.message : String(error) });
  });
});

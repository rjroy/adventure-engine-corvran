import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Checkpoint, Decision } from "./contract";
import type { Request, Response } from "./process-protocol";

const worker = fileURLToPath(new URL("./storage-worker.ts", import.meta.url));
const timeoutMs = 2_500;

function spawnWriter(cwd: string) {
  let receive: ((response: Response) => void) | undefined;
  let stopped: Promise<void> | undefined;
  const child = Bun.spawn([process.execPath, worker], {
    cwd,
    env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd },
    stdout: "inherit",
    stderr: "inherit",
    ipc(message) { receive?.(message as Response); },
  });
  let exited = false;
  void child.exited.then(() => { exited = true; });

  async function request<K extends Exclude<Response["kind"], "error">>(
    payload: Request, expected: K,
  ): Promise<Extract<Response, { kind: K }>> {
    if (receive) throw new Error("Previous storage request is still in flight");
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        new Promise<Response>((resolve, reject) => {
          receive = resolve;
          timer = setTimeout(() => reject(new Error(`Storage worker timed out on ${payload.kind}`)), timeoutMs);
          child.send(payload);
        }),
        child.exited.then((code) => { throw new Error(`Storage worker exited ${code} on ${payload.kind}`); }),
      ]);
      if (response.kind === "error") throw new Error(response.message);
      if (response.kind !== expected) throw new Error(`Expected ${expected}, received ${JSON.stringify(response)}`);
      return response as Extract<Response, { kind: K }>;
    } finally {
      clearTimeout(timer);
      receive = undefined;
    }
  }

  return {
    request,
    async commit(decision: Decision) {
      return (await request({ kind: "commit", decision }, "committed")).result;
    },
    async checkpoint(decision: Decision, stopAt: Checkpoint) {
      return (await request({ kind: "commit", decision, stopAt }, "checkpoint")).point;
    },
    async replay(recipient: string, after = 0) {
      return (await request({ kind: "replay", recipient, after }, "replay")).items;
    },
    kill() {
      return stopped ??= (async () => {
        if (!exited) child.kill("SIGKILL");
        await child.exited;
      })();
    },
  };
}

export async function withAdventure(run: (fixture: {
  sandbox: string;
  root: string;
  open(this: void, alias?: string): Promise<ReturnType<typeof spawnWriter> & { status: "ready" | "conflict" | "busy" }>;
}) => Promise<void>) {
  const sandbox = await mkdtemp(join(tmpdir(), "corvran-storage-"));
  const root = join(sandbox, "adventure");
  const writers: ReturnType<typeof spawnWriter>[] = [];
  try {
    for (const [relative, text] of Object.entries(initialMarkdown)) {
      const path = join(root, relative);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, text);
    }
    await run({
      sandbox,
      root,
      async open(this: void, alias = root) {
        const writer = spawnWriter(sandbox);
        writers.push(writer);
        const { status } = await writer.request({ kind: "open", root: alias }, "opened");
        return { ...writer, status };
      },
    });
  } finally {
    await Promise.all(writers.map((writer) => writer.kill()));
    await rm(sandbox, { recursive: true, force: true });
  }
}

export const initialMarkdown = {
  "world/state.md": "# Library\nThe door is barred.\n",
  "characters/miriam/character.md": "# Miriam\nMiriam holds the key.\n",
};

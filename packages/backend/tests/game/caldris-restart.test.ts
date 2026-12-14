import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

async function runDaemon(phase: "record" | "resume", root: string) {
  const daemon = Bun.spawn(
    [process.execPath, "--no-install", "--no-env-file", join(import.meta.dir, "caldris-daemon.ts"), phase, root],
    { stdin: "ignore", stdout: "ignore", stderr: "pipe", signal: AbortSignal.timeout(60_000) },
  );
  const [exit, stderr] = await Promise.all([daemon.exited, new Response(daemon.stderr).text()]);
  expect(exit, `${phase} daemon failed:\n${stderr}`).toBe(0);
}

test.skipIf(process.platform !== "linux")(
  "the SDK cast resumes a private suspicion after daemon exit without telling the GM or player",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "corvran-caldris-"));
    try {
      await runDaemon("record", root);
      await runDaemon("resume", root);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  130_000,
);

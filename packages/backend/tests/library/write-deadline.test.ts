import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spyOn, test } from "bun:test";
import { openCatalog } from "../../src/library/catalog";

const origin = "http://127.0.0.1:3000";

test.skipIf(process.platform !== "linux")("catalog writes observe the deadline, request cancellation, and daemon shutdown", async () => {
  const root = await mkdtemp(join(tmpdir(), "aec-write-"));
  const shutdown = new AbortController();
  try {
    const catalog = await openCatalog({
      authority: new URL(origin).host, browserOrigin: origin, root: undefined,
      socketPath: join(root, "unused.sock"),
      mode: "fixture", library: { root, testRoot: root, hasProfileSave: false },
      game: { adventureID: "deadline-fixture", system: "freeform", packageDirectories: [], participants: [] },
    }, shutdown.signal);
    try {
      function post(signal?: AbortSignal) {
        return catalog.fetch(new Request(`${origin}/library`, {
          method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
          body: JSON.stringify({ kind: "begin", system: "not-installed" }), signal,
        }));
      }

      let elapsedMs = 84_999;
      const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
        ms <= elapsedMs ? AbortSignal.abort(new DOMException("Fixture deadline", "TimeoutError")) :
          new AbortController().signal);
      try {
        assert.equal((await post()).status, 400, "The write reaches validation before the deadline");
        elapsedMs = 85_000;
        assert.equal((await post()).status, 503, "The write expires at the deadline");
        elapsedMs = 0;
        assert.equal((await post(AbortSignal.abort())).status, 503, "Request cancellation blocks the write");
        shutdown.abort();
        assert.equal((await post()).status, 503, "Daemon shutdown blocks the write");
      } finally {
        timeout.mockRestore();
      }
    } finally {
      await catalog.close();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
    await assert.rejects(lstat(root), { code: "ENOENT" });
  }
});

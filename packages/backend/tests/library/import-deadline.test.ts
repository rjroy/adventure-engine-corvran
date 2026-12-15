import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { spyOn, test } from "bun:test";
import type { LibraryCommand } from "@corvran/shared";
import { openCatalog } from "../../src/library/catalog";

const origin = "http://127.0.0.1:3000";
const uninstalled = "not-installed";
const importCommand: LibraryCommand = {
  kind: "import", legacyId: "legacy-fixture", system: uninstalled,
  title: "Ruins", character: "Scout", artEnabled: false, artStyle: "",
};
const beginCommand: LibraryCommand = { kind: "begin", system: uninstalled };

test.skipIf(process.platform !== "linux")("daemon gives import extra time without relaxing other writes or dropping cancellation", async () => {
  const root = await mkdtemp("/tmp/opencode/corvran-import-deadline-");
  const shutdown = new AbortController();
  let catalog: Awaited<ReturnType<typeof openCatalog>> | undefined;
  try {
    const ready = await openCatalog({
      authority: new URL(origin).host, browserOrigin: origin, root: undefined,
      socketPath: join(root, "unused.sock"), legacySocket: join(root, "unused-legacy.sock"),
      mode: "fixture", library: { root, sources: [], testRoot: root, hasProfileSave: false },
      game: { adventureID: "deadline-fixture", system: "freeform", packageDirectories: [], participants: [] },
    }, shutdown.signal);
    catalog = ready;
    function post(command: LibraryCommand, signal?: AbortSignal) {
      return ready.fetch(new Request(`${origin}/library`, {
        method: "POST", headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(command), signal,
      }));
    }

    // Simulate a write which has already waited this long when it gets its turn.
    let elapsedMs = 84_999;
    const timeout = spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
      ms <= elapsedMs ? AbortSignal.abort(new DOMException("Fixture deadline", "TimeoutError")) :
        new AbortController().signal);
    try {
      assert.equal((await post(beginCommand)).status, 400, "ordinary write reaches validation before 85s");
      elapsedMs = 85_000;
      assert.equal((await post(beginCommand)).status, 503, "ordinary write expires at 85s");

      // A validation reply proves dispatch happened after the old cap. Deliberately
      // stop before migration so this test cannot fail due to a migration prompt.
      elapsedMs = 86_000;
      const imported = await post(importCommand);
      assert.equal(imported.status, 400, "import still reaches its handler after 85s");
      assert.deepEqual(await imported.json(), { error: "Select an installed system." });

      const cancelled = new AbortController();
      cancelled.abort();
      assert.equal((await post(importCommand, cancelled.signal)).status, 503, "request cancellation blocks import");

      shutdown.abort();
      assert.equal((await post(importCommand)).status, 503, "daemon shutdown blocks import");
    } finally {
      timeout.mockRestore();
    }
  } finally {
    try {
      await catalog?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
      await assert.rejects(lstat(root), { code: "ENOENT" });
    }
  }
});

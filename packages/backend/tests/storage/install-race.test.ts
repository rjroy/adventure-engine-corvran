import { expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openStore, type OpenOptions } from "../../src/storage";
import type { Document } from "./contract";
import { initialMarkdown, withAdventure } from "./process-fixture";

const cases = [
  {
    label: "overwrites an existing file",
    path: "world/state.md",
    document: { kind: "world" },
    before: initialMarkdown["world/state.md"],
  },
  {
    label: "creates a previously absent file",
    path: "characters/miriam/journal.md",
    document: { kind: "character-journal", owner: "miriam" },
    before: null,
  },
] satisfies ReadonlyArray<{ label: string; path: string; document: Document; before: string | null }>;

for (const { label, path, document, before } of cases) {
  test(`ST-01 preserves an owner edit that ${label} just before Markdown installation`, async () => {
    await withAdventure(async ({ root }) => {
      const fullPath = join(root, path);
      const ownerText = "# Written by the owner during installation\n";
      let interpositions = 0;
      // Planned narrow hook: after the final pre-install comparison (if
      // present), immediately before attempting to install the staged file.
      const options: OpenOptions & { beforeMarkdownInstall: () => void } = {
        beforeMarkdownInstall() {
          interpositions++;
          if (before === null) {
            expect(existsSync(fullPath)).toBe(false);
            writeFileSync(fullPath, ownerText, { flag: "wx" });
          } else {
            expect(readFileSync(fullPath, "utf8")).toBe(before);
            writeFileSync(fullPath, ownerText);
          }
        },
      };
      const opened = await openStore(root, options);
      if (opened.status === "busy") throw new Error("Fixture adventure was locked");
      const { store } = opened;
      try {
        expect(opened.status).toBe("ready");
        const result = await store.commit({
          key: "raced-edit", outcome: "updated",
          edits: [{ document, before, after: "# Staged by the daemon\n" }],
          enqueue: [{ id: "on-update", payload: null }],
          deliveries: [{ to: "miriam", payload: "Document changed" }],
        });
        expect(interpositions).toBe(1);
        expect(readFileSync(fullPath, "utf8")).toBe(ownerText);
        expect(result).toEqual({ status: "conflict" });
        expect(await store.pending()).toEqual([]);
        expect(await store.replay("miriam", 0)).toEqual([]);
      } finally {
        store.close();
      }
    });
  });
}

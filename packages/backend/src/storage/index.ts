import { closeSync } from "node:fs";
import {
  applyMarkdown, canReadMarkdown, cleanReplacement, documentPath, FileConflict, hash, journalPath,
  lockAdventure, openPrivateDirectory, readMarkdown, recoverMarkdownInstall,
} from "./files";
import { Journal, type StagedDecision, type StagedEdit } from "./journal";
import type {
  CommitResult, Decision, Document, Json, MarkdownScope, OpenOptions, OpenResult, StorageEvent, Store,
} from "./types";

export { canEditMarkdown, canReadMarkdown } from "./files";
export type * from "./types";

type Observer = NonNullable<Parameters<Store["commit"]>[1]>;
type Report = (event: StorageEvent) => void;

function requirePath(document: Document): readonly string[] {
  const path = documentPath(document);
  if (!path) throw new FileConflict("Invalid Markdown document");
  return path;
}

class AdventureStore implements Store {
  private active = false;
  private blocked = false;
  private closed = false;

  constructor(
    private readonly root: number,
    private readonly privateDir: number,
    private readonly journal: Journal,
    private readonly report: Report,
    private readonly beforeMarkdownInstall?: OpenOptions["beforeMarkdownInstall"],
  ) {}

  async recover(): Promise<"ready" | "conflict"> {
    const decision = this.journal.inflight();
    if (!decision) return "ready";
    this.report({ kind: "recovery", status: "started" });
    try {
      await this.finish(decision);
    } catch (error) {
      if (!(error instanceof FileConflict)) throw error;
      this.blocked = true;
      this.report({ kind: "recovery", status: "conflict" });
      return "conflict";
    }
    this.report({ kind: "recovery", status: "finished" });
    return "ready";
  }

  async commit(decision: Decision, observer?: Observer): Promise<CommitResult> {
    this.assertOpen();
    const previous = this.journal.outcome(decision.key);
    if (previous) {
      this.report({ kind: "commit", status: "duplicate" });
      return { status: "committed", outcome: previous.outcome };
    }
    if (this.blocked) return { status: "conflict" };
    this.beginMutation();
    let staged = false;
    let published = false;
    try {
      this.journal.validateWork(decision);
      const pending = this.journal.stage(this.prepare(decision));
      staged = true;
      if (observer) await observer({ phase: "decision-recorded" });
      await this.finish(pending, observer);
      published = true;
      this.report({ kind: "commit", status: "published" });
      if (observer) await observer({ phase: "published" });
      return { status: "committed", outcome: pending.outcome };
    } catch (error) {
      if (staged && !published) this.blocked = true;
      if (error instanceof FileConflict && !published) {
        this.blocked = true;
        this.report({ kind: "commit", status: "conflict" });
        return { status: "conflict" };
      }
      this.report({ kind: "commit", status: "failed" });
      throw error;
    } finally {
      this.active = false;
    }
  }

  private prepare(decision: Decision): StagedDecision {
    const targets = new Set<string>();
    const edits = (decision.edits ?? []).map(({ document, before, after }): StagedEdit => {
      const path = requirePath(document);
      const key = path.join("/");
      if (targets.has(key)) throw new Error("A decision cannot replace the same document twice");
      targets.add(key);
      const beforeHash = hash(before);
      if (hash(readMarkdown(this.root, path)) !== beforeHash) throw new FileConflict("Markdown changed before staging");
      return { document, beforeHash, afterHash: hash(after), after };
    });
    return { ...decision, edits };
  }

  private async finish(decision: StagedDecision, observer?: Observer): Promise<void> {
    const edits = decision.edits.map((edit) => ({ ...edit, path: requirePath(edit.document) }));
    for (const edit of edits) {
      recoverMarkdownInstall(this.root, this.privateDir, edit.path, edit.beforeHash, edit.afterHash);
    }
    // Check the entire batch before making further repairs, not only the next file.
    for (const edit of edits) {
      const current = hash(readMarkdown(this.root, edit.path));
      if (current !== edit.beforeHash && current !== edit.afterHash) throw new FileConflict("Markdown changed");
    }
    for (const [index, edit] of edits.entries()) {
      applyMarkdown(
        this.root, this.privateDir, edit.path, edit.beforeHash, edit.afterHash, edit.after, this.beforeMarkdownInstall,
      );
      if (observer) await observer({ phase: "markdown-applied", count: index + 1 });
    }
    // An editor can change a file while the observer is paused or after an
    // earlier replacement. Do not publish effects for this divergent batch.
    for (const edit of edits) {
      if (hash(readMarkdown(this.root, edit.path)) !== edit.afterHash) throw new FileConflict("Markdown changed");
    }
    this.journal.publish(decision);
  }

  readMarkdown(document: Document, scope?: MarkdownScope): Promise<string | null> {
    return Promise.try(() => {
      this.assertOpen();
      if (scope && !canReadMarkdown(scope, document)) return null;
      const path = documentPath(document);
      if (!path) return null;
      try {
        return readMarkdown(this.root, path)?.toString("utf8") ?? null;
      } catch (error) {
        if (error instanceof FileConflict) return null;
        throw error;
      }
    });
  }

  pending() {
    return Promise.try(() => {
      this.assertOpen();
      return this.journal.pending();
    });
  }

  replay(recipient: string, after: number) {
    return Promise.try(() => {
      this.assertOpen();
      if (!Number.isSafeInteger(after) || after < 0) throw new Error("Invalid Table outbox cursor");
      return this.journal.replay(recipient, after);
    });
  }

  once(workId: string, operationId: string, produce: () => Json): Promise<Json> {
    return Promise.try(() => {
      this.assertOpen();
      const saved = this.journal.operation(workId, operationId);
      if (saved) return saved.result;
      if (this.blocked) throw new Error("Table storage requires recovery before recording new operations");
      this.beginMutation();
      try {
        this.journal.requirePendingWork(workId);
        return this.journal.recordOperation(workId, operationId, produce());
      } finally {
        this.active = false;
      }
    });
  }

  operations(workId: string) {
    return Promise.try(() => {
      this.assertOpen();
      return this.journal.operations(workId);
    });
  }

  restoreCheckpoint() {
    return Promise.try(() => {
      this.assertOpen();
      return this.journal.restoreCheckpoint();
    });
  }

  close(): void {
    if (this.closed) return;
    if (this.active) throw new Error("Cannot close a Table store during a mutation");
    this.closed = true;
    try {
      this.journal.close();
    } finally {
      try {
        closeSync(this.privateDir);
      } finally {
        closeSync(this.root);
      }
    }
  }

  private assertOpen(): void {
    if (this.closed) throw new Error("The Table store is closed");
  }

  private beginMutation(): void {
    if (this.active) throw new Error("Another Table storage mutation is in flight");
    this.active = true;
  }
}

/** Open an existing, trusted adventure root and recover it before accepting writes. */
export async function openStore(root: string, options: OpenOptions = {}): Promise<OpenResult> {
  const report: Report = (event) => {
    try {
      options.onEvent?.(event);
    } catch {
      // Telemetry must not change the outcome of a storage operation.
    }
  };
  let rootFd: number | null = null;
  let privateFd: number | undefined;
  let journal: Journal | undefined;
  try {
    rootFd = lockAdventure(root);
    if (rootFd === null) {
      report({ kind: "writer-busy" });
      return { status: "busy" };
    }
    privateFd = openPrivateDirectory(rootFd);
    journal = new Journal(journalPath(privateFd));
    cleanReplacement(privateFd);
    const store = new AdventureStore(rootFd, privateFd, journal, report, options.beforeMarkdownInstall);
    const status = await store.recover();
    return { status, store };
  } catch (error) {
    report({ kind: "open-failed" });
    try {
      journal?.close();
    } finally {
      try {
        if (privateFd !== undefined) closeSync(privateFd);
      } finally {
        if (rootFd !== null) closeSync(rootFd);
      }
    }
    throw error;
  }
}

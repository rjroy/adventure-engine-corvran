/** Daemon data only. Checkpoints, work, and receipts are not participant views. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type Document =
  | { kind: "adventure" | "roster" | "world" | "gm-notes" }
  | { kind: "character-sheet" | "character-journal"; owner: string }
  | { kind: "character-memory" | "narration"; owner: string; id: string };

/** Bind this from daemon-owned participant state, not a tool argument. */
export type MarkdownScope =
  | { role: "gm" }
  | { role: "character"; character: string }
  | { role: "narrator"; human: string };

export interface MarkdownEdit {
  document: Document;
  /** Exact expected text, or null for a new file. */
  before: string | null;
  after: string;
}

export interface Work {
  id: string;
  payload: Json;
}

export interface Delivery {
  to: string;
  payload: Json;
}

export interface OutboxItem {
  cursor: number;
  payload: Json;
}

export interface Decision {
  key: string;
  outcome: Json;
  edits?: readonly MarkdownEdit[];
  deliveries?: readonly Delivery[];
  enqueue?: readonly Work[];
  complete?: readonly string[];
  /** Private, versioned scheduler state. Omit to keep the previous checkpoint. */
  checkpoint?: Json;
}

export type Checkpoint =
  | { phase: "decision-recorded" }
  | { phase: "markdown-applied"; count: number }
  | { phase: "published" };

export type CommitResult = { status: "committed"; outcome: Json } | { status: "conflict" };

export type StorageEvent =
  | { kind: "writer-busy" }
  | { kind: "recovery"; status: "started" | "finished" | "conflict" }
  | { kind: "commit"; status: "published" | "duplicate" | "conflict" | "failed" }
  | { kind: "open-failed" };

export interface OpenOptions {
  /** Operational metadata only. No participant IDs, paths, or payloads. */
  onEvent?: (event: StorageEvent) => void;
  /** Synchronous test hook after the final check, immediately before installing Markdown. */
  beforeMarkdownInstall?: () => void;
}

export interface Store {
  /** An observer may stop the process at a durable boundary. Do not mutate the store from it. */
  commit(decision: Decision, checkpoint?: (point: Checkpoint) => void | Promise<void>): Promise<CommitResult>;
  /** Omit the scope only for daemon-owned work. */
  readMarkdown(document: Document, scope?: MarkdownScope): Promise<string | null>;
  pending(): Promise<readonly Work[]>;
  replay(recipient: string, after: number): Promise<readonly OutboxItem[]>;
  /**
   * New operations require pending work and a synchronous producer with no external side effects.
   * Results are durable before returning and remain readable after completion.
   */
  once(workId: string, operationId: string, produce: () => Json): Promise<Json>;
  /** Private operation receipts for one work item, including completed work. */
  operations(workId: string): Promise<readonly { id: string; result: Json }[]>;
  /** The wrapper distinguishes no checkpoint from a committed JSON null. */
  restoreCheckpoint(): Promise<{ state: Json } | null>;
  /** Close only after any in-flight writes have settled. */
  close(): void;
}

export type OpenResult =
  | { status: "ready" | "conflict"; store: Store }
  | { status: "busy" };

/** JSON stored by the daemon, without scheduler, system plugin, or SDK types. */
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };

export type Document =
  | { kind: "world" }
  | { kind: "character-sheet" | "character-journal"; owner: string };

export type MarkdownScope =
  | { role: "gm" }
  | { role: "character"; character: string }
  | { role: "narrator"; human: string };

export interface MarkdownEdit {
  document: Document;
  /** Expected on-disk text (null means missing). The writer computes the hashes. */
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
}

export type Checkpoint =
  /** Decision is durable; no replacement or delivery is visible yet. */
  | { phase: "decision-recorded" }
  /** This many replacements are visible in input order; outboxes are still unchanged. */
  | { phase: "markdown-applied"; count: number }
  /** Files, outcome, work, and outboxes are committed, before returning to the caller. */
  | { phase: "published" };

export type CommitResult = { status: "committed"; outcome: Json } | { status: "conflict" };

export interface Store {
  /** Keep the first outcome for a command key; a retry must not repeat its effects. */
  commit(decision: Decision, checkpoint: (point: Checkpoint) => Promise<void>): Promise<CommitResult>;
  /** Null for a missing or out-of-scope document. */
  readMarkdown(document: Document, scope?: MarkdownScope): Promise<string | null>;
  /** Trusted daemon scheduler only. Never a participant-facing queue. */
  pending(): Promise<readonly Work[]>;
  /** Trusted daemon call with recipient already bound. Cursors are exclusive and recipient-scoped. */
  replay(recipient: string, after: number): Promise<readonly OutboxItem[]>;
  /** Persist the operation's result before resolving, independently of its eventual decision. */
  once(workId: string, operationId: string, produce: () => Json): Promise<Json>;
}

/** An open store owns the adventure until the fixture process dies. A conflict
 * leaves a store for recovery inspection but disallows new mutations. */
export type OpenStore = (root: string) => Promise<
  | { status: "ready" | "conflict"; store: Store }
  | { status: "busy" }
>;

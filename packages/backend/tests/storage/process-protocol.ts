import type { Checkpoint, CommitResult, Decision, Document, Json, MarkdownScope, OutboxItem, Work } from "./contract";

export type Request =
  | { kind: "open"; root: string }
  | { kind: "commit"; decision: Decision; stopAt?: Checkpoint }
  | { kind: "markdown"; document: Document; scope?: MarkdownScope }
  | { kind: "pending" }
  | { kind: "replay"; recipient: string; after: number }
  | { kind: "roll"; workId: string; operationId: string; random: number };

export type Response =
  | { kind: "opened"; status: "ready" | "conflict" | "busy" }
  | { kind: "committed"; result: CommitResult }
  | { kind: "checkpoint"; point: Checkpoint }
  | { kind: "markdown"; text: string | null }
  | { kind: "pending"; work: readonly Work[] }
  | { kind: "replay"; items: readonly OutboxItem[] }
  | { kind: "roll"; result: Json; draws: number }
  | { kind: "error"; message: string };

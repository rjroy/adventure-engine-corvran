import { Database } from "bun:sqlite";
import type { Decision, Document, Json, OutboxItem, Work } from "./types";

export interface StagedEdit {
  document: Document;
  beforeHash: string | null;
  afterHash: string;
  after: string;
}

export type StagedDecision = Omit<Decision, "edits"> & { edits: readonly StagedEdit[] };
type PayloadRow = { payload: string };

export function encode(value: Json | StagedDecision): string {
  return JSON.stringify(value);
}

function decode(payload: string): Json {
  // All journal payloads are written through encode, under exclusive ownership.
  return JSON.parse(payload) as Json;
}

const schema = `
  CREATE TABLE inflight (slot INTEGER PRIMARY KEY CHECK (slot = 1), payload TEXT NOT NULL);
  CREATE TABLE outcomes (key TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL);
  CREATE TABLE checkpoint (slot INTEGER PRIMARY KEY CHECK (slot = 1), payload TEXT NOT NULL);
  CREATE TABLE work (
    sequence INTEGER PRIMARY KEY,
    id TEXT UNIQUE NOT NULL,
    payload TEXT NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0 CHECK (complete IN (0, 1))
  );
  CREATE INDEX runnable ON work(sequence) WHERE complete = 0;
  CREATE TABLE operations (
    work_id TEXT NOT NULL,
    operation_id TEXT NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (work_id, operation_id)
  ) WITHOUT ROWID;
  CREATE TABLE outbox (
    recipient TEXT NOT NULL,
    cursor INTEGER NOT NULL,
    payload TEXT NOT NULL,
    PRIMARY KEY (recipient, cursor)
  ) WITHOUT ROWID;
  PRAGMA user_version = 1;
`;

export class Journal {
  private readonly db: Database;

  constructor(path: string) {
    const db = new Database(path, { create: false, readwrite: true });
    try {
      db.run("PRAGMA journal_mode = DELETE; PRAGMA synchronous = EXTRA; PRAGMA temp_store = MEMORY");
      const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version;
      if (version === 0) db.transaction(() => db.run(schema))();
      else if (version !== 1) throw new Error("Unsupported Table journal version");
    } catch (error) {
      db.close();
      throw error;
    }
    this.db = db;
  }

  close(): void {
    this.db.close();
  }

  inflight(): StagedDecision | null {
    const row = this.db.query<PayloadRow, []>("SELECT payload FROM inflight WHERE slot = 1").get();
    return row ? JSON.parse(row.payload) as StagedDecision : null;
  }

  outcome(key: string): { outcome: Json } | undefined {
    const row = this.db.query<PayloadRow, [string]>("SELECT payload FROM outcomes WHERE key = ?").get(key);
    return row ? { outcome: decode(row.payload) } : undefined;
  }

  requirePendingWork(id: string): void {
    if (!this.db.query("SELECT 1 FROM work WHERE id = ? AND complete = 0").get(id)) {
      throw new Error("Table work is not pending");
    }
  }

  validateWork(decision: Decision): void {
    // Keep IDs used by completed work retired permanently.
    const enqueued = new Set<string>();
    for (const work of decision.enqueue ?? []) {
      if (enqueued.has(work.id) || this.db.query("SELECT 1 FROM work WHERE id = ?").get(work.id)) {
        throw new Error("A Table work ID cannot be enqueued twice");
      }
      enqueued.add(work.id);
    }
    const completed = new Set<string>();
    for (const id of decision.complete ?? []) {
      if (completed.has(id)) throw new Error("A Table work ID cannot be completed twice");
      this.requirePendingWork(id);
      completed.add(id);
    }
  }

  stage(decision: StagedDecision): StagedDecision {
    const payload = encode(decision);
    this.db.run("INSERT INTO inflight (slot, payload) VALUES (1, ?)", [payload]);
    // Use the same immutable serialized representation as restart recovery.
    return JSON.parse(payload) as StagedDecision;
  }

  publish(decision: StagedDecision): void {
    const db = this.db;
    db.transaction(() => {
      db.run("INSERT INTO outcomes (key, payload) VALUES (?, ?)", [decision.key, encode(decision.outcome)]);
      for (const id of decision.complete ?? []) db.run("UPDATE work SET complete = 1 WHERE id = ?", [id]);
      for (const { id, payload } of decision.enqueue ?? []) {
        db.run("INSERT INTO work (id, payload) VALUES (?, ?)", [id, encode(payload)]);
      }
      for (const { to, payload } of decision.deliveries ?? []) {
        db.run(
          `INSERT INTO outbox (recipient, cursor, payload)
           SELECT ?, COALESCE(MAX(cursor), 0) + 1, ? FROM outbox WHERE recipient = ?`,
          [to, encode(payload), to],
        );
      }
      if (decision.checkpoint !== undefined) {
        db.run("INSERT OR REPLACE INTO checkpoint (slot, payload) VALUES (1, ?)", [encode(decision.checkpoint)]);
      }
      db.run("DELETE FROM inflight WHERE slot = 1");
    })();
  }

  pending(): Work[] {
    return this.db.query<{ id: string; payload: string }, []>(
      "SELECT id, payload FROM work WHERE complete = 0 ORDER BY sequence",
    ).all().map(({ id, payload }) => ({ id, payload: decode(payload) }));
  }

  replay(recipient: string, after: number): OutboxItem[] {
    return this.db.query<{ cursor: number; payload: string }, [string, number]>(
      "SELECT cursor, payload FROM outbox WHERE recipient = ? AND cursor > ? ORDER BY cursor",
    ).all(recipient, after).map(({ cursor, payload }) => ({ cursor, payload: decode(payload) }));
  }

  operation(workId: string, operationId: string): { result: Json } | undefined {
    const row = this.db.query<PayloadRow, [string, string]>(
      "SELECT payload FROM operations WHERE work_id = ? AND operation_id = ?",
    ).get(workId, operationId);
    return row ? { result: decode(row.payload) } : undefined;
  }

  recordOperation(workId: string, operationId: string, result: Json): Json {
    const payload = encode(result);
    this.db.run("INSERT INTO operations (work_id, operation_id, payload) VALUES (?, ?, ?)", [workId, operationId, payload]);
    return decode(payload);
  }

  operations(workId: string) {
    return this.db.query<{ operation_id: string; payload: string }, [string]>(
      "SELECT operation_id, payload FROM operations WHERE work_id = ? ORDER BY operation_id",
    ).all(workId).map(({ operation_id, payload }) => ({ id: operation_id, result: decode(payload) }));
  }

  restoreCheckpoint(): { state: Json } | null {
    const row = this.db.query<PayloadRow, []>("SELECT payload FROM checkpoint WHERE slot = 1").get();
    return row ? { state: decode(row.payload) } : null;
  }
}

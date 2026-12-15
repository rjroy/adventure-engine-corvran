import { readMemory, searchRecords, splitsPair } from "./memory";
import type { TableState } from "./state";

export interface WorldSource {
  readonly kind: string;
  readonly path: string;
  readonly text: string;
}

type WorldMemory = TableState["worldMemory"];

function noteId(memory: WorldMemory, index: number) {
  return `${memory.namespace}:note:${index}`;
}

export function updateWorld(memory: WorldMemory, text: string, id?: string) {
  const index = id === undefined ? memory.notes.length : memory.notes.findIndex((_, i) => noteId(memory, i) === id);
  if (index < 0) return;
  memory.notes[index] = text;
  return noteId(memory, index);
}

// Reuse only the exchanges already visible to the GM in play. Journal entries,
// participant continuity, receipts and uncommitted requests are not evidence.
function* records(state: TableState, sources: readonly WorldSource[]) {
  const memory = state.worldMemory;
  for (const [index, text] of memory.notes.entries()) yield { id: noteId(memory, index), text };
  for (const [index, { kind, path, text }] of sources.entries()) {
    yield { id: `${memory.namespace}:source:${index}`, source: `${kind}: ${path}`, text };
  }
  for (const { id, intent, from } of state.requests) {
    if (!("text" in intent) || !intent.text || state.pending.some((request) => request.id === id)) continue;
    yield { id: `${memory.namespace}:request:${id}`, source: `${intent.kind} from ${from}`, text: intent.text };
  }
  for (const { inbox } of state.participants) {
    for (const { id, kind, to, text } of inbox) {
      yield { id: `${memory.namespace}:delivery:${id}`, source: `${kind} to ${to}`, text };
    }
  }
}

export function searchWorld(state: TableState, sources: readonly WorldSource[], query: string, offset = 0) {
  return searchRecords(records(state, sources), query, offset);
}

export function readWorld(state: TableState, sources: readonly WorldSource[], id?: string, offset?: number) {
  if (id === undefined) return readMemory(state.world, offset);
  const [key, start, extra] = id.split("@");
  if (extra !== undefined || (start !== undefined && !/^(0|[1-9]\d*)$/.test(start))) return;
  for (const record of records(state, sources)) {
    if (record.id !== key) continue;
    if (!("source" in record)) return start === undefined ? readMemory(record.text, offset) : undefined;
    const anchor = Number(start);
    if (!Number.isSafeInteger(anchor) || anchor >= record.text.length || splitsPair(record.text, anchor)) return;
    return readMemory(record.text.slice(anchor), offset, record.source);
  }
}

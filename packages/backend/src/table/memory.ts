import type { ParticipantRecord } from "./state";

const searchLimit = 10;
const excerptLimit = 200;
const readLimit = 1_200;
const replyByteLimit = 2_400;

export interface MemoryMatch {
  id: string;
  excerpt: string;
}

type MemoryReply = {
  ok: true;
  matches?: readonly MemoryMatch[];
  memory?: readonly string[];
  text?: string;
  nextOffset?: number;
};

function fitsReply(reply: MemoryReply) {
  // Tool results are embedded in JSON context, then escaped in the provider payload.
  return Buffer.byteLength(JSON.stringify(JSON.stringify(reply))) <= replyByteLimit;
}

function address(record: ParticipantRecord) {
  if (!record.memoryNamespace) throw new Error("Missing private memory namespace");
  return `${record.memoryNamespace}:`;
}

export function memorySlot(record: ParticipantRecord, id: string): number | undefined {
  const prefix = address(record);
  if (!id.startsWith(prefix)) return;
  const slot = id.slice(prefix.length);
  if (!/^(0|[1-9]\d*)$/.test(slot)) return;
  const index = Number(slot);
  if (index < record.memory.length) return index;
}

function splitsPair(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1);
  const after = text.charCodeAt(offset);
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
}

function cut(text: string, start: number, limit: number) {
  const end = Math.min(text.length, start + limit);
  return splitsPair(text, end) ? end - 1 : end;
}

function fitPrefix(text: string, fits: (part: string) => boolean): string | undefined {
  let low = 1;
  let high = text.length;
  let best: string | undefined;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const part = text.slice(0, cut(text, 0, mid));
    if (fits(part)) {
      best = part;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return best || undefined;
}

function fitList<T>(
  entries: readonly T[], preview: (entry: T) => string, shorten: (entry: T, text: string) => T,
  wrap: (entries: readonly T[]) => MemoryReply, fits: (reply: MemoryReply) => boolean,
): MemoryReply | undefined {
  for (let count = entries.length; count > 0; count--) {
    const reply = wrap(entries.slice(0, count));
    if (fits(reply)) return reply;
  }
  const [first] = entries;
  if (first === undefined) {
    const reply = wrap([]);
    return fits(reply) ? reply : undefined;
  }
  const text = fitPrefix(preview(first), (part) => fits(wrap([shorten(first, part)])));
  return text === undefined ? undefined : wrap([shorten(first, text)]);
}

/** Fit a result without losing a page boundary or returning an empty preview of available data. */
export function fitMemoryReply(
  reply: MemoryReply, offset: number, fits: (reply: MemoryReply) => boolean = fitsReply,
): MemoryReply | undefined {
  if (fits(reply)) return reply;
  if (reply.matches) {
    return fitList(reply.matches, ({ excerpt }) => excerpt, (match, excerpt) => ({ ...match, excerpt }),
      (matches) => ({ ok: true, matches }), fits);
  }
  if (reply.memory) {
    return fitList(reply.memory, (text) => text, (_, text) => text, (memory) => ({ ok: true, memory }), fits);
  }
  if (reply.text === undefined) return;
  const page = (text: string) => ({ ok: true as const, text, nextOffset: offset + text.length });
  const text = fitPrefix(reply.text, (part) => fits(page(part)));
  return text === undefined ? undefined : page(text);
}

export function searchMemory(record: ParticipantRecord, query: string): MemoryReply {
  const prefix = address(record);
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "iu");
  const matches: MemoryMatch[] = [];
  for (const [index, text] of record.memory.entries()) {
    const found = text.search(literal);
    if (found < 0) continue;
    matches.push({ id: `${prefix}${index}`, excerpt: text.slice(found, cut(text, found, excerptLimit)) });
    if (matches.length === searchLimit) break;
  }
  const reply = fitMemoryReply({ ok: true, matches }, 0);
  if (!reply) throw new Error("Search result cannot fit the private memory reply limit");
  return reply;
}

export function recallMemory(memory: readonly string[]): MemoryReply {
  const recent = memory.slice(-searchLimit).reverse().map((text) => text.slice(0, cut(text, 0, excerptLimit)));
  const reply = fitMemoryReply({ ok: true, memory: recent }, 0);
  if (!reply) throw new Error("Recall result cannot fit the private memory reply limit");
  return reply;
}

export function readMemory(text: string, offset = 0) {
  if (offset > text.length || splitsPair(text, offset)) return;
  const end = cut(text, offset, readLimit);
  const reply = fitMemoryReply({
    ok: true, text: text.slice(offset, end), ...(end < text.length ? { nextOffset: end } : {}),
  }, offset);
  if (!reply) throw new Error("Read result cannot fit the private memory reply limit");
  return reply;
}

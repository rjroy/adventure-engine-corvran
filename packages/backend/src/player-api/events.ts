import { PlayerEventSchema } from "@corvran/shared";
import type { Context } from "hono";
import { streamSSE } from "hono/streaming";
import type { PlayerGame } from "./index";

const heartbeatIntervalMs = 1_000;
const keepAlive = ": keep-alive\n\n";

function parseCursor(value: string): number | undefined {
  if (value.length === 0 || /[^0-9]/.test(value)) return undefined;
  const cursor = Number(value);
  return Number.isSafeInteger(cursor) ? cursor : undefined;
}

export function cursorFromRequest(params: URLSearchParams, lastEventId?: string): number | undefined {
  const values = params.getAll("after");
  if (values.length !== params.size || values.length > 1) return undefined;

  const queryCursor = values[0] === undefined ? 0 : parseCursor(values[0]);
  if (queryCursor === undefined) return undefined;
  return lastEventId === undefined ? queryCursor : parseCursor(lastEventId);
}

export function streamPlayerEvents(c: Context, game: PlayerGame, after: number): Response {
  const viewer = new AbortController();
  const signal = AbortSignal.any([c.req.raw.signal, viewer.signal]);
  const events = game.events(after, signal);
  const response = streamSSE(c, async (stream) => {
    let heartbeat: ReturnType<typeof setTimeout> | undefined;
    const stopHeartbeat = () => clearTimeout(heartbeat);
    const disconnect = () => {
      stopHeartbeat();
      stream.abort();
    };
    const scheduleHeartbeat = () => {
      if (signal.aborted) return;
      // Wait for each write before scheduling another so a slow viewer cannot queue heartbeats.
      heartbeat = setTimeout(() => {
        void stream.write(keepAlive).then(scheduleHeartbeat);
      }, heartbeatIntervalMs);
    };
    stream.onAbort(() => viewer.abort());
    signal.addEventListener("abort", disconnect, { once: true });

    try {
      if (signal.aborted) {
        disconnect();
        return;
      }
      // Send a body frame even when there is nothing to replay, flushing the response.
      await stream.write(keepAlive);
      if (signal.aborted) return;
      scheduleHeartbeat();

      let cursor = after;
      for await (const update of events) {
        if (signal.aborted) break;
        const event = PlayerEventSchema.parse(update);
        if (event.cursor <= cursor) continue;
        await stream.writeSSE({ id: String(event.cursor), event: "player", data: JSON.stringify(event) });
        cursor = event.cursor;
      }
    } catch {
      // Hono's SSE error callback writes the exception message to the stream.
      if (!signal.aborted) console.error("[player-api] GET /player/events source failed");
    } finally {
      stopHeartbeat();
      signal.removeEventListener("abort", disconnect);
      viewer.abort();
    }
  });
  response.headers.set("Cache-Control", "no-store");
  return response;
}

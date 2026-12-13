import {
  PlayerCommandSchema,
  PlayerReceiptSchema,
  PlayerSnapshotSchema,
  type PlayerError,
  type PlayerErrorCode,
} from "@corvran/shared";
import { request, type IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";

const routes = {
  snapshot: { method: "GET", path: "/player/snapshot", status: 200 },
  commands: { method: "POST", path: "/player/commands", status: 202 },
  events: { method: "GET", path: "/player/events", status: 200 },
} as const;

const messages: Record<PlayerErrorCode, string> = {
  invalid_request: "The player request is invalid.",
  forbidden: "This player request is not allowed.",
  not_found: "The player endpoint is not available.",
  command_conflict: "The scene has changed. Review it before trying again.",
  internal_error: "The Table is not available right now.",
};

const noStore = { "Cache-Control": "no-store" };
const commandLimit = 64 * 1024;

function error(status: number, code: PlayerErrorCode): Response {
  const body: PlayerError = { version: 1, error: { code, message: messages[code] } };
  return Response.json(body, { status, headers: noStore });
}

function browserOrigin(): URL | undefined {
  try {
    const configured = process.env.TABLE_BROWSER_ORIGIN;
    if (!configured) return undefined;
    const url = new URL(configured);
    if (
      url.origin === configured &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
    ) return url;
  } catch {
    // Configuration failures get the same safe response as an unavailable daemon.
  }
}

function validCursor(value: string): boolean {
  return /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value));
}

async function readCommand(req: Request) {
  const mediaType = req.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "application/json" || !req.body) return;
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > commandLimit) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
    const result = PlayerCommandSchema.safeParse(JSON.parse(Buffer.concat(chunks, length).toString("utf8")));
    if (result.success) return result.data;
  } catch {
    // Malformed JSON and interrupted uploads are not forwarded.
  } finally {
    reader.releaseLock();
  }
}

function upstream(
  socketPath: string,
  method: string,
  path: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  body?: string,
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outgoing = request({ socketPath, method, path, headers, signal, agent: false }, resolve);
    outgoing.once("error", reject);
    outgoing.setTimeout(10_000, () => outgoing.destroy(new Error("Table request timed out")));
    outgoing.end(body);
  });
}

function upstreamError(status: number): Response {
  switch (status) {
    case 400: return error(400, "invalid_request");
    case 403: return error(403, "forbidden");
    case 404: return error(404, "not_found");
    case 409: return error(409, "command_conflict");
    default: return error(502, "internal_error");
  }
}

export async function forwardPlayer(req: Request, endpoint: keyof typeof routes): Promise<Response> {
  const route = routes[endpoint];
  if (req.method !== route.method) return error(405, "not_found");

  const browser = browserOrigin();
  const socketPath = process.env.TABLE_SOCKET_PATH;
  if (!browser || !socketPath || !isAbsolute(socketPath)) {
    console.error("[table-web] The player socket or local browser origin is not configured");
    return error(503, "internal_error");
  }
  const origin = req.headers.get("origin");
  const fetchSite = req.headers.get("sec-fetch-site");
  if (
    req.headers.get("host") !== browser.host ||
    (origin !== null && origin !== browser.origin) ||
    (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") ||
    (route.method === "POST" && origin !== browser.origin)
  ) return error(403, "forbidden");

  const query = new URL(req.url).searchParams;
  const headers: Record<string, string> = {
    Host: browser.host,
    Accept: endpoint === "events" ? "text/event-stream" : "application/json",
  };
  if (origin !== null) headers.Origin = origin;
  let path: string = route.path;
  let body: string | undefined;
  let commandKey: string | undefined;

  if (endpoint === "events") {
    const values = query.getAll("after");
    const lastId = req.headers.get("last-event-id");
    if (query.size !== values.length || values.length > 1 ||
      values.some((value) => !validCursor(value)) ||
      (lastId !== null && !validCursor(lastId))
    ) return error(400, "invalid_request");
    if (values.length) path += `?after=${values[0]}`;
    if (lastId !== null) headers["Last-Event-ID"] = lastId;
  } else if (query.size) {
    return error(400, "invalid_request");
  } else if (endpoint === "commands") {
    const command = await readCommand(req);
    if (!command) return error(400, "invalid_request");
    commandKey = command.key;
    body = JSON.stringify(command);
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(Buffer.byteLength(body));
  }

  try {
    const response = await upstream(socketPath, route.method, path, headers, req.signal, body);
    if (response.statusCode !== route.status) {
      response.destroy();
      const status = response.statusCode ?? 502;
      if (status >= 500 || status < 400) console.error(`[table-web] ${endpoint} failed (${status})`);
      return upstreamError(status);
    }

    if (endpoint === "events") {
      if (response.headers["content-type"]?.split(";", 1)[0] !== "text/event-stream") {
        response.destroy();
        throw new Error("Invalid player stream");
      }
      response.socket.setTimeout(0);
      // Forward only this dedicated, schema-projected player feed. Canceling it detaches the viewer.
      const stream = Readable.toWeb(response) as ReadableStream<Uint8Array>;
      return new Response(stream, {
        headers: { ...noStore, "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" },
      });
    }

    const chunks: Buffer[] = [];
    for await (const chunk of response) chunks.push(chunk);
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (endpoint === "snapshot") {
      return Response.json(PlayerSnapshotSchema.parse(value), { headers: noStore });
    }
    const receipt = PlayerReceiptSchema.parse(value);
    if (receipt.key !== commandKey) throw new Error("Unexpected command receipt");
    return Response.json(receipt, { status: route.status, headers: noStore });
  } catch {
    if (!req.signal.aborted) console.error(`[table-web] ${endpoint} unavailable`);
    return error(502, "internal_error");
  }
}

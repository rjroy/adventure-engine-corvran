import { LibraryAdventureSchema } from "@corvran/shared";
import { request, type IncomingMessage } from "node:http";
import { isAbsolute } from "node:path";
import { Readable } from "node:stream";
import { parsePublicOrigin } from "../../../../scripts/table-origin.mjs";

export const noStore = { "Cache-Control": "no-store" };

export function isLibraryId(value: string): boolean {
  return LibraryAdventureSchema.shape.id.safeParse(value).success;
}

export function isSelection(value: string): boolean {
  return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(value);
}

function loopbackOrigin(): URL | undefined {
  try {
    const configured = process.env.TABLE_BROWSER_ORIGIN;
    if (!configured) return undefined;
    const url = new URL(configured);
    if (
      url.origin === configured &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
      url.port !== "0"
    ) return url;
  } catch {
    // Configuration failures get the same safe response as an unavailable daemon.
  }
}

interface TableConnection {
  socketPath: string;
  headers: Record<string, string>;
}

export function tableConnection(req: Request, accept: string): TableConnection | { status: 403 | 503 } {
  const internal = loopbackOrigin();
  const publicOrigin = process.env.TABLE_PUBLIC_ORIGIN;
  const browser = publicOrigin === undefined ? internal : parsePublicOrigin(publicOrigin);
  const socketPath = process.env.TABLE_SOCKET_PATH;
  if (!internal || !browser || !socketPath || !isAbsolute(socketPath) || socketPath.includes("\0")) {
    console.error("[table-web] The Table socket or request origins are not configured correctly");
    return { status: 503 };
  }
  const origin = req.headers.get("origin");
  const fetchSite = req.headers.get("sec-fetch-site");
  if (
    req.headers.get("host") !== browser.host ||
    (origin !== null && origin !== browser.origin) ||
    (fetchSite !== null && fetchSite !== "same-origin" && fetchSite !== "none") ||
    (req.method === "POST" && origin !== browser.origin)
  ) return { status: 403 };

  // Trust only the configured browser origin and the actual Host header.
  // The daemon sees only the internal authority on the private socket.
  const headers: Record<string, string> = { Host: internal.host, Accept: accept };
  if (origin !== null) headers.Origin = internal.origin;
  return { socketPath, headers };
}

export async function readJsonRequest(req: Request, limit: number): Promise<unknown> {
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
      if (length > limit) {
        await reader.cancel();
        return;
      }
      chunks.push(value);
    }
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, length)));
  } catch {
    // Malformed JSON and interrupted uploads are not forwarded.
  } finally {
    reader.releaseLock();
  }
}

export function requestTable(
  { socketPath, headers }: TableConnection,
  method: "GET" | "POST",
  path: string,
  signal: AbortSignal,
  options: { body?: string; idleTimeoutMs?: number } = {},
): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const { body, idleTimeoutMs } = options;
    const outgoing = request({
      socketPath, method, path, signal, agent: false,
      headers: body === undefined ? headers : {
        ...headers, "Content-Type": "application/json", "Content-Length": String(Buffer.byteLength(body)),
      },
    }, resolve);
    outgoing.once("error", reject);
    if (idleTimeoutMs !== undefined) {
      outgoing.setTimeout(idleTimeoutMs, () => outgoing.destroy(new Error("Table request timed out")));
    }
    outgoing.end(body);
  });
}

export async function readJsonResponse(response: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of response) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function responseStream(response: IncomingMessage): ReadableStream<Uint8Array> {
  // The Node adapter destroys the upstream stream when the browser cancels its reader.
  return Readable.toWeb(response) as ReadableStream<Uint8Array>;
}

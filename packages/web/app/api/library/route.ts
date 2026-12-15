import { randomUUID } from "node:crypto";
import {
  LibraryAdventureSchema,
  LibraryCommandSchema,
  LibraryDraftSchema,
  LibraryIndexSchema,
  LibraryOpenSchema,
  libraryWriteTimeoutMs,
  type LibraryCommand,
} from "@corvran/shared";
import {
  isLibraryId, noStore, readJsonRequest, readJsonResponse, requestTable, responseStream, tableConnection,
} from "../table-socket";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const commandLimit = 1024 * 1024;
const imageType = "image/png";
type ImportProxyReason = "request_aborted" | "proxy_timeout" | "upstream_unavailable" | "upstream_invalid_response";

function logImportProxy(importId: string, started: number, reason: ImportProxyReason) {
  console.error(`[table-web] ${JSON.stringify({
    event: reason === "request_aborted" ? "library.import.proxy_cancelled" : "library.import.proxy_failed",
    importId,
    stage: "proxy",
    reason,
    elapsedMs: Math.round(performance.now() - started),
  })}`);
}

const errorMessages = {
  400: "The library request is invalid.",
  403: "This library request is not allowed.",
  404: "The requested library item is not available.",
  405: "This library method is not allowed.",
  409: "The library has changed. Refresh before trying again.",
  413: "This adventure is too large to play. Shorten the world description or character sheet and try again.",
  422: "The library could not apply that request.",
  429: "The library is busy. Try again shortly.",
  502: "The library is not available right now.",
  503: "The library is not available right now.",
  504: "The library did not respond in time.",
};
const chatErrorMessages = {
  413: "This conversation has reached its limit. Select Review draft to finish or edit your current draft.",
  422: "The Game Master couldn’t update your draft. Select Review draft to continue with what’s saved, or edit your message and try again.",
  503: "Session Zero is temporarily unavailable. Check your draft and try again shortly.",
};

function error(status: keyof typeof errorMessages): Response {
  return Response.json({ error: errorMessages[status] }, { status, headers: noStore });
}

function upstreamError(status: number | undefined, kind?: LibraryCommand["kind"]): Response {
  if (kind === "chat" && (status === 413 || status === 422 || status === 503)) {
    return Response.json({ error: chatErrorMessages[status] }, { status, headers: noStore });
  }
  switch (status) {
    case 400:
    case 403:
    case 404:
    case 409:
    case 413:
    case 422:
    case 429:
    case 503:
    case 504:
      return error(status);
    default:
      if (kind !== "import") console.error(`[table-web] library failed (${status ?? "no status"})`);
      return error(502);
  }
}

function projectReply(value: unknown, kind?: LibraryCommand["kind"]) {
  switch (kind) {
    case undefined: return LibraryIndexSchema.parse(value);
    case "begin":
    case "chat": return LibraryDraftSchema.parse(value);
    case "create":
    case "import":
    case "art": return LibraryAdventureSchema.parse(value);
    case "open": return LibraryOpenSchema.parse(value);
    case "discard":
      if (value && typeof value === "object" && "ok" in value && value.ok === true) return { ok: true };
      throw new Error("Invalid library acknowledgement");
  }
  throw new Error(`Unexpected library operation: ${kind satisfies never}`);
}

function artQuery(query: URLSearchParams): string | undefined {
  const art = query.get("art");
  const version = query.get("version");
  if (query.size !== 2 || art === null || !isLibraryId(art) ||
    version === null || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(version)
  ) return;
  return new URLSearchParams({ art, version }).toString();
}

async function forwardLibrary(req: Request, method: "GET" | "POST"): Promise<Response> {
  if (req.method !== method) return error(405);
  const connection = tableConnection(req, "application/json");
  if ("status" in connection) return error(connection.status);

  const query = new URL(req.url).searchParams;
  let path = "/library";
  let image = false;
  let kind: LibraryCommand["kind"] | undefined;
  let body: string | undefined;
  if (method === "POST") {
    if (query.size) return error(400);
    const result = LibraryCommandSchema.safeParse(await readJsonRequest(req, commandLimit));
    if (!result.success) return error(400);
    kind = result.data.kind;
    body = JSON.stringify(result.data);
  } else if (query.size) {
    const art = artQuery(query);
    if (!art) return error(400);
    path += `?${art}`;
    image = true;
    connection.headers.Accept = imageType;
  }

  // The socket gets a new server-generated ID; no incoming header is trusted.
  const importId = kind === "import" ? randomUUID() : undefined;
  if (importId) connection.headers["x-corvran-import-id"] = importId;
  const started = performance.now();
  const deadlines = importId ? libraryWriteTimeoutMs.import : libraryWriteTimeoutMs.ordinary;
  const deadline = method === "POST" ? AbortSignal.timeout(deadlines.proxy) : undefined;
  const signal = deadline ? AbortSignal.any([req.signal, deadline]) : req.signal;
  let receivedReply = false;
  try {
    const response = await requestTable(connection, method, path, signal, {
      body,
      idleTimeoutMs: method === "GET" ? 10_000 : undefined,
    });
    receivedReply = true;
    if (response.statusCode !== 200) {
      // A daemon rejection is its outcome, not a proxy timeout or disconnect.
      response.destroy();
      return upstreamError(response.statusCode, kind);
    }
    if (image) {
      if (response.headers["content-type"] !== imageType) {
        response.destroy();
        throw new Error("Invalid library image type");
      }
      return new Response(responseStream(response), {
        headers: { ...noStore, "Content-Type": imageType, "X-Content-Type-Options": "nosniff" },
      });
    }
    return Response.json(projectReply(await readJsonResponse(response), kind), { headers: noStore });
  } catch {
    if (importId) {
      const reason = req.signal.aborted && signal.reason === req.signal.reason ? "request_aborted"
        : deadline?.aborted ? "proxy_timeout"
        : receivedReply ? "upstream_invalid_response" : "upstream_unavailable";
      logImportProxy(importId, started, reason);
      return error(reason === "proxy_timeout" ? 504 : 502);
    }
    if (!req.signal.aborted) console.error("[table-web] library unavailable");
    return error(deadline?.aborted ? 504 : 502);
  }
}

export function GET(request: Request) {
  return forwardLibrary(request, "GET");
}

export function POST(request: Request) {
  return forwardLibrary(request, "POST");
}

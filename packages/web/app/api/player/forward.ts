import {
  PlayerCommandSchema,
  PlayerReceiptSchema,
  PlayerSnapshotSchema,
  type PlayerError,
  type PlayerErrorCode,
} from "@corvran/shared";
import {
  isLibraryId, isSelection, noStore, readJsonRequest, readJsonResponse,
  requestTable, responseStream, tableConnection,
} from "../table-socket";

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

const commandLimit = 64 * 1024;

function error(status: number, code: PlayerErrorCode): Response {
  const body: PlayerError = { version: 1, error: { code, message: messages[code] } };
  return Response.json(body, { status, headers: noStore });
}

function validCursor(value: string): boolean {
  return /^[0-9]+$/.test(value) && Number.isSafeInteger(Number(value));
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

  const connection = tableConnection(req, endpoint === "events" ? "text/event-stream" : "application/json");
  if ("status" in connection) return error(connection.status, connection.status === 403 ? "forbidden" : "internal_error");

  const query = new URL(req.url).searchParams;
  const selected = new URLSearchParams();
  const adventures = query.getAll("adventure");
  const selections = query.getAll("selection");
  if (adventures.length || selections.length) {
    if (adventures.length !== 1 || selections.length !== 1 ||
      !isLibraryId(adventures[0]) || !isSelection(selections[0])
    ) return error(400, "invalid_request");
    selected.set("adventure", adventures[0]);
    selected.set("selection", selections[0]);
  }

  if (endpoint === "events") {
    const values = query.getAll("after");
    const lastId = req.headers.get("last-event-id");
    if (values.length > 1 || values.some((value) => !validCursor(value)) ||
      (lastId !== null && !validCursor(lastId))
    ) return error(400, "invalid_request");
    if (values.length) selected.set("after", values[0]);
    if (lastId !== null) connection.headers["Last-Event-ID"] = lastId;
  }
  if (query.size !== selected.size) return error(400, "invalid_request");
  const path = selected.size ? `${route.path}?${selected}` : route.path;

  let body: string | undefined;
  let commandKey: string | undefined;
  if (endpoint === "commands") {
    const command = PlayerCommandSchema.safeParse(await readJsonRequest(req, commandLimit));
    if (!command.success) return error(400, "invalid_request");
    commandKey = command.data.key;
    body = JSON.stringify(command.data);
  }

  try {
    const response = await requestTable(connection, route.method, path, req.signal, { body, idleTimeoutMs: 10_000 });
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
      return new Response(responseStream(response), {
        headers: {
          // Prevent Next's compression middleware from buffering SSE frames.
          "Cache-Control": "no-store, no-transform",
          "Content-Type": "text/event-stream; charset=utf-8",
          "X-Accel-Buffering": "no",
        },
      });
    }

    const value = await readJsonResponse(response);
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

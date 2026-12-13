import { Hono, type Context } from "hono";
import {
  PlayerCommandSchema,
  PlayerReceiptSchema,
  PlayerSnapshotSchema,
  type PlayerCommand,
  type PlayerError,
  type PlayerErrorCode,
  type PlayerEvent,
  type PlayerReceipt,
  type PlayerSnapshot,
} from "@corvran/shared";
import { cursorFromRequest, streamPlayerEvents } from "./events";

/** Trusted game adapter, bound in advance to the active human. */
export interface PlayerGame {
  snapshot(): Promise<PlayerSnapshot>;
  submit(command: PlayerCommand): Promise<PlayerReceipt | { status: "conflict" }>;
  /** Replay and tail the same committed player feed, stopping when the viewer aborts. */
  events(after: number, signal: AbortSignal): AsyncIterable<PlayerEvent>;
}

export interface PlayerAppOptions {
  game: PlayerGame;
  browserOrigin: string;
  authority: string;
}

const errors = {
  invalid_request: [400, "The player request is invalid."],
  forbidden: [403, "This player request is not allowed."],
  not_found: [404, "Player endpoint not found."],
  command_conflict: [409, "The game changed. Refresh before submitting a new command."],
  internal_error: [500, "The player service could not complete the request."],
} as const satisfies Record<PlayerErrorCode, readonly [number, string]>;

function errorResponse(c: Context, code: PlayerErrorCode) {
  const [status, message] = errors[code];
  const body: PlayerError = { version: 1, error: { code, message } };
  c.header("Cache-Control", "no-store");
  return c.json(body, status);
}

/** Serve on the dedicated Table listener, not under the legacy app. */
export function createPlayerApp({ game, browserOrigin, authority }: PlayerAppOptions): Hono {
  const app = new Hono({ getPath: (request) => new URL(request.url).pathname });
  app.notFound((c) => errorResponse(c, "not_found"));

  function playerRoute(
    method: "GET" | "POST",
    path: string,
    handle: (c: Context, url: URL) => Response | Promise<Response>,
  ) {
    app.on(method, path, async (c) => {
      // Hono dispatches HEAD to GET; it is not in the player allowlist.
      if (c.req.method !== method) return errorResponse(c, "not_found");
      const url = new URL(c.req.url);
      const host = c.req.header("Host") ?? url.host;
      const origin = c.req.header("Origin");
      if (
        host !== authority ||
        (origin !== undefined && origin !== browserOrigin) ||
        (method === "POST" && origin !== browserOrigin)
      ) {
        return errorResponse(c, "forbidden");
      }

      c.header("Cache-Control", "no-store");
      try {
        return await handle(c, url);
      } catch {
        console.error(`[player-api] ${method} ${path} failed`);
        return errorResponse(c, "internal_error");
      }
    });
  }

  playerRoute("GET", "/player/snapshot", async (c, url) => {
    if (url.searchParams.size !== 0) return errorResponse(c, "invalid_request");
    return c.json(PlayerSnapshotSchema.parse(await game.snapshot()));
  });

  playerRoute("POST", "/player/commands", async (c, url) => {
    const mediaType = c.req.header("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (url.searchParams.size !== 0 || mediaType !== "application/json") {
      return errorResponse(c, "invalid_request");
    }

    let body: unknown;
    try {
      body = await c.req.raw.json();
    } catch {
      return errorResponse(c, "invalid_request");
    }
    const parsed = PlayerCommandSchema.safeParse(body);
    if (!parsed.success) return errorResponse(c, "invalid_request");

    const receipt = await game.submit(parsed.data);
    if (receipt.status === "conflict") return errorResponse(c, "command_conflict");
    return c.json(PlayerReceiptSchema.parse(receipt), 202);
  });

  playerRoute("GET", "/player/events", (c, url) => {
    const after = cursorFromRequest(url.searchParams, c.req.header("Last-Event-ID"));
    if (after === undefined) return errorResponse(c, "invalid_request");
    return streamPlayerEvents(c, game, after);
  });

  return app;
}

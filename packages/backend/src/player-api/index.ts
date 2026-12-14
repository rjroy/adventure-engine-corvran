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

export class PlayerSession {
  private readonly lifetime = new AbortController();
  private readonly pending = new Set<Promise<unknown>>();
  readonly signal = this.lifetime.signal;

  constructor(readonly game: PlayerGame) {}

  track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    return work.finally(() => { this.pending.delete(work); });
  }

  async drain() {
    this.lifetime.abort();
    await Promise.allSettled(this.pending);
  }
}

type SelectedPlayerOptions = Omit<PlayerAppOptions, "game"> & {
  select: (adventure: string, selection: string) => PlayerSession | undefined;
};

export function allowedRequest(request: Request, authority: string, browserOrigin: string) {
  const origin = request.headers.get("Origin");
  return (request.headers.get("Host") ?? new URL(request.url).host) === authority
    && (origin === browserOrigin || (request.method === "GET" && origin === null));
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
export function createPlayerApp(options: PlayerAppOptions | SelectedPlayerOptions): Hono {
  const app = new Hono({ getPath: (request) => new URL(request.url).pathname });
  app.notFound((c) => errorResponse(c, "not_found"));

  function playerRoute(
    method: "GET" | "POST",
    path: string,
    handle: (c: Context, url: URL, game: PlayerGame, session?: PlayerSession) => Response | Promise<Response>,
  ) {
    app.on(method, path, async (c) => {
      // Hono dispatches HEAD to GET; it is not in the player allowlist.
      if (c.req.method !== method) return errorResponse(c, "not_found");
      const url = new URL(c.req.url);
      if (!allowedRequest(c.req.raw, options.authority, options.browserOrigin)) {
        return errorResponse(c, "forbidden");
      }

      c.header("Cache-Control", "no-store");
      try {
        if ("game" in options) return await handle(c, url, options.game);
        const params = url.searchParams;
        const ids = params.getAll("adventure");
        const tokens = params.getAll("selection");
        if (ids.length !== 1 || tokens.length !== 1) return errorResponse(c, "invalid_request");
        const session = options.select(ids[0], tokens[0]);
        if (!session) return errorResponse(c, "command_conflict");
        params.delete("adventure");
        params.delete("selection");
        return await handle(c, url, session.game, session);
      } catch {
        console.error(`[player-api] ${method} ${path} failed`);
        return errorResponse(c, "internal_error");
      }
    });
  }

  playerRoute("GET", "/player/snapshot", async (c, url, game, session) => {
    if (url.searchParams.size !== 0) return errorResponse(c, "invalid_request");
    const snapshot = game.snapshot();
    return c.json(PlayerSnapshotSchema.parse(await (session?.track(snapshot) ?? snapshot)));
  });

  playerRoute("POST", "/player/commands", async (c, url, game, session) => {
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

    // Never hold a switch hostage to a slow upload, or admit it after retirement.
    if (session?.signal.aborted) return errorResponse(c, "command_conflict");
    const submission = game.submit(parsed.data);
    const receipt = await (session?.track(submission) ?? submission);
    if (receipt.status === "conflict") return errorResponse(c, "command_conflict");
    return c.json(PlayerReceiptSchema.parse(receipt), 202);
  });

  playerRoute("GET", "/player/events", (c, url, game, session) => {
    const after = cursorFromRequest(url.searchParams, c.req.header("Last-Event-ID"));
    if (after === undefined) return errorResponse(c, "invalid_request");
    return streamPlayerEvents(c, game, after, session);
  });

  return app;
}

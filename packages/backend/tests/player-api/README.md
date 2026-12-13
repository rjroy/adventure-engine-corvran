# Stage 4 player transport contract

The Table Hono entry point serves only the following routes. Next should expose dedicated routes at `/api/player/{snapshot,commands,events}` and forward each to its corresponding `/player/…` route over the Table socket. Do not point the legacy `/api/daemon/[...path]` route at that socket.

| Method and daemon path | Wire contract |
| --- | --- |
| `GET /player/snapshot` | `200` JSON: `{version:1, character:{id,name,sheet?}, sceneRevision, cursor, floor, pending, pauseReason?, memory, transcript}`. The transcript and cursor are from the same player checkpoint. `floor` is `human`, `table`, or `paused`. |
| `POST /player/commands` | JSON `{key,expectedRevision,intent}`. Use the Table human intent discriminants, plus `{kind:"pause"}` and `{kind:"resume"}`. `202` JSON `{version:1,key,status:"accepted",requestId?}` is a receipt, not the outcome. Keep the key for retries of the same intent. For a conflict, refresh before submitting a new intent. |
| `GET /player/events?after=N` | `200 text/event-stream`. Replay player events strictly after `N`, then tail the same feed. `Last-Event-ID` takes precedence on reconnect. Either cursor is a nonnegative safe integer in decimal; if absent, start at `0`. Each `event: player` frame has `id: <cursor>` and JSON `{version:1,cursor,kind:"delivery",delivery}` or `{version:1,cursor,kind:"state",state}`. |

To load or refresh, render the snapshot, then open `EventSource` at `?after=<snapshot.cursor>`. A delivery adds a transcript entry. A state event replaces the snapshot's non-transcript fields other than `version` and `cursor`; both event kinds advance the cursor. On reconnect, preserve `Last-Event-ID` through the proxy. A disconnected viewer does not pause gameplay. If the source fails after opening, it can close without a terminal application event; reconnect from the last good cursor.

No query parameters are accepted except the SSE `after`; no command fields can select an actor, role, adventure, or source. The daemon accepts only its configured local authority and exact local browser origin, rejecting forwarded authority as proof of trust. Reads may omit `Origin`; a command POST must carry the allowed `Origin`. The proxy should validate the browser origin and authority before forwarding and set the daemon authority itself. No generic proxy or cross-origin preflight is needed.

Errors before streaming are JSON `{version:1,error:{code,message}}`. Codes: `400 invalid_request`, `403 forbidden`, `404 not_found` (including unlisted methods), `409 command_conflict`, `500 internal_error`. Messages are safe for display; no exception body, private text, or file path belongs in a response. Next should likewise sanitize its own proxy failures.

## Verification

From the repository root, build the shared package before validating the suite:

```sh
bunx tsc --build packages/shared
bun test packages/backend/tests/player-api
```

The suite calls the isolated Hono `createPlayerApp` directly with a fake game already bound to one human. It uses the shared wire types and exercises routing, framing, replay requests, viewer cancellation, and error privacy. It does not cover durable commit/recovery, participant projection, or the real Next/socket/browser path.

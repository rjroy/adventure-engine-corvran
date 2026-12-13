# Table internals

For the two launch commands, see [Play the Table](USAGE.md). For test commands and coverage, see [Table tests](testing/table.md).

## Local application

[`./setup`](../setup) installs the locked Bun dependencies and builds production Next.js. Use Linux with glibc and an accessible `/proc`, Node.js 20.9 or later, and Bun on `PATH`. Setup checks the OpenCode SDK and plugin are pinned to 2.5.1. Use a host without `/etc/opencode` and a checkout without dotenv files; Setup does not change machine-wide OpenCode policy.

[`./play`](../play) starts the Table daemon and the production Next.js server. Next listens on a free loopback port and forwards only the player routes to the daemon over a private Unix socket. The daemon binds the API to the sample's one human player. Play opens the browser after the daemon snapshot and web checks pass. Ctrl-C stops the daemon and Next, not the managed OpenCode service. Do not expose the web listener or the player API to the LAN or through a public proxy.

### Save location

On first launch, Play copies the [council library example](../packages/backend/examples/library.json) into a private profile without replacing an existing config or save. By default it uses `~/.local/share/corvran-table/library/`. If `XDG_DATA_HOME` is an absolute path, it uses `$XDG_DATA_HOME/corvran-table/library/` instead. In that profile:

- `library.json` is the adventure config.
- `library-data/` is the save directory.
- `library-data/table/journal.sqlite3` contains the durable checkpoint and journal.

Keep both the config and save private. They can contain hidden world notes and character sheets. The config must be a regular file owned by the daemon user. Relative `adventureRoot` and `packageDirectories` entries resolve from the config's directory; the adventure root must be a private, existing directory owned by the daemon user.

Only one daemon can own a Table socket or write an adventure at a time. A leftover socket lock file does not by itself mean a daemon is still running. The daemon can reclaim a verified stale socket. If it reports a storage recovery conflict, keep the journal intact for investigation.

### OpenCode service and privacy

The [launcher](../packages/backend/src/launcher/opencode-service.ts) discovers an already-running local OpenCode service for the current `HOME` and XDG profile. To avoid disrupting your OpenCode sessions, Corvran never starts, stops, or replaces the service. If the service is unavailable, open OpenCode and sign in before retrying `./play`. Corvran accepts only a local loopback service and uses its default enabled chat model with tool support and an active OAuth subscription. The Apocrypha sample needs at least 32,768 context tokens. No separate provider URL or API key is needed.

The role plugin runs in a temporary OpenCode Location outside the checkout and save. Corvran disables inherited plugins for Table roles. This is not an import sandbox: use only an OpenCode service whose existing plugins you trust.

The player view filters out other roles' private material, but trusted local clients with access to the same OpenCode service can see the Table's OpenCode sessions. Role inputs may go to the subscription provider. Do not share checkpoints, session details, or snapshot bodies in bug reports.

### Optional Narrator

The bundled sample has no Narrator. To use one in a fresh custom adventure, add this object to `participants` in a private copy of the config before its first launch:

```json
{"id":"narrator","name":"Narrator","role":"narrator","controller":"agent"}
```

Use a new `adventureID` and a separate empty `adventureRoot`. Do not change the roster of an existing save or edit the bundled example to change the default. The daemon takes a custom config through `TABLE_CONFIG_PATH`; `./play` uses the sample profile described above.

The Narrator formats observations meant for the human after the GM commits. It can ask the GM to clarify the committed scene; the GM can only answer or refuse. Factual answers and check offers still come directly from the GM. If narration pauses, **Resume** retries it and **Use GM response** publishes the GM's original observations. Neither re-adjudicates the turn.

## In-memory Table

[`openTable`](../packages/backend/src/table/index.ts) starts one adventure:

```ts
await openTable({ system, participants, world, agents })
```

Supply exactly one GM (`role: "gm", controller: "agent"`) and one human character (`role: "character", controller: "human"`). All other characters use `"agent"`. `agents` maps participant IDs to callbacks; `runAgent` is an optional fallback, including for characters created during play.

- `submit({ key, expectedRevision, intent })` binds the human from the roster. Use the revision from `humanView()`. Retrying the same key and intent returns the original receipt, even after the scene changes. `wait` asks the GM to act; `continue` takes the next still-valid invitation. A private GM question returns the floor to the human without granting queued invitations. A `say` addressee is a hint to the GM, not a delivery instruction. Human `remember` and `recall` stay private.
- `await step()` runs at most one agent and returns its ID, or `null` at a pause, human turn, or idle boundary. No background loop runs. `pause()` stops further queued work but lets an in-flight activation finish. `resume()` replenishes the exchange budget without losing queued requests or replies.
- Each agent receives a cloned context and a bound `call(tool)`. `inbox` contains new deliveries; `recent` holds up to 30 prior deliveries. Commands use `intent`. One successful outward intent or explicit wait closes the character's tools. A resumed character gets `resumedBy` and its own `resumedRequest`. The GM gets `request` and, for a check response, `relatedCheck` and `checkAttempt`. The runtime should honor `signal` and report incremental token usage with `reportTokens`.
- `humanView()` includes only the bound human's sheet, observations, checks, and memory. `systemView(id)` is a trusted server lookup, not a player API.

### Persistence

`inspect()` returns a private JSON-serializable snapshot. `restoreTable(snapshot, runtimeOptions)` restores trusted daemon state, not client JSON. Neither function implements durable storage, locks, or transactions. An action or accepted check with no outcome remains pending and pauses the Table. A recorded roll binds later retries: `roll_check` returns the same receipt, and the GM must resolve the outcome rather than refuse or redraw.

Both `openTable` and `restoreTable` accept `durableRoll(requestId, checkId, produce)`. Bind it to one adventure. Return the saved die values for the operation or call `produce()` and persist the face values in system die order before resolving. The GM sees the dice only after the promise resolves. A restored snapshot can predate the journal entry, so use the same request and check IDs to retrieve the saved values. Without this callback, rolls are recorded only in memory.

### System packages

Explicit `freeform` needs no package. Other systems load from trusted `packageDirectories`; when omitted, the bundled Apocrypha package is available. Each directory contains `table-system.json`. A version 1 package declares a stable `id`, a GM Markdown `bootstrap`, `introductions.character`, and `references` with an `id`, relative Markdown `path`, and allowed `roles`. A package with `capabilities: ["dice"]` must declare `checkDice` as a list of `{ label, sides }`. Agents get a fixed tool set and retrieve rules and references by ID, not arbitrary path.

## Player transport

The [shared schemas](../packages/shared/src/player.ts) define the versioned wire format. Next exposes the three routes under `/api/player` and forwards each to its corresponding `/player` route on the daemon.

| Method and daemon path | Response and cursor behavior |
| --- | --- |
| `GET /player/snapshot` | `200` JSON with player state, scoped rules if available, transcript, and cursor. The transcript and cursor come from the same player checkpoint. |
| `POST /player/commands` | Accepts `{key,expectedRevision,intent}`. A `202` receipt is not the outcome. Preserve the key when retrying the same intent. On a conflict, refresh before sending a new intent. |
| `GET /player/events?after=N` | `200 text/event-stream`. Replay strictly after `N`, then follow the same feed. `Last-Event-ID` takes precedence on reconnect. A cursor is a nonnegative safe integer in decimal and defaults to `0`. Each `event: player` frame has its cursor as the SSE ID and carries either a `delivery` or `state` event. |

Render the snapshot before opening `EventSource` at `?after=<snapshot.cursor>`. A delivery appends to the transcript. A state event replaces the player-state fields without replacing the transcript or snapshot rules. Both events advance the cursor. Preserve `Last-Event-ID` through the proxy. Disconnecting a viewer does not pause the Table. A stream can close without a terminal application event; reconnect from the last good cursor.

Only `after` is accepted as a query parameter. A command cannot select an actor, role, adventure, or source. The daemon accepts the configured local authority and exact browser origin; forwarded authority is not proof of trust. A read may omit `Origin`, but a command must carry the allowed `Origin`. Next validates browser requests and sets the daemon authority itself, without a generic proxy or cross-origin preflight.

Daemon errors before streaming are `{version:1,error:{code,message}}`: `400 invalid_request`, `403 forbidden`, `404 not_found` for unlisted routes or methods, `409 command_conflict`, or `500 internal_error`. The [Next proxy](../packages/web/app/api/player/forward.ts) uses the same shape for its own errors, including `502 internal_error` when the daemon is unavailable and `503 internal_error` when the proxy is not configured. Neither returns raw exceptions, private text, or file paths.

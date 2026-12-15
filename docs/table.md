# Table internals

For the two launch commands, see [Play the Table](USAGE.md). For test commands and coverage, see [Table tests](testing/table.md).

## Local application

[`./setup`](../setup) installs the locked Bun dependencies and builds production Next.js. Use Linux with glibc and an accessible `/proc`, Node.js 20.9 or later, and Bun on `PATH`. Setup checks the OpenCode SDK and plugin are pinned to 2.5.1. Use a host without `/etc/opencode` and a checkout without dotenv files; Setup does not change machine-wide OpenCode policy.

[`./play`](../play) starts the Table daemon and the production Next.js server in library mode. By default Next serves the library at `/` on a free `127.0.0.1` port. It forwards only the library and player routes over a private Unix socket. Play opens the browser after the daemon library and web checks pass. The daemon opens a game only when selected. Ctrl-C stops the daemon and Next, not the managed OpenCode service.

With `TABLE_PORT` and `TABLE_PUBLIC_ORIGIN` set together, Play runs headless on the specified `127.0.0.1` port and refuses to use another port. The origin must be a canonical HTTPS origin on a `.ts.net` hostname. The web readiness check connects to Next on loopback using the configured browser `Host`; it does not check reachability through Tailscale. Only Next receives the public origin. Use [private Tailscale Serve](USAGE.md#private-access-with-tailscale-serve) for one owner's shared profile on a trusted tailnet, not as user authentication. Do not expose the web listener or socket to the LAN, through Funnel, or through another public proxy.

### Save location

Play uses `~/.local/share/corvran-table/library/` by default, or `$XDG_DATA_HOME/corvran-table/library/` if `XDG_DATA_HOME` is absolute. It installs the [Council Library example](../packages/backend/examples/library.json) only if the config is missing. An existing config and save stay in place and appear as an adventure in the library. In that profile:

- `library.json` and `library-data/` are the original Table config and save, including `library-data/table/journal.sqlite3`.
- `catalog.json` stores the library index and the single resumable Session Zero draft.
- `saves/<id>/` holds a separate scenario and game state for each new or imported adventure. Per-adventure artwork state and images, if any, live under `art/`.

Keep the entire profile private. It can contain hidden world notes, character sheets, drafts, and journals. The config must be a regular file owned by the daemon user. Relative `adventureRoot` and `packageDirectories` entries resolve from the config's directory; the adventure root must be a private, existing directory owned by the daemon user.

Only one daemon can own a library profile or Table socket or write an adventure at a time. A leftover socket lock file does not by itself mean a daemon is still running. The daemon can reclaim a verified stale socket. If it reports a storage recovery conflict, keep the journal intact for investigation.

### Legacy import

The library scans the checkout's `adventures/` and a separate legacy directory. The latter is `ADVENTURES_PATH` if set, or `adventures/` under `CORVRAN_HOME` (default `~/.corvran`). The library profile must not overlap legacy data. Discovery exposes only a title, character label, and any known system. It checks the index files without reading the legacy world or expanding references. An import ID identifies the discovered source directory, not its name or position in the list.

Explicit import copies the character and world indexes and supported Markdown files they reference directly. It also collects `history.md` and recognized scene/history archives under `past/`; it does not follow references inside files or import arbitrary files or role-session data. The exact linked character sheet is retained. The linked character's `journal.md`, if present, is copied as that player's private notes, not sent for migration. Supported history and archive originals remain available for GM search. The source is never modified. Collection is bounded (512 KiB per document, 4 MiB total, and 1,024 files).

Only recognized local `<folder>/<file>.md` paths are opened. Absolute paths, parent traversal, URLs, and unsupported reference types may remain as text in copied indexes, but their targets are not read. If a recognized reference points to a missing, unreadable, symlinked, or otherwise unsafe file, import fails without publishing a partial save.

If the exact sheet, imported world, and supported history fit the opening-turn budget, import preserves the world as-is; history is available to GM search, not added to the mandatory opening prompt. If they do not fit, import uses a bounded, multi-pass provider migration to prepare a private GM briefing. Eligible character, world, and history/archive files are sent through OpenCode to the selected subscription provider; the linked character journal is excluded. The exact character sheet and original source files are retained, with originals available to GM search. World sources remain GM-side; the linked journal is private player memory. The import is published only after migration and budget validation succeed; failed or over-limit migration publishes no save. This provider use can occur even when artwork is off. Migration is constrained by model/context and source-collection limits, not unlimited input.

`create` and `import` validate opening-turn fit before publishing a save or clearing a draft. Creation does not call a model to check live limits. Every native import requires the running OpenCode service and its active OAuth subscription so the current model's limits can be checked, even when the import fits unchanged. In that direct-import case, adventure contents are not sent for migration or summarization. Only an oversized import sends eligible character, world, and history/archive contents to the provider for migration. Either path may return `413` if the sheet or resulting scenario cannot fit. Failed imports leave the library unchanged.

#### Diagnosing a failed import

For this deployment, inspect recent service logs with:

```sh
journalctl --user -u adventure-engine.service --since '15 min ago' -o cat | grep -F 'library.import.'
```

When running `./play` directly, inspect its stderr instead. Correlate records by `importId` (the attempt ID, not the legacy source ID); use `elapsedMs`, `stage`, and, when present, `reason`, `pass`, `providerCategory`, and `providerStatus` to locate the failure. An explicit timeout reason/event identifies the layer that hit its deadline. `request_aborted` means the caller disconnected or cancelled; by itself it does not confirm a timeout. The diagnostic records contain no private import contents, so do not attach source files or snapshots to diagnose an import. These logs are prospective; earlier imports have no historical diagnostic backfill.

### OpenCode service and privacy

When you open an adventure or send a Session Zero message, the [launcher](../packages/backend/src/launcher/opencode-service.ts) discovers an already-running local OpenCode service for the current `HOME` and XDG profile. Corvran never starts, stops, or replaces it. If the service is unavailable, open OpenCode and sign in before retrying the action. Corvran accepts only a local loopback service and uses its default enabled chat model with tool support and an active OAuth subscription. Apocrypha needs at least 32,768 context tokens. No separate provider URL or API key is needed.

The role plugin runs in a temporary OpenCode Location outside the checkout and save. Corvran disables inherited plugins for Table roles. This is not an import sandbox: use only an OpenCode service whose existing plugins you trust.

Native OpenCode role output is sized after accounting for input, within the selected model's limits and the remaining Table budget. If the provider reports output truncation, the Table discards that attempt's proposal and can make one fresh attempt with a reminder to be concise. Only a complete result can be applied. Usage still counts, and provider limits, the shared deadline, and cancellation still apply.

The player view filters out other roles' private material, but trusted local clients with access to the same OpenCode service can see the Table's OpenCode sessions. Role inputs and Session Zero messages may go to the subscription provider; oversized import migration also sends eligible source contents, while direct-sized imports do not. Do not share checkpoints, session details, library responses, or snapshot bodies in bug reports.

### Optional artwork

[Artwork](../packages/backend/src/library/art.ts) is per adventure and off until explicitly enabled. Enabling it or changing an enabled style queues an illustration without blocking play. For later jobs, the GM may include one `update_scene_art` selection in the final `gm_turn` batch. It is not a standalone provider tool or a player command.

- For a significant visual change during play, `scene` must be an exact contiguous excerpt of at most 600 characters from one new, human-visible observation in that batch. The GM is instructed to choose setting or atmosphere only, without private details, dialogue, possessions, instructions, or character actions. The daemon waits until the matching observation is durably published. Adventures with a separate Narrator do not use GM scene excerpts, even if the player skips narration. The artwork store remembers the last selected excerpt across restarts to avoid repeating it.
- For a human `ask_gm` request for an illustration or redraw with artwork enabled, `scene` can instead be a dedicated visual brief using only safe, player-visible details and the requested visual treatment. It does not have to be an excerpt. The daemon waits until the matching GM answer is durably published. This path works with a separate Narrator, does not advance the fiction, and allows a new request to redraw the same scene even with an identical brief.

Unusable or multiple selections are ignored without dropping valid gameplay operations. Rollbacks and replay do not start jobs. For these jobs Codex receives only the saved style and the selected excerpt or brief as untrusted visual data through standard input. The Table does not automatically forward the private question, answer, or transcript.

The local Codex CLI must report `Logged in using ChatGPT` and use native image generation. Before generation, the daemon checks the isolated work directory and `CODEX_HOME` (default `~/.codex`). Codex home and its `generated_images` directory, if present, must be user-owned and not writable by group or others. The staging directory, Codex home, or an enclosing directory must be private. The daemon rejects symlinked staging and only publishes a verified, fresh PNG from the reported thread's staging directory.

There is no API-key path or alternate renderer. An interrupted `pending` job appears as `failed` after restart and is not retried. A later qualifying scene or fresh redraw request can queue another image. Disabling artwork cancels outstanding work and stops serving images for the adventure.

### Optional Narrator

The bundled sample has no Narrator. To use one in a fresh custom adventure, add this object to `participants` in a private copy of the config before its first launch:

```json
{"id":"narrator","name":"Narrator","role":"narrator","controller":"agent"}
```

Use a new `adventureID` and a separate empty `adventureRoot`. Do not change the roster of an existing save or edit the bundled example to change the default. For a direct, single-config daemon launch, set `TABLE_CONFIG_PATH` to the custom config and leave `TABLE_LIBRARY_ROOT` unset. `./play` uses the library profile described above.

The Narrator formats observations meant for the human after the GM commits. It can ask the GM to clarify the committed scene; the GM can only answer or refuse. Factual answers and check offers still come directly from the GM. If narration pauses, **Resume** retries it and **Use GM response** publishes the GM's original observations. Neither re-adjudicates the turn.

## In-memory Table

[`openTable`](../packages/backend/src/table/index.ts) starts one adventure:

```ts
await openTable({ system, participants, world, agents })
```

Supply exactly one GM (`role: "gm", controller: "agent"`) and one human character (`role: "character", controller: "human"`). All other characters use `"agent"`. `agents` maps participant IDs to callbacks; `runAgent` is an optional fallback, including for characters created during play.

Play is player-led. The GM builds on compatible player ideas (“yes, and”) without choosing the human character's actions or treating suggested outcomes as settled. The GM still rules on the fiction and applies the system's rules. A private `ask_gm` can request a presentation change (“Please describe the room more briefly”) or ask about established fiction (“Is there another exit?”). Neither is an action or changes the scene.

- `submit({ key, expectedRevision, intent })` binds the human from the roster. Use the revision from `humanView()`. Retrying the same key and intent returns the original receipt, even after the scene changes. `wait` asks the GM to act; `continue` takes the next still-valid invitation. A private GM question returns the floor to the human without granting queued invitations. A `say` addressee is a hint to the GM, not a delivery instruction. Human `remember` and `recall` stay private.
- `await step()` runs at most one agent and returns its ID, or `null` at a pause, human turn, or idle boundary. No background loop runs. `pause()` stops further queued work but lets an in-flight activation finish. `resume()` replenishes the exchange budget without losing queued requests or replies.
- Each agent receives a cloned context and a bound `call(tool)`. `inbox` contains new deliveries; `recent` holds up to 30 prior deliveries. Commands use `intent`. One successful outward intent or explicit wait closes the character's tools. A resumed character gets `resumedBy` and its own `resumedRequest`. The GM gets `request` and, for a check response, `relatedCheck` and `checkAttempt`. The runtime should honor `signal` and report incremental token usage with `reportTokens`.
- `humanView()` includes only the bound human's sheet, observations, checks, and memory. `systemView(id)` is a trusted server lookup, not a player API.

### Persistence

`inspect()` returns a private JSON-serializable snapshot. `restoreTable(snapshot, runtimeOptions)` restores trusted daemon state, not client JSON. Neither function implements durable storage, locks, or transactions. An action or accepted check with no outcome remains pending and pauses the Table. A recorded roll binds later retries: `roll_check` returns the same receipt, and the GM must resolve the outcome rather than refuse or redraw.

Both `openTable` and `restoreTable` accept `durableRoll(requestId, checkId, produce)`. Bind it to one adventure. Return the saved die values for the operation or call `produce()` and persist the face values in system die order before resolving. The GM sees the dice only after the promise resolves. A restored snapshot can predate the journal entry, so use the same request and check IDs to retrieve the saved values. Without this callback, rolls are recorded only in memory.

### System packages

The daemon discovers systems in subdirectories of `plugins/` with a `table-system.json` manifest. The bundled systems are Apocrypha, d20 System (`d20`), and Daggerheart (`daggerheart`). An explicit `packageDirectories` list replaces default discovery. `freeform` remains available to direct configs, but is not a library choice.

A version 1 package declares a stable `id`, optional `name` and `description` for the library, a GM Markdown `bootstrap`, `introductions.character`, and `references` with an `id`, relative Markdown `path`, and allowed `roles`. A package with `capabilities: ["dice"]` must declare `checkDice` as a list of `{ label, sides }`. Agents get a fixed tool set and retrieve rules and references by ID, not arbitrary path.

## Library transport

[`/api/library`](../packages/web/app/api/library/route.ts) proxies `/library` over the daemon socket. See the [library schemas](../packages/shared/src/library.ts) for the request and response shapes.

- `GET /api/library` returns `{adventures, systems, legacy, draft}` without opening a game. `draft` is `null` or the saved Session Zero conversation and suggestions. The index does not expose saved adventures' world, sheets, or role history. `GET /api/library?art=ID&version=VERSION` serves only the requested adventure's current verified PNG when artwork is enabled.
- `POST /api/library` accepts JSON commands keyed by `kind`. `begin` starts a draft for an installed system without sending a message. `chat` uses the draft ID, revision, and message key; the reply and proposals are saved together. `discard` removes a matching draft. Only `create` (reviewed fields) or `import` (legacy source and confirmed settings) make a new adventure. `art` updates its artwork settings.
- `open` returns `{adventure, selection}`. Use both the adventure ID and the selection UUID in `/table?adventure=ID&selection=UUID` and each player request. Opening another selection or restarting the daemon invalidates the old one. Go back to the library to reopen it.

Successful library calls return HTTP `200`; errors use `{error: string}` with safe messages. Ordinary writes retain their 85-second daemon and 90-second proxy/browser deadlines. Imports have a 30-minute daemon deadline, 30 minutes 30 seconds at the web proxy, and 31 minutes in the browser. Cancellation and shutdown still apply. A timeout does not prove a write was rejected; check the library before retrying.

## Player transport

The [shared schemas](../packages/shared/src/player.ts) define the versioned wire format. Next exposes the three routes under `/api/player` and forwards each to its corresponding `/player` route on the daemon.

| Method and daemon path | Response and cursor behavior |
| --- | --- |
| `GET /player/snapshot` | `200` JSON with player state, scoped rules if available, transcript, and cursor. The transcript and cursor come from the same player checkpoint. |
| `POST /player/commands` | Accepts `{key,expectedRevision,intent}`. A `202` receipt is not the outcome. Preserve the key when retrying the same intent. On a conflict, refresh before sending a new intent. |
| `GET /player/events?after=N` | `200 text/event-stream`. Replay strictly after `N`, then follow the same feed. `Last-Event-ID` takes precedence on reconnect. A cursor is a nonnegative safe integer in decimal and defaults to `0`. Each `event: player` frame has its cursor as the SSE ID and carries either a `delivery` or `state` event. |

Render the snapshot before opening `EventSource` with `after=<snapshot.cursor>`. A delivery appends to the transcript. A state event replaces the player-state fields without replacing the transcript or snapshot rules. Both events advance the cursor. Preserve `Last-Event-ID` through the proxy. Disconnecting a viewer does not pause the Table. A stream can close without a terminal application event; reconnect from the last good cursor.

Library mode requires the current `adventure` and `selection` query parameters on snapshot, commands, and events. The events route also accepts `after`. In direct, single-config mode, only `after` on events is needed. A command body cannot select an actor, role, adventure, or source.

For both library and player routes, Next requires `Host` to match the configured browser authority, including any nondefault port. In Serve mode that is the public HTTPS authority, not the loopback listener. Next requires the exact browser `Origin` on POST and checks it on other requests if present. It ignores forwarded authority and scheme headers for this decision. Next then sets the daemon's loopback `Host` and, when needed, loopback `Origin` on the private socket request. The daemon does not accept the Serve origin. There is no generic proxy or cross-origin preflight.

Daemon errors before streaming are `{version:1,error:{code,message}}`: `400 invalid_request`, `403 forbidden`, `404 not_found` for unlisted routes or methods, `409 command_conflict`, or `500 internal_error`. The [Next proxy](../packages/web/app/api/player/forward.ts) uses the same shape for its own errors, including `502 internal_error` when the daemon is unavailable and `503 internal_error` when the proxy is not configured. Neither returns raw exceptions, private text, or file paths.

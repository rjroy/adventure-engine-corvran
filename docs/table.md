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
- `saves/<id>/` holds a separate scenario and game state for each adventure created in the library.
- `art/` holds per-adventure artwork state and images, if any.

Keep the entire profile private. It can contain hidden world notes, character sheets, drafts, and journals. The config must be a regular file owned by the daemon user. Relative `adventureRoot` and `packageDirectories` entries resolve from the config's directory; the adventure root must be a private, existing directory owned by the daemon user.

Only one daemon can own a library profile or Table socket or write an adventure at a time. A leftover socket lock file does not by itself mean a daemon is still running. The daemon can reclaim a verified stale socket. If it reports a storage recovery conflict, keep the journal intact for investigation.

### OpenCode service and privacy

When you open an adventure or send a Session Zero message, the [launcher](../packages/backend/src/launcher/opencode-service.ts) discovers an already-running local OpenCode service for the current `HOME` and XDG profile. Corvran never starts, stops, or replaces it. If the service is unavailable, open OpenCode and sign in before retrying the action. Corvran accepts only a local loopback service and requires an enabled chat model with tool support and an active OAuth subscription. Apocrypha needs at least 32,768 context tokens. No separate provider URL or API key is needed.

The optional `TABLE_MODEL` environment variable selects one OpenCode subscription catalog ID (`provider/model`) for Session Zero and all gameplay agents for that launch. When unset, the Table uses OpenCode's default. An invalid or unavailable explicit selection fails without falling back. This does not change OpenCode settings.

The role plugin runs in a temporary OpenCode Location outside the checkout and save. Corvran disables inherited plugins for Table roles. Use only an OpenCode service whose existing plugins you trust.

Each role inference fits the selected model's context, input, and output limits. If the native provider reports output truncation, the Table discards that proposal and can make one fresh attempt with a reminder to be concise. The retry has its own model context but shares the deadline and cancellation signal. Only a complete proposal can be applied, and usage from both generations is recorded for diagnostics.

The player view filters out other roles' private material, but trusted local clients with access to the same OpenCode service can see the Table's OpenCode sessions. Role inputs and Session Zero messages may go to the subscription provider. Do not share checkpoints, session details, library responses, or snapshot bodies in bug reports.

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

Use a new `adventureID` and a separate empty `adventureRoot`. Do not change the roster of an existing save or edit the bundled example to change the default.

For a direct, single-config daemon launch (`bun run daemon`), leave `TABLE_LIBRARY_ROOT` unset and set:

- `TABLE_CONFIG_PATH` to the custom config file.
- `TABLE_SOCKET_PATH` to an absolute socket path in an existing private directory owned by the daemon user (mode `0700`).
- `TABLE_BROWSER_ORIGIN` to the exact loopback origin of your web client, such as `http://127.0.0.1:3000`, without a trailing slash.

The direct daemon also accepts the optional `TABLE_MODEL` environment variable. `./play` uses the library profile described above instead.

The Narrator formats observations meant for the human after the GM commits. It can ask the GM to clarify the committed scene; the GM can only answer or refuse. Factual answers and check offers still come directly from the GM. If narration fails, **Resume** retries it and **Use GM response** publishes the GM's original observations. Neither re-adjudicates the turn.

### Finishing an exchange

The durable Game uses the same Table scheduler for both manual stepping and the player-driven pump. At the activation or elapsed-time limit, it checks for a new delivery in the human's committed inbox since the exchange began. Private GM work, a changed scene revision, and buffered Narrator input do not count. If the player already has an outcome and no ruling remains pending, the floor returns to the player without running optional characters. Queued invitations that still apply remain available through **Continue**.

Otherwise the Game makes up to three GM-only resolution attempts, one per scheduler step. Each gets a fresh 60-second deadline (`OpenGameOptions.resolutionBudgetMs` can override it). The GM is prompted to resolve the pending work, defer optional activity, and give the player a perceptible outcome or decision. The attempt charge is saved before generation. A completed but silent attempt uses up a charge, and a partial proposal does not change the fiction. Completed reads and durable dice receipts carry forward with the original pending request. Neither reopening nor automatic recovery replays committed consequences.

The Narrator does not run during resolution. The GM can deliver directly to the player or hand off a buffered account unchanged, without publishing private clarifications. Once there is a delivery and no remaining ruling, the Game returns the floor. After three unsuccessful attempts, **Resume** authorizes another try with the saved work intact. A manual pause or a provider failure is distinct and stops automatic stepping.

## In-memory Table

[`openTable`](../packages/backend/src/table/index.ts) starts one adventure:

```ts
await openTable({ system, participants, world, agents })
```

Supply exactly one GM (`role: "gm", controller: "agent"`) and one human character (`role: "character", controller: "human"`). All other characters use `"agent"`. `agents` maps participant IDs to callbacks; `runAgent` is an optional fallback, including for characters created during play.

Play is player-led. The GM builds on compatible player ideas (“yes, and”) without choosing the human character's actions or treating suggested outcomes as settled. The GM still rules on the fiction and applies the system's rules. A private `ask_gm` can request a presentation change (“Please describe the room more briefly”) or ask about established fiction (“Is there another exit?”). Neither is an action or changes the scene.

- `submit({ key, expectedRevision, intent })` binds the human from the roster. Use the revision from `humanView()`. Retrying the same key and intent returns the original receipt, even after the scene changes. `wait` asks the GM to act; `continue` takes the next still-valid invitation. A private GM question returns the floor to the human without granting queued invitations. A `say` addressee is a hint to the GM, not a delivery instruction. Human `remember` and `recall` stay private.
- `await step()` runs at most one agent and returns its ID, or `null` at a pause, human turn, or idle boundary. No background loop runs. `pause()` stops further queued work but lets an in-flight activation finish. `resume()` replenishes the exchange budget without losing queued requests or replies.
- An exchange allows 12 agent activations, including the GM, and five minutes of cumulative activation time by default. A bare Table pauses at the limit if work remains. Query rounds, reflection, and generation retries within one activation do not use another activation. Each inference gets a fresh countdown and guidance to finish and return control when the allowance is low. Token use and Table tool calls are counted for diagnostics, not capped across the exchange.
- Each agent receives a cloned context and a bound `call(tool)`. `inbox` contains new deliveries; `recent` holds up to 30 prior deliveries. Commands use `intent`. One successful outward intent or explicit wait closes the character's tools. A resumed character gets `resumedBy` and its own `resumedRequest`. The GM gets `request` and, for a check response, `relatedCheck` and `checkAttempt`. The runtime should honor `signal` and report incremental token usage with `reportTokens`.
- `humanView()` includes only the bound human's sheet, observations, checks, and memory. `systemView(id)` is a trusted server lookup, not a player API.
- The GM can use `update_world` to create or revise a private world note without replacing the world briefing. `search_world` searches notes and past play; `read_world` reads a matching record by ID or the briefing when called without an ID. These tools are not available to characters.

### Dice

`roll_check` records an accepted check using the system's declared dice. It requires an accepted offer and returns the same receipt on repeat calls. The GM cannot reject the recorded check outcome or redraw those dice.

Use `roll_dice` for a separate roll, such as damage after a hit or healing. It is GM-only and does not accept, resolve, or reroll a check. For example:

```json
{"name":"roll_dice","id":"sword-damage","groups":[{"count":2,"sides":6,"label":"Damage","modifier":3}]}
```

Give each distinct roll in the current request a different stable ID. Repeat the ID and specification to recover its receipt; a different specification with the same ID is rejected. Each call accepts 1–8 groups, 1–20 dice per group and at most 64 dice in all. Dice have 2–1,000 sides; group modifiers are integers from −1,000 to +1,000 and default to zero. IDs and optional labels are nonblank and up to 64 characters. The private receipt includes each group's faces, modifier and total, plus the combined total. Apply the system's rules to those results rather than inventing numbers.

### Persistence

`inspect()` returns a private JSON-serializable snapshot. `restoreTable(snapshot, runtimeOptions)` restores trusted daemon state, not client JSON. Neither function implements durable storage, locks, or transactions. An action or accepted check with no outcome remains pending and pauses the Table. A recorded roll binds later retries: `roll_check` returns the same receipt, and the GM must resolve the outcome rather than refuse or redraw.

Both `openTable` and `restoreTable` accept `durableRoll(requestId, checkId, produce)`. Bind it to one adventure. Return the saved die values for the operation or call `produce()` and persist the face values in system die order before resolving. The GM sees the dice only after the promise resolves. A restored snapshot can predate the journal entry, so use the same request and check IDs to retrieve the saved values. Without this callback, rolls are recorded only in memory.

For auxiliary dice, supply `durableDiceRoll(requestId, rollId, produce)`. Return the existing record or synchronously call `produce()` and persist its specification and faces before resolving. Without the callback, pending auxiliary rolls live in the Table snapshot until their request completes. In the daemon, they are stored in SQLite under a separate operation namespace from checks. A retry or restart puts those saved receipts into the GM's first prompt for the pending request, even if the last scheduler checkpoint predates the draw. The receipts do not go directly to the player.

### System packages

The daemon discovers systems in subdirectories of `plugins/` with a `table-system.json` manifest. The bundled systems are Apocrypha, d20 System (`d20`), and Daggerheart (`daggerheart`). An explicit `packageDirectories` list replaces default discovery. `freeform` remains available to direct configs, but is not a library choice.

A version 1 package declares a stable `id`, optional `name` and `description` for the library, a GM Markdown `bootstrap`, `introductions.character`, and `references` with an `id`, relative Markdown `path`, and allowed `roles`. A package with `capabilities: ["dice"]` must declare `checkDice` as a list of `{ label, sides }`. Agents get a fixed tool set and retrieve rules and references by ID, not arbitrary path.

## Library transport

[`/api/library`](../packages/web/app/api/library/route.ts) proxies `/library` over the daemon socket. See the [library schemas](../packages/shared/src/library.ts) for the request and response shapes.

- `GET /api/library` returns `{adventures, systems, draft}` without opening a game. `draft` is `null` or the saved Session Zero conversation and suggestions. The index does not expose saved adventures' world, sheets, or role history. `GET /api/library?art=ID&version=VERSION` serves only the requested adventure's current verified PNG when artwork is enabled.
- `POST /api/library` accepts JSON commands keyed by `kind`. `begin` starts a draft for an installed system without sending a message. `chat` uses the draft ID, revision, and message key; the reply and proposals are saved together. `discard` removes a matching draft. `create` saves the reviewed setup as a new adventure and clears the draft. `art` updates an adventure's artwork settings.
- `open` returns `{adventure, selection}`. Use both the adventure ID and the selection UUID in `/table?adventure=ID&selection=UUID` and each player request. Opening another selection or restarting the daemon invalidates the old one. Go back to the library to reopen it.

`create` checks the opening turn without calling a model. When the native model is unknown, creation does not require the OpenCode service. The offline preview keeps its 65,536-token context allowance; actual model limits apply only once a model is selected for play. If the preview does not fit, `create` returns `413` without publishing a save or clearing the draft.

Successful library calls normally return HTTP `200`. A conditional artwork request with a matching `If-None-Match` can return `304 Not Modified` with no body. Errors use `{error: string}` with safe messages. Writes have an 85-second daemon deadline and 90-second proxy and browser deadlines. A timeout does not prove a write was rejected; check the library before retrying.

## Player transport

The [shared schemas](../packages/shared/src/player.ts) define the versioned wire format. Next exposes the three routes under `/api/player` and forwards each to its corresponding `/player` route on the daemon.

| Method and daemon path | Response and cursor behavior |
| --- | --- |
| `GET /player/snapshot` | `200` JSON with player state, scoped rules if available, transcript, and cursor. The transcript and state reflect the same committed cursor. |
| `POST /player/commands` | Accepts `{key,expectedRevision,intent}`. A `202` receipt is not the outcome. Preserve the key when retrying the same intent. On a conflict, refresh before sending a new intent. |
| `GET /player/events?after=N` | `200 text/event-stream`. Replay strictly after `N`, then follow the same feed. `Last-Event-ID` takes precedence on reconnect. A cursor is a nonnegative safe integer in decimal and defaults to `0`. Each `event: player` frame has its cursor as the SSE ID and carries either a `delivery` or `state` event. |

Render the snapshot before opening `EventSource` with `after=<snapshot.cursor>`. A delivery appends to the transcript. A state event replaces the player-state fields without replacing the transcript or snapshot rules. Both events advance the cursor. Preserve `Last-Event-ID` through the proxy. Disconnecting a viewer does not pause the Table. A stream can close without a terminal application event; reconnect from the last good cursor.

A newly accepted `say`, `perform_action`, or `ask_gm` adds a player-only transcript delivery before any outcome. Each has a stable delivery `id`, the accepted `request` ID, and `text`; `say` also carries the character's display name as `speaker`, and `ask_gm` carries `private: true`. These entries do not enter the simulation inbox or journal. Rejections, journal commands, and controls add no player input entry. The artwork redraw control sends `ask_gm` with `source: "redraw"` to omit its generated prompt. Typing the same question manually still adds an entry. Replaying a saved receipt does not add another entry, and older saves retain their existing transcript without reconstructing old inputs.

Library mode requires the current `adventure` and `selection` query parameters on snapshot, commands, and events. The events route also accepts `after`. In direct, single-config mode, only `after` on events is needed. A command body cannot select an actor, role, or adventure.

For both library and player routes, Next requires `Host` to match the configured browser authority, including any nondefault port. In Serve mode that is the public HTTPS authority, not the loopback listener. Next requires the exact browser `Origin` on POST and checks it on other requests if present. It ignores forwarded authority and scheme headers for this decision. Next then sets the daemon's loopback `Host` and, when needed, loopback `Origin` on the private socket request. The daemon does not accept the Serve origin. There is no generic proxy or cross-origin preflight.

Daemon errors before streaming are `{version:1,error:{code,message}}`: `400 invalid_request`, `403 forbidden`, `404 not_found` for unlisted routes or methods, `409 command_conflict`, or `500 internal_error`. The [Next proxy](../packages/web/app/api/player/forward.ts) uses the same shape for its own errors, including `502 internal_error` when the daemon is unavailable and `503 internal_error` when the proxy is not configured. Neither returns raw exceptions, private text, or file paths.

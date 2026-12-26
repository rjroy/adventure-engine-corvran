# Table tests

Run from the repository root on Linux with glibc, an accessible `/proc`, and a writable OS temporary directory for test fixtures (`TMPDIR` if set, normally `/tmp` on Linux). If you set `TMPDIR`, use a short path so tests that put Unix sockets in their scratch directories can stay within Linux's 107-byte socket path limit. Install the locked workspace dependencies with `bun install --frozen-lockfile`; the OpenCode client, SDK, and plugin are pinned to 2.5.1. Tests that load the SDK in isolation need a host without `/etc/opencode`. See [startup tests](startup.md) for the `./setup` and `./play` checks and [Table internals](../table.md) for the library and wire contracts.

The daemon and service-discovery fixtures use `/tmp/opencode` when available and fall back to `/tmp`, independently of `TMPDIR`. Make sure the selected directory is writable.

## Scripted Table and system packages

```sh
bun test packages/backend/tests/table
```

The [driver](../../packages/backend/tests/table/driver.ts) calls the production Table runtime with scripted agents instead of a model. [System tests](../../packages/backend/tests/table/systems.test.ts) check discovery of Apocrypha, d20 System, and Daggerheart, their dice and scoped references, and rejection of invalid packages from isolated directories. The [test contract](../../packages/backend/tests/table/contract.ts) describes fixture vocabulary, not HTTP endpoints. The scripts exercise actual tool dispatch and assert on real requests, deliveries, private memory, floor changes, and check receipts. `inspect()` is a trusted audit surface; agent activations and system views are scoped to the participant's permissions.

## Adventure library

```sh
bunx tsc --build packages/shared
bun test packages/backend/tests/library
```

The [handoff test](../../packages/backend/tests/library/handoff.test.ts) uses a disposable profile, the real daemon socket, and a loopback model fixture. It drafts an adventure, resumes the draft after a restart, saves reviewed edits, and plays a turn in the selected save.

The [artwork tests](../../packages/backend/tests/library/art.test.ts) use a test-owned `codex` executable. They check opt-in, rejection of API-key and missing logins, no automatic retries or provider fallback, and rejection of unsafe staging and invalid output. They inspect the outer brief sent to Codex on standard input for opt-in, style changes, scene shifts, and requested redraws. This covers the blank-style fallback and checks that embedded nonvisual instructions stay in untrusted reference data. The tests also check that incidental actions are omitted from filtered scene descriptions.

The fixture does not log in to Codex or generate live images. It cannot inspect the prompt Codex passes to `image_gen` or confirm that the output follows the requested style. In Codex `rust-v0.174.0`, `codex exec --json` emits no image-generation items and exposes neither the original tool prompt nor the revised image prompt. Capturing the outer brief does not reveal either prompt. Table does not log raw briefs or private game content for artwork diagnostics.

For a live visual check, use the same non-private scene with two contrasting saved styles, such as scratchy pencil with two-tone oil pastel accents and photorealism. Redraw the scene in each style and compare the results. The subject and wide framing should stay consistent while the requested medium dominates each image.

## Durable storage

```sh
bun test packages/backend/tests/storage
```

The [storage contract](../../packages/backend/tests/storage/contract.ts) describes a writer that reports ready, busy, or reconciliation required. Commits carry an idempotency key, expected and replacement Markdown, an outcome, work changes, and deliveries. `pending` is a trusted daemon read; `replay` exposes only the bound recipient's outbox after its cursor. `once(workId, operationId, produce)` saves a nondeterministic result before returning it.

The [worker](../../packages/backend/tests/storage/storage-worker.ts) uses the production writer. The parent kills it with `SIGKILL` at commit checkpoints and reopens the same files in a new process. IPC is only the test transport; this does not exercise the daemon socket or agent integration. The [install-race tests](../../packages/backend/tests/storage/install-race.test.ts) use `beforeMarkdownInstall` to inject a deterministic owner edit for both present and absent targets. The installer must detect the conflict and preserve the owner's bytes.

## Player API and launcher

```sh
bunx tsc --build packages/shared
bun test packages/backend/tests/player-api
bun test packages/backend/tests/launcher
```

The [player API transport tests](../../packages/backend/tests/player-api/player-api.test.ts) call Hono directly with a fake game bound to one human. They check route restrictions, framing and replay, viewer cancellation, and sanitized errors. The [rules tests](../../packages/backend/tests/player-api/rules.test.ts) use real Table games to verify the player rules projection. Neither exercises the Next socket proxy.

The [daemon launcher tests](../../packages/backend/tests/launcher/table-daemon.test.ts) make real HTTP requests over the daemon's private Unix socket. With `TABLE_OFFLINE=1` they test host and origin restrictions, socket permissions, second-launch rejection, and stale socket reclaim after `SIGKILL`. That mode uses a fresh temporary save per launch. A separate `CORVRAN_TEST_FIXTURE=1` case keeps a disposable save across a relaunch and checks that the private journal survives without a provider. Use the fixture flag only in tests under an isolated, disposable profile. The [missing service test](../../packages/backend/tests/launcher/opencode-service.test.ts) checks that a direct, single-config launch fails with OpenCode guidance, not a request for provider credentials, when no managed service is available.

Three additional service-discovery tests require Bubblewrap at `/usr/bin/bwrap`. They check an unresponsive service, a non-loopback registration, and a redirect from the health endpoint. They skip when the binary is absent.

### Synthetic OpenCode login

This is part of the launcher suite. To run it alone:

```sh
bun test packages/backend/tests/launcher/opencode-login.test.ts
```

The [login test](../../packages/backend/tests/launcher/opencode-login.test.ts) seeds synthetic OAuth credentials in a disposable OpenCode SDK database and publishes a test-owned loopback service for discovery. With scripted responses, it covers OpenCode default model lookup when `TABLE_MODEL` is unset and explicit model selection for gameplay and Session Zero. It also exercises gameplay with a separate input limit, limited output, and a tight shared context window, and checks that the daemon uses the saved credential without leaking credential canaries. No real login, token exchange, or model call is made.

The test needs working Bubblewrap at `/usr/bin/bwrap` with network and PID namespace support. It skips on non-Linux hosts, when that binary is absent, or when `/etc/opencode` exists. Let the test start its own sandbox and service; no manual flags or credentials are needed.

## Browser and production smokes

The browser smokes use Node.js 20.9 or later, Chromium, and a test-owned Playwright installation. To install the pinned test tools outside the repository:

```sh
npm install --prefix /tmp/opencode/table-browser-tools --no-audit --no-fund @playwright/test@1.56.1
```

`TABLE_BROWSER_TOOLS` overrides the Playwright directory and `TABLE_CHROMIUM` selects the Chromium executable (default `/usr/bin/chromium`). Do not run another Next build or dev server against the same web checkout during a smoke.

### Library browser against a scripted socket

```sh
bunx tsc --build packages/shared
node packages/web/tests/library/smoke.mjs
```

The [library smoke](../../packages/web/tests/library/smoke.mjs) runs Chromium against Next and a scripted library socket. It checks Continue and reload, mobile Session Zero and draft review in a fresh browser context, gameplay while artwork is pending, and fetching the ready image. It checks browser and proxy behavior, not daemon persistence or image generation.

### Browser against a scripted socket

Unset `TABLE_PUBLIC_ORIGIN` and make sure web dotenv files do not define it. Otherwise Next can reject the smoke's loopback requests with `403` or `503`.

```sh
node packages/web/tests/table/smoke.mjs
```

The [browser smoke](../../packages/web/tests/table/smoke.mjs) starts a loopback Next dev server and a scripted Unix-socket fixture. It sets `TABLE_SOCKET_PATH` and `TABLE_BROWSER_ORIGIN` for Next. It checks refresh during a pending Ask, replay after disconnect, Say and Act, journal privacy, pause and resume, and the **Use GM response** narration fallback. It tests a later pause after Resume both over a live feed and when the browser has to refresh its snapshot, and checks that reconnect does not resubmit the earlier command. It also opens the player rules by keyboard and checks the browser JSON, SSE, and DOM for GM-only reference canaries.

The fixture goes directly to `/table` in single-config mode and provides already-scoped rules and player state. This verifies browser and proxy behavior, not daemon persistence or actual participant projection.

### Browser against the real daemon

Use a checkout without dotenv files and a host without `/etc/opencode`.

```sh
NEXT_TELEMETRY_DISABLED=1 bun run build
node packages/web/tests/table-integration/smoke.mjs
```

The [production smoke](../../packages/web/tests/table-integration/smoke.mjs) runs production Next and the real Linux Table daemon in single-config mode. The harness sets `CORVRAN_TEST_PROVIDER=1` with its own loopback Chat Completions fixture and disposable adventure data. It does not use the normal OpenCode profile or a live subscription. `TABLE_BUN` can select a Bun executable other than `bun`.

The browser saves a private note, plays a council library exchange, and negotiates an Apocrypha check. The harness kills the daemon after the revised offer commits. Chromium keeps the same document, receives a sanitized reconnect failure, then resumes at the committed cursor when the daemon restarts against the same adventure. It accepts the restored check and asks a fresh question. The harness checks output privacy and verifies that the Hope/Fear operation is recorded once.

## OpenCode roles and restart

```sh
bun test packages/backend/tests/agents/opencode-role-isolation.test.ts
bun test packages/backend/tests/game/caldris-restart.test.ts
```

The [role isolation tests](../../packages/backend/tests/agents/opencode-role-isolation.test.ts) check shared service sessions, role inputs and tools, cancellation, and isolation from a sibling coding Location. The [Caldris restart test](../../packages/backend/tests/game/caldris-restart.test.ts) checks that the SDK cast resumes a private suspicion without revealing it to the GM or player. These tests, the synthetic login test, and the browser smokes do not establish live subscription model behavior.

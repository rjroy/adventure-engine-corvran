# Production Table smoke

This optional Stage 6 check starts production Next and the real Linux Table
daemon. The daemon runs its embedded OpenCode SDK against a test-owned,
loopback Chat Completions server. No live model, provider account, API key,
external OpenCode service, or legacy daemon is needed.

## Run from the repository root

Use Linux with glibc, `/proc`, Bun, Node.js 20.9 or later, and Chromium. The SDK
worker requires a host without `/etc/opencode`. Use a checkout without
production `.env` files in `packages/web`. Reuse the `@playwright/test`
installation for `tests/table/smoke.mjs` at `/tmp/opencode/table-browser-tools`.
If it is not present, install it outside the workspace:

```sh
npm install --prefix /tmp/opencode/table-browser-tools @playwright/test
```

With the locked workspace dependencies installed:

```sh
NEXT_TELEMETRY_DISABLED=1 bun run build
node packages/web/tests/table-integration/smoke.mjs
```

`TABLE_BROWSER_TOOLS`, `TABLE_CHROMIUM` (default `/usr/bin/chromium`), and
`TABLE_BUN` (default `bun`) can select alternate installations. Do not run
another Next build or dev server against the same `.next` directory during
the smoke. The harness sets its own socket, origin, dummy key, clean process
environment, ports, and data paths. It copies the council library config,
adds test canaries, and removes its temporary directory and processes on exit.

The browser saves a private note, plays a council library exchange, and
negotiates a revised Apocrypha check. The harness kills the daemon after the
offer is committed, verifies a sanitized reconnect failure, then restarts
against the same adventure and socket. Chromium keeps the same document,
reconnects at its last cursor, accepts the restored check, and asks a new
question. The smoke checks the DOM, JSON, SSE, GM provider input, and the
single durable Hope/Fear operation. The live-model playtest and the separate
Caldris role-memory restart test remain distinct cutover gates.

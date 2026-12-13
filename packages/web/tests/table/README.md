# Table browser smoke

From the repository root, with workspace dependencies installed (`bun install --frozen-lockfile` if needed), use Node 20.9+ and Chromium. On this host Chromium is `/usr/bin/chromium`. Install the pinned browser driver outside the repository:

```sh
npm install --prefix /tmp/opencode/table-browser-tools --no-audit --no-fund @playwright/test@1.56.1
TABLE_CHROMIUM=/usr/bin/chromium node packages/web/tests/table/smoke.mjs
```

The script starts its own loopback Next dev server and Unix-socket player fixture. Do not run another Next dev server from `packages/web` at the same time. It uses no live daemon, API keys, models, or adventures. If the Next proxy uses different environment variable names, set `TABLE_SMOKE_SOCKET_ENV` and `TABLE_SMOKE_ORIGIN_ENV` to those names. Their defaults are `TABLE_SOCKET_PATH` and `TABLE_BROWSER_ORIGIN`. `TABLE_BROWSER_TOOLS` overrides the external install directory.

The browser drives the real `/table` route in this order:

1. **Ask and WEB-02:** Refresh while an Ask is pending. Stop the fixture after an answer appears and wait for Chromium's automatic reconnect to fail. Start a new fixture process with the saved checkpoint and replay log, then Resume in the same browser document.
2. **Say, Act, journal, and legacy isolation:** Check the transcript, journal privacy, and that the legacy proxy cannot reach the Table socket.
3. **WEB-01, live:** Pause and Resume, verify that the human gets the floor, then inject a later automatic budget pause. A second Resume must work.
4. **WEB-01, snapshot fallback:** Drop SSE as the fixture applies Resume and immediately pauses again. The browser must get only the later pause through its fallback snapshot. After the feed reconnects, a second Resume must submit exactly once with a fresh key; reconnect must not resubmit the first.
5. **Character rules:** Load the optional `rules` snapshot field, open the named Rules control using the keyboard, and verify the player introduction and reference render. Check the browser JSON, SSE data, and DOM for GM-only reference canaries.

The fixture supplies already-scoped rules and player state. This checks browser and proxy behavior, not actual daemon persistence or participant projection.

A setup failure (Next cannot start or Chromium cannot launch) is not a regression result. On the unfixed WEB-01 implementation, the expected failure is the second Resume staying disabled after the budget pause appears.

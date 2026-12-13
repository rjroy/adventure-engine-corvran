# Table launcher smoke

From the repository root on Linux:

```sh
bunx tsc --build packages/shared
bun test packages/backend/tests/launcher
```

The smoke launches `packages/backend/src/table-daemon.ts` with Bun and makes real HTTP requests over its Unix socket. It checks the human snapshot, host and origin restrictions, socket permissions, isolation from the legacy daemon, and rejection of a second process targeting the live socket. It also confirms that a fresh process can reclaim the socket after `SIGKILL` leaves it behind. Both daemons use temporary homes and a clean environment with dotenv loading disabled. The smoke never uses a live service, adventure, or provider.

| Child environment | Value |
| --- | --- |
| `TABLE_SOCKET_PATH` | Absolute path to a new Unix socket in the test's private temporary directory. Same setting as the Next player proxy. |
| `TABLE_BROWSER_ORIGIN` | Exact browser origin, `http://127.0.0.1:3000` in this test. |
| `TABLE_PLAYER_AUTHORITY` | Expected upstream HTTP `Host`, `localhost:4312` in this test. |
| `TABLE_CONFIG_PATH` | Path to a trusted local JSON fixture with `system`, `world`, and `participants`. It starts at a human turn in `freeform`. |
| `TABLE_OFFLINE` | `1`, which gives each launch fresh temporary adventure storage and disables live provider calls. The restart checks socket recovery, not adventure persistence. |
| `CORVRAN_HOME`, `DAEMON_SOCKET` | Isolated legacy home and socket, separate from the Table socket. |

The wire check uses `GET /player/snapshot` and the same versioned snapshot and human character used by the browser fixture in `packages/web/tests/table/player-fixture.mjs`. It does not launch that mock server in place of the daemon.

# Dedicated Table playtest

The Table is opt-in until a live playtest passes. The default daemon remains
the legacy daemon. Do not migrate, copy, or point the Table at legacy saves.
Use a fresh adventure directory and a separate socket. This launch procedure
does not start the legacy daemon.

## Requirements

- Linux with glibc and `/proc` mounted, Bun for the daemon, and Node.js 20.9 or
  later for Next.js. Run both processes as the same OS user.
- Use the locked dependencies. The embedded role worker uses `@opencode/sdk`
  and `@opencode/plugin` 2.5.1. No external OpenCode server is needed. The
  worker starts in an isolated directory and refuses to run a role if
  `/etc/opencode` exists, even if it is empty. Use a compatible host rather
  than changing machine-wide configuration for the playtest.
- Use an OpenAI-compatible provider that supports streamed Chat Completions
  with tool calls. Set its base URL (for example, the URL ending in `/v1`, not
  `/chat/completions`), API key, and exact model ID. Use HTTPS unless the
  provider is on loopback. Apocrypha needs at least 32,768 context tokens for
  its GM references. The output limit defaults to 512 and can be overridden
  with `CORVRAN_PROVIDER_OUTPUT_TOKENS`.

## Start the council library

Run these commands in Bash from the repository root. First, install workspace
dependencies and create a private copy of the [library example](../../examples/library.json).
Save the printed directory path for both launch commands.

```bash
bun install --frozen-lockfile
bunx tsc --build packages/shared
(
  umask 077
  table_dir=$(mktemp -d /tmp/corvran-table.XXXXXXXX) || exit 1
  cp packages/backend/examples/library.json "$table_dir/library.json" &&
    mkdir "$table_dir/library-data" &&
  printf 'Table directory: %s\n' "$table_dir"
)
```

**Optional: enable the Narrator.** Before the first launch, append
`{"id":"narrator","name":"Narrator","role":"narrator","controller":"agent"}`
to the `participants` array in your fresh private copy of `library.json`.
Without it, the GM responds directly. Factual answers and check offers still
come directly from the GM. If narration fails, **Resume** retries narration
without re-adjudicating the turn. While narration is paused, **Use GM response**
publishes the GM's original observations without replaying the turn.

**Terminal 1: start the Table daemon.** Paste the printed directory path.
Enter the API key at the hidden prompt, not in a command, a JSON file, or a
Next `.env` file. The provider settings below apply only within this subshell.

```bash
(
  set +x
  read -r -p 'Table directory: ' table_dir || exit 1
  read -r -p 'Provider base URL: ' CORVRAN_PROVIDER_BASE_URL || exit 1
  read -r -p 'Provider model ID: ' CORVRAN_PROVIDER_MODEL || exit 1
  read -rs -p 'Provider API key: ' CORVRAN_PROVIDER_API_KEY || exit 1
  printf '\n'
  export CORVRAN_PROVIDER_BASE_URL CORVRAN_PROVIDER_MODEL CORVRAN_PROVIDER_API_KEY
  export CORVRAN_PROVIDER_CONTEXT_TOKENS=32768
  export TABLE_CONFIG_PATH="$table_dir/library.json"
  export TABLE_SOCKET_PATH="$table_dir/table.sock"
  export TABLE_BROWSER_ORIGIN=http://127.0.0.1:3000
  unset TABLE_OFFLINE TABLE_PLAYER_AUTHORITY
  bun --no-install --no-env-file packages/backend/src/table-daemon.ts
)
```

**Terminal 2: start Next.js.** Wait for the daemon's `Ready` message and paste
the same directory path. Start Next with a clean environment and pass only
the socket and browser origin as Table settings. Keep secrets out of any
Next `.env` files.

```bash
(
  read -r -p 'Table directory: ' table_dir || exit 1
  cd packages/web && env -i HOME="$HOME" PATH="$PATH" \
    TABLE_SOCKET_PATH="$table_dir/table.sock" \
    TABLE_BROWSER_ORIGIN=http://127.0.0.1:3000 \
    bun run dev --hostname 127.0.0.1 --port 3000
)
```

Open <http://127.0.0.1:3000/table>. As Kael, use **Ask** to find out what you
see, **Say** to describe whispering to Miriam, or **Act** to approach the
drawer. The GM determines who heard the whisper. For a restart, stop the
daemon with Ctrl-C and rerun Terminal 1 with the same directory. Do not rerun
the setup if you want to keep the checkpoint. The example uses `/tmp`, which
the OS may clean; for a longer-lived test, choose a short, private path on
persistent storage.

## Privacy and troubleshooting

- **Config and storage:** Use a regular JSON file owned by the daemon user,
  not a symlink or a file writable by group or others. Keep it private if it
  contains hidden world notes or sheets. `adventureRoot` must be an existing
  private directory outside legacy data. `adventureRoot` and optional
  `packageDirectories` are relative to the config file; omit the latter to use
  the bundled system packages. Keep the adventure checkpoint private too.
- **Network:** The daemon serves the single human player's API on a Unix
  socket, not a TCP port. Next listens on loopback in the example. Do not
  publish the player routes through a reverse proxy or expose them on the LAN.
  Game turns, including work resumed after a restart, may send private role
  context to your configured provider. Review its retention policy first,
  and use only data you are willing to share with it.
- **Socket or writer busy:** Stop the owning daemon before starting another
  against the same socket or adventure. Use a private socket directory
  (`0700`) and a short absolute path. The socket is `0600`. Leave the sibling
  `.lock` file in place; an old lock file alone does not mean the socket is
  busy. After a crash, the next launch can reclaim a verified stale socket.
  If the daemon refuses an unrelated file or cannot verify ownership, use a
  new socket path rather than deleting the file. If storage reports a recovery
  conflict, inspect the adventure data before retrying; do not delete the
  journal to force startup.
- **403 or disconnected page:** Use the exact configured origin, including
  hostname and port. `localhost` and `127.0.0.1` are not interchangeable.
  If you change the port, update both terminals' origins and the Next port.
  The daemon expects the host from `TABLE_BROWSER_ORIGIN`; leave
  `TABLE_PLAYER_AUTHORITY` unset for Next. To distinguish a daemon issue
  from a proxy issue, check both snapshots after startup:

  ```bash
  read -r -p 'Table directory: ' table_dir
  curl -fsS --unix-socket "$table_dir/table.sock" \
    -H 'Host: 127.0.0.1:3000' http://127.0.0.1:3000/player/snapshot
  curl -fsS http://127.0.0.1:3000/api/player/snapshot
  ```

- **Snapshot works but the turn pauses:** The ready message and snapshot
  do not establish provider compatibility. Check the endpoint, key, model,
  token limits and response support for streamed tool calls. Check whether
  `/etc/opencode` blocks the role worker. Fix the cause before using **Resume**.
  Browser errors omit raw provider and filesystem details; don't share API
  keys, private config, checkpoint data, or snapshot bodies in a bug report.

## What offline checks cover

From the repository root on Linux, with dependencies installed:

```sh
bunx tsc --build packages/shared
bun test packages/backend/tests/launcher
```

The [launcher smoke](../../tests/launcher/README.md) runs the real daemon with
`TABLE_OFFLINE=1` and a freeform fixture with no `adventureRoot`. Each launch
gets a fresh temporary store, and outbound provider calls are disabled. It
checks the human snapshot, host and origin restrictions, socket permissions,
legacy isolation, and exclusive ownership and reclaim after a crash. The
reclaim check is not a persistence check. Missing live provider settings never
select offline mode.

The [browser smoke](../../../web/tests/table/README.md) exercises the real
Next routes against a scripted socket fixture. Its refresh and restart checks
do not establish actual daemon persistence or role privacy at the provider.
Neither smoke substitutes for playing and restarting the library with an
explicitly configured live model.

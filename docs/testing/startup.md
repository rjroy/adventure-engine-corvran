# Table startup smoke

Run from the repository root on Linux with glibc, an accessible `/proc`, and
no `/etc/opencode`. Use Node.js 20.9 or later and Bun on `PATH`. Install the
locked workspace dependencies beforehand so the smoke does not need to fetch
them. Use a checkout without dotenv files. Setup checks the pinned OpenCode
SDK and plugin version (2.5.1); an OpenCode login is not needed.

```sh
node tests/startup/smoke.mjs
```

Use an executable Bun on `PATH` that works with a disposable `HOME`. If your
version manager uses a shim that needs your real profile, put the directory
containing the actual Bun executable on `PATH` first.

The [smoke script](../../tests/startup/smoke.mjs) invokes `./setup` and `./play`.
It uses the announced loopback address to check the Table page and player
API without a browser. It saves a private note, stops Play, reruns Setup,
and checks that the note survives without appearing in the transcript.
Setup may update dependency and build artifacts; game data is disposable.

The harness supplies disposable `HOME`, XDG directories, and `TMPDIR`. It sets
`CORVRAN_TEST_FIXTURE=1` to save under `$XDG_DATA_HOME/corvran-table/library-fixture/`
without a live model and `TABLE_NO_BROWSER=1` to skip opening a browser. Use
the fixture flag only in tests under an isolated, disposable profile, never
in your normal OpenCode or Table profile. Proxy-aware external connections
are blocked and counted as smoke failures.

## Play environment test

```sh
node --test tests/startup/play-env.test.mjs
```

This [test](../../tests/startup/play-env.test.mjs) runs `./play` in a
disposable checkout with stand-ins for Bun and Next. It verifies that Play
passes through the daemon's local profile settings without forwarding ambient
secrets or the test-provider flag. It does not need a production build.

See also the [synthetic OpenCode login test](table.md#synthetic-opencode-login)
for the real daemon's service discovery and default model path.

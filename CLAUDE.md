# Adventure Engine of Corvran

Monorepo with three packages: `packages/shared`, `packages/backend`, `packages/web`.

## Architecture

- Daemon-first: the backend is the application, web is just a client
- The [Table daemon](packages/backend/src/table-daemon.ts) owns the adventure library and the active game. See [Table internals](docs/table.md) for the runtime, subscription requirements, and transport.
- Next.js proxies only the [library](packages/web/app/api/library/route.ts) and [player](packages/web/app/api/player/forward.ts) routes over the Table socket. The [player API factory](packages/backend/src/player-api/index.ts) supports a library selection or a direct game.
- [OpenCode service discovery and model selection](packages/backend/src/launcher/opencode-service.ts) are separate from [role execution](packages/backend/src/agents/role-service.ts).
- Shared Zod schemas in `@corvran/shared` define the [library](packages/shared/src/library.ts) and [player](packages/shared/src/player.ts) APIs. [Table tool schemas](packages/backend/src/table/protocol.ts) are separate.

## Testing

- Use `bun test` for Bun suites. See [Table tests](docs/testing/table.md) for the Node startup and browser harnesses.
- **Do not use `mock.module()`** - it causes infinite loops in bun and creates brittle tests
- Use dependency injection: pass dependencies as parameters, not imports
- Tests live alongside source in `tests/` directories within each package

## Runtime Data

See [Table save location](docs/table.md#save-location) for the persistent profile. The launch scripts manage the private Unix socket.

Rules packages are application code discovered under `plugins/`, not user data.

## Development

- Follow the [launch guide](docs/USAGE.md) and invoke `./play` directly.
- Root `bun run dev` and `bun run start` are compatibility aliases for `./play`. Both launch the production Adventure Library, not a Next.js dev server.
- `bun run build` typechecks, then builds web for production.

## Building

- `bun run typecheck` from root generates Next.js route types and builds the TypeScript project references.
- `bun install` from root wires up workspace dependencies

## Packages

| Package | Path | Purpose |
|---------|------|---------|
| `@corvran/shared` | `packages/shared/` | Zod schemas and inferred types for API contracts |
| `@corvran/backend` | `packages/backend/` | Hono daemon on Unix socket |
| `@corvran/web` | `packages/web/` | Next.js App Router client |


<!-- BEGIN BEADS INTEGRATION v:1 profile:minimal hash:6cd5cc61 -->
## Beads Issue Tracker

This project uses **bd (beads)** for issue tracking. Run `bd prime` to see full workflow context and commands.

### Quick Reference

```bash
bd ready              # Find available work
bd show <id>          # View issue details
bd update <id> --claim  # Claim work
bd close <id>         # Complete work
```

### Rules

- Use `bd` for ALL task tracking — do NOT use TodoWrite, TaskCreate, or markdown TODO lists
- Run `bd prime` for detailed command reference and session close protocol
- Use `bd remember` for persistent knowledge — do NOT use MEMORY.md files

**Architecture in one line:** issues live in a local Dolt DB; sync uses `refs/dolt/data` on your git remote; `.beads/issues.jsonl` is a passive export. See https://github.com/gastownhall/beads/blob/main/docs/SYNC_CONCEPTS.md for details and anti-patterns.

## Agent Context Profiles

The managed Beads block is task-tracking guidance, not permission to override repository, user, or orchestrator instructions.

- **Conservative (default)**: Use `bd` for task tracking. Do not run git commits, git pushes, or Dolt remote sync unless explicitly asked. At handoff, report changed files, validation, and suggested next commands.
- **Minimal**: Keep tool instruction files as pointers to `bd prime`; use the same conservative git policy unless active instructions say otherwise.
- **Team-maintainer**: Only when the repository explicitly opts in, agents may close beads, run quality gates, commit, and push as part of session close. A current "do not commit" or "do not push" instruction still wins.

## Session Completion

This protocol applies when ending a Beads implementation workflow. It is subordinate to explicit user, repository, and orchestrator instructions.

1. **File issues for remaining work** - Create beads for anything that needs follow-up
2. **Run quality gates** (if code changed) - Tests, linters, builds
3. **Update issue status** - Close finished work, update in-progress items
4. **Handle git/sync by active profile**:
   ```bash
   # Conservative/minimal/default: report status and proposed commands; wait for approval.
   git status

   # Team-maintainer opt-in only, unless current instructions forbid it:
   git pull --rebase
   git push
   git status
   ```
5. **Hand off** - Summarize changes, validation, issue status, and any blocked sync/commit/push step

**Critical rules:**
- Explicit user or orchestrator instructions override this Beads block.
- Do not commit or push without clear authority from the active profile or the current user request.
- If a required sync or push is blocked, stop and report the exact command and error.
<!-- END BEADS INTEGRATION -->

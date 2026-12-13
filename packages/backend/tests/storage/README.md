# Stage 2 storage contract

From the repository root:

```sh
bun test packages/backend/tests/storage
```

`contract.ts` describes the test-facing writer: `OpenStore(root)` reports ready, busy, or reconciliation required. `commit` takes an idempotency key, expected and replacement Markdown, an outcome, work changes, and addressed deliveries. `pending` is a trusted daemon read; `replay` exposes only one bound recipient's outbox after its cursor. `once(workId, operationId, produce)` makes a nondeterministic result durable before returning it. Payloads are JSON, not Table state, SDK sessions, or HTTP schemas.

`storage-worker.ts` binds the contract directly to the production writer and observes its commit checkpoints. The parent sends `SIGKILL`, waits for exit, and opens another process against the same files. IPC is only the test transport; this suite does not exercise the daemon's production socket or agent integration.

`install-race.test.ts` expects the planned synchronous `OpenOptions.beforeMarkdownInstall` hook. Invoke it after any final pre-install check, immediately before attempting the filesystem installation, for both existing and absent targets. The hook performs the owner write at a deterministic point; the real installer must detect the conflict and preserve the owner's bytes. Until the hook is wired, these tests fail because no edit was injected.

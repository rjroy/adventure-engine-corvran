# Scripted library contract

Run from the repository root:

```sh
bun test packages/backend/tests/table/library.test.ts packages/backend/tests/table/systems.test.ts
```

`driver.ts` binds the fixture to the production Table library with scripted agents and no model. Normal play loads the repository's Apocrypha package. Invalid package cases use isolated temporary directories and the same system resolver.

`contract.ts` defines test vocabulary, not HTTP routes or a product API. The driver normalizes real requests, deliveries, private memory, floor, and check receipts. Test scripts issue tools, not precomputed results. `inspect()` is a trusted audit surface; `Activation` and `SystemView` are scoped and must use the same checks as actual participants.

For persistence, reuse the scripts and record checkpoints after Miriam's question, after the private reply, and after the Apocrypha roll. Reopen before continuing and compare stable request/check IDs, distinct deliveries, and draw count. For the SDK, replace the scripted callback with a controlled provider issuing the same operations; keep assertions against actual role inputs, actual tool dispatch, and committed outcomes.

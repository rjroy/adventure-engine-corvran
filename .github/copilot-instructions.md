# Adventure Engine of Corvran contributor guide

Follow the repository [agent instructions](../AGENTS.md). The Table daemon owns the library and active game. Next.js proxies the library and player API routes over a private Unix socket, and shared schemas in `packages/shared` define the API contracts.

- [Play the Table](../docs/USAGE.md) for setup and launch.
- [Table internals](../docs/table.md) for the save profile, OpenCode roles, artwork, and API contracts.
- [Table tests](../docs/testing/table.md) and [startup tests](../docs/testing/startup.md) for verification commands and fixture boundaries.

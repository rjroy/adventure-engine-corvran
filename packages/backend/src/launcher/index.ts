import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openGame } from "../game";
import { createPlayerApp } from "../player-api";
import { openStore, type StorageEvent, type Store } from "../storage";
import { LaunchError, readConfig } from "./config";
import { claimSocket, listenOnSocket } from "./socket";

function reportStorage(event: StorageEvent): void {
  if (event.kind === "recovery") console.log(`[table-daemon] Storage recovery: ${event.status}`);
  if (event.kind === "commit" && (event.status === "conflict" || event.status === "failed")) {
    console.error(`[table-daemon] Storage commit: ${event.status}`);
  }
}

export async function runTableDaemon(): Promise<void> {
  const stop = Promise.withResolvers<void>();
  let stopping = false;
  function requestStop(signal: NodeJS.Signals) {
    if (stopping) return;
    stopping = true;
    console.log(`[table-daemon] Shutting down (${signal})`);
    stop.resolve();
  }
  const onInterrupt = () => requestStop("SIGINT");
  const onTerminate = () => requestStop("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  let lease: Awaited<ReturnType<typeof claimSocket>> | undefined;
  let temporaryRoot: string | undefined;
  let store: Store | undefined;
  let game: Awaited<ReturnType<typeof openGame>> | undefined;
  let listener: ReturnType<typeof listenOnSocket> | undefined;
  let stage = "read configuration";

  try {
    const config = await readConfig(process.env);
    if (stopping) return;
    stage = "claim the Unix socket";
    lease = await claimSocket(config.socketPath, config.legacySocket);
    if (stopping) return;

    stage = "open adventure storage";
    if (config.offline) temporaryRoot = await mkdtemp(join(tmpdir(), "corvran-table-offline-"));
    const root = config.root ?? temporaryRoot;
    if (root === undefined) throw new LaunchError("No Table adventure root");
    const result = await openStore(root, { onEvent: reportStorage });
    if (result.status === "busy") throw new LaunchError("Another daemon owns the Table adventure");
    store = result.store;
    if (result.status === "conflict") throw new LaunchError("Table adventure storage requires owner reconciliation");
    if (stopping) return;

    stage = "open the game";
    game = await openGame({ ...config.game, store });
    if (stopping) return;
    const app = createPlayerApp({ game: game.player, browserOrigin: config.browserOrigin, authority: config.authority });
    stage = "bind the player listener";
    listener = listenOnSocket(lease.path, app.fetch);
    listener.protect();
    stage = "start the game";
    game.start();
    console.log(`[table-daemon] Ready on a private Unix socket (${config.offline ? "offline fixture" : "live game"})`);
    await stop.promise;
  } catch (error) {
    if (error instanceof LaunchError) throw error;
    // Filesystem, parser and SDK errors may include private paths, data or provider settings.
    throw new LaunchError(`Could not ${stage}`);
  } finally {
    try {
      await close();
    } finally {
      process.off("SIGINT", onInterrupt);
      process.off("SIGTERM", onTerminate);
    }
  }

  async function close() {
    // Release every resource acquired during startup, even when a prior close fails.
    let failed = false;
    async function release(label: string, action: () => void | Promise<void> | undefined) {
      try {
        await action();
      } catch {
        failed = true;
        console.error(`[table-daemon] Could not close ${label}`);
      }
    }
    await release("the player listener", () => listener?.close());
    await release("the game", () => game?.close());
    await release("adventure storage", () => store?.close());
    if (temporaryRoot !== undefined) {
      const root = temporaryRoot;
      await release("temporary adventure storage", () => rm(root, { recursive: true, force: true }));
    }
    await release("the socket lease", () => lease?.close());
    if (failed) process.exitCode = 1;
  }
}

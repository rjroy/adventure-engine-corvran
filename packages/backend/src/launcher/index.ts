import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openCatalog } from "../library/catalog";
import { createPlayerApp } from "../player-api";
import { openAdventure } from "./adventure";
import { LaunchError, readConfig } from "./config";
import { claimSocket, listenOnSocket } from "./socket";

export async function runTableDaemon(): Promise<void> {
  const stop = Promise.withResolvers<void>();
  const startup = new AbortController();
  const stopping = () => startup.signal.aborted;
  function requestStop(signal: NodeJS.Signals) {
    if (stopping()) return;
    startup.abort();
    console.log(`[table-daemon] Shutting down (${signal})`);
    stop.resolve();
  }
  const onInterrupt = () => requestStop("SIGINT");
  const onTerminate = () => requestStop("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  let lease: Awaited<ReturnType<typeof claimSocket>> | undefined;
  let temporaryRoot: string | undefined;
  let game: Awaited<ReturnType<typeof openAdventure>> | undefined;
  let catalog: Awaited<ReturnType<typeof openCatalog>> | undefined;
  let listener: ReturnType<typeof listenOnSocket> | undefined;
  let stage = "read configuration";

  try {
    const config = await readConfig(process.env);
    if (stopping()) return;
    stage = "claim the Unix socket";
    lease = await claimSocket(config.socketPath, config.legacySocket);
    if (stopping()) return;

    if (config.mode === "ephemeral") temporaryRoot = await mkdtemp(join(tmpdir(), "corvran-table-offline-"));
    const root = config.root ?? temporaryRoot;
    if (root === undefined) throw new LaunchError("No Table adventure root");
    let handle: Parameters<typeof listenOnSocket>[1];
    if (config.library) {
      stage = "open the library";
      catalog = await openCatalog(config, startup.signal);
      handle = catalog.fetch;
    } else {
      stage = "open the game";
      game = await openAdventure(config, { root, game: config.game }, startup.signal);
      const player = createPlayerApp({
        game: game.session.game, browserOrigin: config.browserOrigin, authority: config.authority,
      });
      handle = (request) => player.fetch(request);
    }
    if (stopping()) return;
    stage = "bind the player listener";
    listener = listenOnSocket(lease.path, handle);
    listener.protect();
    stage = "start the game";
    game?.start();
    const mode = catalog ? "library" : config.mode === "native" ? "live game"
      : config.mode === "test-provider" ? "synthetic provider" : "offline fixture";
    console.log(`[table-daemon] Ready on a private Unix socket (${mode})`);
    await stop.promise;
  } catch (error) {
    if (stopping()) return;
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
    await release("the library", () => catalog?.close());
    await release("the game", () => game?.close());
    if (temporaryRoot !== undefined) {
      const root = temporaryRoot;
      await release("temporary adventure storage", () => rm(root, { recursive: true, force: true }));
    }
    await release("the socket lease", () => lease?.close());
    if (failed) process.exitCode = 1;
  }
}

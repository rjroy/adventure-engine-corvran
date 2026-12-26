import { openGame, type OpenGameOptions } from "../game";
import { PlayerSession } from "../player-api";
import { openStore, type StorageEvent } from "../storage";
import { LaunchError, type LaunchConfig } from "./config";
import { openNativeProvider, type ProviderPurpose } from "./opencode-service";

function reportStorage(event: StorageEvent): void {
  if (event.kind === "recovery") console.log(`[table-daemon] Storage recovery: ${event.status}`);
  if (event.kind === "commit" && (event.status === "conflict" || event.status === "failed")) {
    console.error(`[table-daemon] Storage commit: ${event.status}`);
  }
}

export async function providerFor(
  config: LaunchConfig, root: string, system: string, signal: AbortSignal, purpose: ProviderPurpose = "gameplay",
) {
  if (config.mode === "native") return openNativeProvider(root, system, signal, purpose, config.model);
  if (config.mode === "test-provider") {
    if (system === "apocrypha" && (config.provider.contextTokens ?? 0) < 32768) {
      throw new LaunchError("Provider context must be at least 32768 tokens for Apocrypha");
    }
    return { provider: config.provider, close: () => Promise.resolve() };
  }
}

export async function openAdventure(
  config: LaunchConfig, { root, game }: { root: string; game: LaunchConfig["game"] },
  signal: AbortSignal, sceneArtwork?: OpenGameOptions["sceneArtwork"],
) {
  signal.throwIfAborted();
  const result = await openStore(root, { onEvent: reportStorage });
  if (result.status === "busy") throw new LaunchError("Another daemon owns the Table adventure");
  const { store } = result;
  let location: Awaited<ReturnType<typeof providerFor>>;
  let runtime: Awaited<ReturnType<typeof openGame>> | undefined;
  let session: PlayerSession | undefined;

  async function close() {
    try {
      await session?.drain();
      await runtime?.close();
    } finally {
      try {
        await location?.close();
      } finally {
        store.close();
      }
    }
  }

  try {
    if (result.status === "conflict") throw new LaunchError("Table adventure storage requires owner reconciliation");
    signal.throwIfAborted();
    location = await providerFor(config, root, game.system, signal);
    signal.throwIfAborted();
    const options = { ...game, store, sceneArtwork };
    runtime = await openGame(location ? { ...options, provider: location.provider } : { ...options, offline: true });
    signal.throwIfAborted();
    const { player, start } = runtime;
    session = new PlayerSession(player);
    return { session, start, close };
  } catch (error) {
    await close();
    throw error;
  }
}

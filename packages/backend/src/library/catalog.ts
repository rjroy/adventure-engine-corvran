import { createHash } from "node:crypto";
import {
  LibraryAdventureSchema, LibraryCommandSchema, LibraryDraftSchema, LibraryIndexSchema,
  LibraryOpenSchema, libraryWriteTimeoutMs, type LibraryCommand, type LibraryDraft,
} from "@corvran/shared";
import { defaultRoleContextTokens, defaultRoleOutputTokens } from "../agents/opencode";
import { fitsOpeningTurn, openingTurnRoom } from "../game/cast";
import { openAdventure, providerFor } from "../launcher/adventure";
import { allowsArtwork, LaunchError, type LaunchConfig } from "../launcher/config";
import { allowedRequest, createPlayerApp } from "../player-api";
import { discoverSystems } from "../table/systems";
import { createArtwork } from "./art";
import { converse, InvalidSessionZeroProposal, SessionZeroLimit } from "./creation";
import { importDiagnostics, type ImportDiagnostics } from "./import-diagnostics";
import { collectLegacySources, currentRecords, discoverLegacy, LegacyTooLarge, sourceAuthority } from "./legacy";
import { migrate } from "./migration";
import { newGame, openSaves, type Scenario, type Summary } from "./saves";

type Active = {
  id: string;
  selection: string;
  illustrating: boolean;
  game: Awaited<ReturnType<typeof openAdventure>>;
};
type Chat = Extract<LibraryCommand, { kind: "chat" }>;
type Save = Extract<LibraryCommand, { kind: "import" | "create" }>;

const headers = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const overBudget = "The world and character sheet are too large for this Table. Shorten them before trying again.";

// The artwork store accepts hyphenated IDs only. This reserved form is longer
// than any legal profile ID and cannot collide with a generated save UUID.
function artworkId(id: string) {
  return id.includes("_") ? `profile-${createHash("sha256").update(id).digest("hex")}` : id;
}

class Rejected extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers });
}

async function parseCommand(request: Request) {
  if (request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase() !== "application/json") return;
  const reader = request.body?.getReader();
  if (!reader) return;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    if (size > 1024 * 1024) {
      await reader.cancel();
      return;
    }
    chunks.push(chunk.value);
  }
  return LibraryCommandSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))));
}

export async function openCatalog(config: LaunchConfig, shutdown: AbortSignal) {
  const { library, authority, browserOrigin } = config;
  if (!library) throw new LaunchError("Missing Table library profile");
  const { sources, root, testRoot } = library;
  const directories = config.game.packageDirectories;
  const systems = await discoverSystems(directories);
  const saves = await openSaves(config);
  const art = createArtwork(root);
  let active: Active | undefined;
  let writes = Promise.resolve();
  const player = createPlayerApp({
    authority, browserOrigin,
    select(id, selection) {
      if (active?.id === id && active.selection === selection) return active.game.session;
    },
  });

  function entry(id: string) {
    const found = saves.data.adventures.find((item) => item.id === id);
    if (!found) throw new Rejected(404, "Adventure not found.");
    return found;
  }

  function checkSystem(system: string) {
    if (!systems.some((item) => item.id === system)) throw new Rejected(400, "Select an installed system.");
  }

  // An optional artwork failure must not make the save itself unplayable or
  // report a failed creation after its draft has already been consumed.
  function unavailableArt(item: Summary) {
    console.error("[table-daemon] Library artwork unavailable");
    return LibraryAdventureSchema.parse({ ...item, art: { enabled: false, status: "failed", version: null } });
  }

  async function describe(item: Summary) {
    try {
      const { artStyle, ...state } = await art.settings(artworkId(item.id), item.artStyle);
      return LibraryAdventureSchema.parse({ ...item, artStyle, art: state });
    } catch {
      return unavailableArt(item);
    }
  }

  async function update(item: Summary) {
    const { data } = saves;
    await saves.commit({ ...data, adventures: data.adventures.map((old) => old.id === item.id ? item : old) });
  }

  async function retire() {
    const previous = active;
    active = undefined; // Revoke admission before the first await, including on same-save reopen.
    await previous?.game.close();
  }

  async function select(item: Summary, signal: AbortSignal) {
    const options = await saves.load(item);
    const adventure = await describe(item);
    signal.throwIfAborted();
    await retire();
    const game = await openAdventure(config, options, signal, {
      enabled: () => active?.id === item.id && active.illustrating,
      onPublishedScene: (scene) => art.updateScene(artworkId(item.id), scene),
      onRequestedRedraw: (scene) => art.redrawScene(artworkId(item.id), scene),
    });
    try {
      const lastPlayed = new Date().toISOString();
      const selected = LibraryOpenSchema.parse({
        adventure: { ...adventure, lastPlayed }, selection: crypto.randomUUID(),
      });
      await update({ ...item, lastPlayed });
      signal.throwIfAborted();
      const illustrating = adventure.art.enabled && allowsArtwork(testRoot);
      active = { id: item.id, selection: selected.selection, game, illustrating };
      game.start();
      return selected;
    } catch (error) {
      active = undefined;
      await game.close();
      throw error;
    }
  }

  function editing({ id, revision }: { id: string; revision: number }) {
    const { draft } = saves.data;
    if (!draft || draft.id !== id || draft.revision !== revision) {
      throw new Rejected(409, "The draft has changed. Refresh the library.");
    }
    return draft;
  }

  async function chat(command: Chat, signal: AbortSignal) {
    const { draft, chatKeys } = saves.data;
    const index = chatKeys.indexOf(command.key);
    if (index >= 0) {
      if (draft?.id === command.id && index === command.revision &&
        draft.messages[index * 2]?.text === command.message) return draft;
      throw new Rejected(409, "This message key has already been used.");
    }
    const before = editing(command);
    if (before.messages.length >= 200) throw new Rejected(422, "The conversation is full.");
    const location = await providerFor(config, root, before.system, signal, "session-zero");
    if (!location) throw new Rejected(503, "Session Zero needs an available subscription.");
    let next: LibraryDraft;
    try {
      next = LibraryDraftSchema.parse(await converse(before, command.message, location.provider, signal, directories));
    } finally {
      await location.close();
    }
    signal.throwIfAborted();
    await saves.commit({ ...saves.data, draft: next, chatKeys: [...chatKeys, command.key] });
    return next;
  }

  async function convert(
    item: Summary, legacyId: string, signal: AbortSignal, diagnostics?: ImportDiagnostics,
  ): Promise<Scenario> {
    diagnostics?.advance("sources");
    const legacy = await collectLegacySources(sources, legacyId, (reason) => diagnostics?.advance("sources", reason));
    if (!legacy) throw new Rejected(404, "This legacy adventure cannot be imported.");
    if (diagnostics) {
      const bytes = (documents: readonly { text: string }[]) =>
        documents.reduce((total, { text }) => total + Buffer.byteLength(text), 0);
      diagnostics.record("sources_collected", {
        sourceCount: legacy.sources.length, sourceBytes: bytes(legacy.sources),
        journalCount: legacy.journals.length, journalBytes: bytes(legacy.journals),
      });
    }
    signal.throwIfAborted();
    // Bounded searches should show current records before older claims.
    legacy.sources.sort((a, b) => sourceAuthority[b.kind] - sourceAuthority[a.kind]);
    const { sheet, world } = currentRecords(legacy.sources);
    const game = (text: string) => newGame(item, { sheet, world: text }, directories);
    // Include history in admission only, never in the mandatory opening prompt.
    const history = legacy.sources.filter(({ kind }) => kind === "history" || kind === "archive");
    const combined = [world, ...history.map(({ text }) => text)].join("\n\n");
    // The active model may be narrower than the Table even for an exact import.
    // Only offline fixtures have no provider to constrain admission.
    diagnostics?.advance("provider");
    const location = await providerFor(config, root, item.system, signal);
    try {
      diagnostics?.advance("budget");
      const openingRoomBytes = await openingTurnRoom(game(combined), location?.provider);
      const exact = openingRoomBytes >= 0;
      diagnostics?.record("route_selected", {
        route: exact ? "exact" : "migration", openingRoomBytes,
        providerAvailable: location !== undefined,
        ...(location ? {
          contextTokens: location.provider.contextTokens ?? defaultRoleContextTokens,
          inputTokens: location.provider.inputTokens ?? location.provider.contextTokens ?? defaultRoleContextTokens,
          outputTokens: location.provider.outputTokens ?? defaultRoleOutputTokens,
        } : {}),
      });
      if (exact) return { sheet, world, legacy };
      if (!location) {
        diagnostics?.advance("provider");
        throw new Rejected(503, "Migrating this adventure requires an available subscription.");
      }
      const room = await openingTurnRoom(game(""), location.provider);
      if (room < 1) {
        diagnostics?.advance("budget", "opening_sheet_too_large");
        throw new Rejected(413, "The current character sheet cannot fit this Table's opening turn.");
      }
      diagnostics?.advance("migration");
      const briefing = await migrate(item.id, legacy.sources, room, location.provider, signal, diagnostics);
      diagnostics?.advance("budget");
      if (!await fitsOpeningTurn(game(briefing), location.provider)) {
        diagnostics?.advance("budget", "migrated_briefing_too_large");
        throw new Rejected(413, "The migrated briefing and sheet cannot fit the opening turn.");
      }
      return { sheet, world: briefing, legacy };
    } catch (error) {
      diagnostics?.beforeCleanup(error);
      throw error;
    } finally {
      try {
        await location?.close();
      } catch (error) {
        diagnostics?.onCleanupFailure();
        throw error;
      }
    }
  }

  async function save(command: Save, signal: AbortSignal, diagnostics?: ImportDiagnostics) {
    const creating = command.kind === "create";
    const system = creating ? editing(command).system : command.system;
    diagnostics?.advance("admission", "system_unavailable");
    checkSystem(system);
    const item: Summary = {
      id: crypto.randomUUID(), title: command.title, system, character: command.character,
      artStyle: command.artStyle, lastPlayed: null,
    };
    const contents = creating ? { sheet: command.sheet, world: command.world }
      : await convert(item, command.legacyId, signal, diagnostics);
    const limits = config.mode === "test-provider" ? config.provider : undefined;
    if (creating && !await fitsOpeningTurn(newGame(item, contents, directories), limits)) {
      throw new Rejected(413, overBudget);
    }
    diagnostics?.advance("publication");
    try {
      await saves.publish(item.id, contents, {
        ...saves.data, adventures: [...saves.data.adventures, item],
        ...(creating ? { draft: null, chatKeys: [] } : {}),
      }, signal);
    } catch (error) {
      // A sync or close error can occur after the manifest was renamed.
      if (diagnostics && saves.data.adventures.some(({ id }) => id === item.id)) diagnostics.publish(false);
      throw error;
    }
    diagnostics?.publish();
    if (!command.artEnabled) return describe(item);
    return configure(item, true, command.artStyle).catch(() => unavailableArt(item));
  }

  async function configure(item: Summary, enabled: boolean, style: string) {
    const { artStyle, ...state } = await art.configure(artworkId(item.id), enabled, style);
    return LibraryAdventureSchema.parse({ ...item, artStyle, art: state });
  }

  async function change(command: LibraryCommand, signal: AbortSignal, diagnostics?: ImportDiagnostics) {
    signal.throwIfAborted();
    if ((("artEnabled" in command && command.artEnabled) || (command.kind === "art" && command.enabled))
      && !allowsArtwork(testRoot)) {
      diagnostics?.advance("admission", "artwork_unavailable");
      throw new Rejected(422, "Artwork generation is not available in this fixture.");
    }
    switch (command.kind) {
      case "begin": {
        if (saves.data.draft) throw new Rejected(409, "There is already an unfinished draft.");
        checkSystem(command.system);
        const draft = LibraryDraftSchema.parse({
          id: crypto.randomUUID(), revision: 0, system: command.system,
          title: "", character: "", sheet: "", world: "", artStyle: "", messages: [],
        });
        await saves.commit({ ...saves.data, draft, chatKeys: [] });
        return draft;
      }
      case "chat": return chat(command, signal);
      case "discard":
        editing(command);
        await saves.commit({ ...saves.data, draft: null, chatKeys: [] });
        return { ok: true };
      case "create":
      case "import": return save(command, signal, diagnostics);
      case "art": {
        // The artwork store owns both the visible settings and the render
        // inputs. A settings edit must not also commit the library manifest.
        const item = entry(command.id);
        const result = await configure(item, command.enabled, command.artStyle);
        if (active?.id === item.id) active.illustrating = result.art.enabled;
        return result;
      }
      case "open": return select(entry(command.id), signal);
    }
  }

  async function read(params: URLSearchParams) {
    if (params.size) {
      const id = params.get("art");
      const version = params.get("version");
      if (params.size !== 2 || !id || !version || !/^[a-z0-9][a-z0-9_-]{0,127}$/i.test(version)) {
        return failure(400, "Invalid image request.");
      }
      return art.image(artworkId(entry(id).id), version);
    }
    const { adventures, draft } = saves.data;
    const [items, legacy] = await Promise.all([Promise.all(adventures.map(describe)), discoverLegacy(sources)]);
    return Response.json(LibraryIndexSchema.parse({ adventures: items, draft, systems, legacy }), { headers });
  }

  async function handle(request: Request, allowLongResponse?: () => void) {
    const url = new URL(request.url);
    if (url.pathname !== "/library") return player.fetch(request);
    if (!allowedRequest(request, authority, browserOrigin)) return failure(403, "Request not allowed.");
    let action: string = request.method;
    let diagnostics: ImportDiagnostics | undefined;
    try {
      if (request.method === "GET") return await read(url.searchParams);
      if (request.method !== "POST") return failure(405, "Method not allowed.");
      const command = !url.search && await parseCommand(request).catch(() => undefined);
      if (!command) return failure(400, "Invalid library command.");
      action = command.kind;
      const deadlines = command.kind === "import" ? libraryWriteTimeoutMs.import : libraryWriteTimeoutMs.ordinary;
      const deadline = AbortSignal.timeout(deadlines.daemon);
      const signal = AbortSignal.any([shutdown, request.signal, deadline]);
      if (command.kind === "import") {
        diagnostics = importDiagnostics(request.headers.get("x-corvran-import-id"), signal, shutdown, request.signal, deadline);
        allowLongResponse?.();
      }
      // Validate revisions and resolve identities *inside* the same queue as publication.
      const result = writes.then(() => change(command, signal, diagnostics));
      writes = result.then(() => {}, () => {});
      const body = await result;
      const response = Response.json(body, { headers });
      if (diagnostics) diagnostics.complete();
      else console.log(`[table-daemon] Library ${action} completed`);
      return response;
    } catch (error) {
      diagnostics?.fail(error);
      if (error instanceof SessionZeroLimit) {
        console.warn(`[table-daemon] Library chat exceeded the Session Zero ${error.limit} limit`);
        return failure(413, error.message);
      }
      if (error instanceof InvalidSessionZeroProposal) {
        console.warn("[table-daemon] Library chat rejected an invalid Session Zero proposal");
        return failure(422, "The Game Master couldn't apply that update. Try a shorter message or ask for one change at a time.");
      }
      if (error instanceof LegacyTooLarge) return failure(413, overBudget);
      if (error instanceof Rejected) return failure(error.status, error.message);
      if (!diagnostics) {
        const detail = error instanceof LaunchError ? `: ${error.message}` : "";
        console.error(`[table-daemon] Library ${action} failed${detail}`);
      }
      return failure(503, "The library could not complete the request.");
    }
  }

  async function close() {
    try {
      await writes;
      await retire();
    } finally {
      try {
        await art.close();
      } finally {
        saves.close();
      }
    }
  }
  return { fetch: handle, close };
}

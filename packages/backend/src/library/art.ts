import { createHash } from "node:crypto";
import { z } from "zod";
import type { LibraryArt } from "@corvran/shared";
import { sceneArtBrief, sceneArtExcerpt } from "../table/protocol";
import { ArtFailure, renderArtwork } from "./art-codex";
import {
  at, inArtworkDirectory, maxImageBytes, readOwnedFile, removeFile, withOwnedFile, writeNew, writeState,
} from "./art-files";

const idPattern = /^[a-z0-9][a-z0-9-]{0,127}$/;
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const stateSchema = z.object({
  enabled: z.boolean(),
  status: z.enum(["off", "idle", "pending", "ready", "failed"]),
  style: z.string().max(240),
  illustration: z.object({ version: z.string().uuid(), digest }).nullable(),
  lastScene: digest.nullable(),
}).strict();
type Saved = z.infer<typeof stateSchema>;
const off: Saved = { enabled: false, status: "off", style: "", illustration: null, lastScene: null };

interface IllustrationRequest {
  reason: "opt-in" | "style change" | "scene shift" | "requested redraw";
  style: string;
  scene?: string;
}

interface Lane {
  tail: Promise<void>;
  saved?: Saved | null;
  verified?: { etag: string; fingerprint: string };
  pending: IllustrationRequest[];
  running?: { cancel: AbortController; done: Promise<void> };
}

function hash(input: string | Buffer) {
  return createHash("sha256").update(input).digest("hex");
}

function publicState(state: Saved): LibraryArt {
  return {
    enabled: state.enabled,
    status: state.status,
    version: state.enabled ? state.illustration?.version ?? null : null,
  };
}

function publicSettings(saved: Saved | null, initialStyle = "") {
  return {
    ...publicState(saved ?? off),
    // An empty saved style is an explicit choice, not a missing setting.
    artStyle: saved?.style ?? initialStyle,
  };
}

function unavailable() {
  return Response.json({ error: "Artwork unavailable" }, { status: 404, headers: { "cache-control": "no-store" } });
}

function matchesETag(condition: string | null, etag: string): boolean {
  if (!condition) return false;
  if (condition.trim() === "*") return true;
  // Compare opaque tags weakly for GET. A quoted tag can itself contain a comma.
  const item = /[ \t]*(?:(?:W\/)?("[\x21\x23-\x7e\x80-\xff]*")[ \t]*)?(?:,|$)/y;
  let matches = false;
  while (item.lastIndex < condition.length) {
    const parsed = item.exec(condition);
    if (!parsed || !parsed[0]) return false;
    if (parsed[1] === etag) matches = true;
  }
  return matches;
}

export function createArtwork(root: string) {
  const lanes = new Map<string, Lane>();
  let closed = false;

  function getLane(id: string) {
    if (!idPattern.test(id)) throw new Error("Invalid artwork adventure");
    let lane = lanes.get(id);
    if (!lane) {
      lane = { tail: Promise.resolve(), pending: [] };
      lanes.set(id, lane);
    }
    return lane;
  }

  function serial<T>(lane: Lane, operation: () => Promise<T>) {
    const action = lane.tail.then(operation);
    lane.tail = action.then(() => {}, () => {});
    return action;
  }

  async function load(id: string, lane: Lane) {
    if (lane.saved !== undefined) return lane.saved;
    const bytes = await inArtworkDirectory(root, id, false, (fd) =>
      readOwnedFile(at(fd, "state.json"), 8192, { privateOnly: true }));
    const saved = bytes ? stateSchema.parse(JSON.parse(bytes.toString("utf8"))) : null;
    // An earlier daemon may have already attempted this job. Do not retry it.
    lane.saved = saved?.status === "pending" ? { ...saved, status: "failed" } : saved;
    return lane.saved;
  }

  async function persist(id: string, lane: Lane, saved: Saved) {
    await inArtworkDirectory(root, id, true, (fd) => writeState(fd, saved));
    lane.saved = saved;
  }

  async function publish(id: string, lane: Lane, saved: Saved, bytes: Buffer) {
    const previous = saved.illustration?.version;
    const version = crypto.randomUUID();
    const next: Saved = {
      ...saved, status: lane.pending.length ? "pending" : "ready", illustration: { version, digest: hash(bytes) },
    };
    await inArtworkDirectory(root, id, true, async (fd) => {
      const candidate = at(fd, `${version}.png`);
      await writeNew(candidate, bytes);
      try {
        await writeState(fd, next);
      } catch (error) {
        await removeFile(candidate);
        throw error;
      }
      if (previous) {
        await removeFile(at(fd, `${previous}.png`)).catch(() => {
          console.error("[table-art] Could not remove superseded private artwork");
        });
      }
    });
    lane.saved = next;
    lane.verified = undefined;
  }

  function start(id: string, lane: Lane) {
    if (lane.running || closed) return;
    const request = lane.pending.shift();
    if (!request) return;
    const cancel = new AbortController();
    lane.running = { cancel, done: run(id, lane, request, cancel.signal) };
  }

  async function run(id: string, lane: Lane, request: IllustrationRequest, signal: AbortSignal) {
    console.log(`[table-art] Started native artwork (${request.reason})`);
    let bytes: Buffer | undefined;
    let failure: string | undefined;
    try {
      bytes = await renderArtwork(request.style, request.scene, signal);
    } catch (error) {
      failure = error instanceof ArtFailure ? error.stage : "native generation";
    }

    await serial(lane, async () => {
      try {
        const saved = lane.saved;
        if (signal.aborted || closed || !saved?.enabled) return;
        if (bytes) {
          try {
            await publish(id, lane, saved, bytes);
            console.log("[table-art] Published verified native artwork");
            return;
          } catch {
            failure = "publish";
          }
        }
        console.error(`[table-art] Artwork failed at ${failure ?? "generation"}`);
        const failed: Saved = { ...saved, status: lane.pending.length ? "pending" : "failed" };
        try {
          await persist(id, lane, failed);
        } catch {
          lane.saved = failed;
          console.error("[table-art] Could not persist artwork failure");
        }
      } finally {
        lane.running = undefined;
        start(id, lane);
      }
    });
  }

  function queueScene(id: string, scene: string, reason: "scene shift" | "requested redraw") {
    if (closed || !idPattern.test(id)) return;
    const visual = (reason === "scene shift" ? sceneArtExcerpt : sceneArtBrief).safeParse(scene);
    if (!visual.success) return;
    const fingerprint = reason === "scene shift" ? hash(visual.data.replaceAll(/\s+/g, " ").toLowerCase()) : undefined;
    const lane = getLane(id);
    void serial(lane, async () => {
      const saved = await load(id, lane);
      if (closed || !saved?.enabled || fingerprint === saved.lastScene) return;
      // A fresh explicit request may redraw the same brief without changing
      // deduplication for ordinary observation excerpts.
      await persist(id, lane, { ...saved, status: "pending", lastScene: fingerprint ?? saved.lastScene });
      if (reason === "scene shift") {
        // Only automatic work is replaceable. Explicit requests keep their FIFO order.
        lane.pending = lane.pending.filter((job) => job.reason === "requested redraw");
      }
      lane.pending.push({ reason, style: saved.style, scene: visual.data });
      start(id, lane);
    }).catch(() => {
      console.error(`[table-art] Could not queue artwork (${reason})`);
    });
  }

  return {
    state(id: string): Promise<LibraryArt> {
      const lane = getLane(id);
      return serial(lane, async () => publicState(await load(id, lane) ?? off));
    },

    settings(id: string, initialStyle: string) {
      const lane = getLane(id);
      return serial(lane, async () => publicSettings(await load(id, lane), initialStyle));
    },

    configure(id: string, enabled: boolean, style: string) {
      const lane = getLane(id);
      return serial(lane, async () => {
        const saved = await load(id, lane);
        const visualStyle = style.trim().slice(0, 240);
        if (closed || (saved?.enabled === enabled && saved.style === visualStyle)) {
          return publicSettings(saved);
        }
        const changed: Saved = {
          ...(saved ?? off), enabled, style: visualStyle, status: enabled ? "pending" : "off", lastScene: null,
        };
        await persist(id, lane, changed);
        if (!enabled) lane.verified = undefined;
        lane.pending = enabled ? [{ reason: saved?.enabled ? "style change" : "opt-in", style: changed.style }] : [];
        lane.running?.cancel.abort();
        start(id, lane);
        return publicSettings(changed);
      });
    },

    updateScene(id: string, scene: string): void {
      queueScene(id, scene, "scene shift");
    },

    redrawScene(id: string, scene: string): void {
      queueScene(id, scene, "requested redraw");
    },

    async image(id: string, version: string, ifNoneMatch: string | null = null): Promise<Response> {
      if (!idPattern.test(id) || !z.string().uuid().safeParse(version).success) return unavailable();
      const lane = getLane(id);
      return serial(lane, async () => {
        try {
          const saved = await load(id, lane);
          if (!saved?.enabled || saved.illustration?.version !== version) return unavailable();
          const expected = saved.illustration.digest;
          const etag = `"${version}-${expected}"`;
          const notModified = matchesETag(ifNoneMatch, etag);
          const headers = { etag, "cache-control": "private, no-cache", "x-content-type-options": "nosniff" };
          const response = await inArtworkDirectory(root, id, false, (fd) =>
            withOwnedFile(at(fd, `${version}.png`), maxImageBytes, { privateOnly: true }, async (fingerprint, read) => {
              // Only reuse a verification of this version and this file, after
              // opening it with the same ownership and safety checks as a full read.
              if (notModified && fingerprint && lane.verified?.etag === etag &&
                lane.verified.fingerprint === fingerprint) {
                return new Response(null, { status: 304, headers });
              }
              const bytes = await read();
              if (hash(bytes) !== expected) return;
              lane.verified = fingerprint ? { etag, fingerprint } : undefined;
              if (notModified) return new Response(null, { status: 304, headers });
              return new Response(Uint8Array.from(bytes), { headers: { ...headers, "content-type": "image/png" } });
            }));
          if (response) return response;
          lane.verified = undefined;
          console.error("[table-art] Published artwork is missing or changed");
          return unavailable();
        } catch {
          lane.verified = undefined;
          console.error("[table-art] Could not verify published artwork");
          return unavailable();
        }
      });
    },

    async close(): Promise<void> {
      closed = true;
      for (const lane of lanes.values()) {
        lane.pending = [];
        lane.running?.cancel.abort();
      }
      await Promise.all([...lanes.values()].map(async (lane) => {
        const running = lane.running?.done;
        await lane.tail;
        await running;
      }));
    },
  };
}

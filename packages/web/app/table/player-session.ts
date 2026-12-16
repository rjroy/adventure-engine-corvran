"use client";

import {
  PlayerEventSchema,
  PlayerReceiptSchema,
  PlayerSnapshotSchema,
  type PlayerCommand,
  type PlayerDelivery,
  type PlayerInputDelivery,
  type PlayerIntent,
  type PlayerSnapshot,
} from "@corvran/shared";
import { useCallback, useEffect, useRef, useState } from "react";

type Connection = "loading" | "live" | "reconnecting" | "unavailable" | "selection-required";
type PlayerCheckpoints = {
  paused: number;
  playing: number;
  human: number;
  fallbackChanged: number;
  turnUpdate: number;
  snapshotRequest: number;
};
type PlayerSync = {
  observed: PlayerCheckpoints;
  lastStartedSnapshot: () => number;
};
const initialCheckpoints: PlayerCheckpoints = {
  paused: -1, playing: -1, human: -1, fallbackChanged: -1, turnUpdate: -1, snapshotRequest: 0,
};

export function isPlayerAuthored(entry: PlayerDelivery): entry is PlayerInputDelivery {
  return entry.kind === "say" || entry.kind === "perform_action" || entry.kind === "ask_gm";
}

export function narrationFallbackId(view: PlayerSnapshot | null): string | undefined {
  if (view?.floor === "paused" && view.canSkipNarration === true) return view.narrationId || undefined;
}

function withoutRepeats(snapshot: PlayerSnapshot): PlayerSnapshot {
  const seen = new Set<string>();
  return {
    ...snapshot,
    transcript: snapshot.transcript.filter(({ id }) => {
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    }),
  };
}

function playerUrl(endpoint: string, selection: string, after?: number) {
  const query = new URLSearchParams(selection);
  if (after !== undefined) query.set("after", String(after));
  const search = query.toString();
  return `/api/player/${endpoint}${search ? `?${search}` : ""}`;
}

export function usePlayer(selection: string) {
  const [projection, setProjection] = useState<{ view: PlayerSnapshot; checkpoints: PlayerCheckpoints } | null>(null);
  const [connection, setConnection] = useState<Connection>("loading");
  const [reload, setReload] = useState(0);
  const current = useRef<PlayerSnapshot | null>(null);
  const snapshotRequests = useRef(0);
  const lastStartedSnapshot = useCallback(() => snapshotRequests.current, []);
  const refresh = useCallback(() => {
    setConnection(current.current ? "reconnecting" : "loading");
    setReload((value) => value + 1);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let feed: EventSource | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let retryIn = 750;

    function commit(next: PlayerSnapshot, change: "state" | "outcome" | "transcript", snapshotRequest?: number) {
      const narrationId = narrationFallbackId(next);
      const fallbackChanged = narrationId !== narrationFallbackId(current.current);
      const view = next.narrationId === narrationId ? next : { ...next, narrationId };
      current.current = view;
      const playback = next.floor === "paused" ? "paused" : "playing";
      setProjection((previous) => {
        const checkpoints = previous?.checkpoints ?? initialCheckpoints;
        // An authored row advances the feed, but does not confirm a new turn or floor.
        if (change === "transcript") return { view, checkpoints };
        const confirmed = { ...checkpoints, turnUpdate: next.cursor };
        if (change === "state") {
          // Keep evidence of both states even if React batches a Resume and a subsequent pause.
          confirmed[playback] = next.cursor;
          if (next.floor === "human" && !next.pending) confirmed.human = next.cursor;
          if (fallbackChanged) confirmed.fallbackChanged = next.cursor;
          if (snapshotRequest !== undefined) confirmed.snapshotRequest = snapshotRequest;
        }
        return { view, checkpoints: confirmed };
      });
    }

    function retry(action: () => void) {
      timer = setTimeout(action, retryIn);
      retryIn = Math.min(retryIn * 2, 5_000);
    }

    function subscribe() {
      if (signal.aborted || !current.current) return;
      const source = new EventSource(playerUrl("events", selection, current.current.cursor));
      feed = source;
      source.onopen = () => {
        retryIn = 750;
        setConnection("live");
      };
      source.onerror = () => {
        if (signal.aborted) return;
        setConnection("reconnecting");
        // Native reconnects retain Last-Event-ID. Start a new stream only when the browser gives up.
        if (source.readyState === EventSource.CLOSED) {
          source.close();
          // An EventSource error does not expose its HTTP status. A selected
          // route needs a snapshot to distinguish an expired selection from a dropped feed.
          retry(selection ? load : subscribe);
        }
      };
      source.addEventListener("player", (message: MessageEvent<string>) => {
        if (signal.aborted) return;
        try {
          const event = PlayerEventSchema.parse(JSON.parse(message.data));
          if (message.lastEventId !== String(event.cursor)) throw new Error("Invalid player cursor");
          const previous = current.current;
          if (!previous || event.cursor <= previous.cursor) return;
          if (event.cursor !== previous.cursor + 1) throw new Error("Missing player event");
          if (event.kind === "state") {
            // Use the whole new state so optional values from the previous event cannot linger.
            commit({
              ...event.state,
              version: event.version,
              cursor: event.cursor,
              transcript: previous.transcript,
              rules: previous.rules,
            }, "state");
          } else {
            const delivery = event.delivery;
            const duplicate = previous.transcript.some(({ id }) => id === delivery.id);
            const transcript = duplicate ? previous.transcript : [...previous.transcript, delivery];
            const change = duplicate || isPlayerAuthored(delivery) ? "transcript" : "outcome";
            commit({ ...previous, cursor: event.cursor, transcript }, change);
          }
        } catch {
          source.close();
          setConnection("reconnecting");
          retry(load);
        }
      });
    }

    async function load() {
      const requestId = ++snapshotRequests.current;
      try {
        const response = await fetch(playerUrl("snapshot", selection), { signal, cache: "no-store" });
        if (signal.aborted) return;
        if (response.status === 400 || response.status === 404 || response.status === 409) {
          current.current = null;
          setProjection(null);
          setConnection("selection-required");
          return;
        }
        if (!response.ok) throw new Error("Snapshot unavailable");
        const snapshot = PlayerSnapshotSchema.parse(await response.json());
        if (signal.aborted) return;
        commit(withoutRepeats(snapshot), "state", requestId);
        setConnection("live");
        subscribe();
      } catch {
        if (!signal.aborted) {
          setConnection(current.current ? "reconnecting" : "unavailable");
          retry(load);
        }
      }
    }

    void load();
    return () => {
      controller.abort();
      feed?.close();
      clearTimeout(timer);
    };
  }, [reload, selection]);

  return {
    view: projection?.view ?? null,
    sync: { observed: projection?.checkpoints ?? initialCheckpoints, lastStartedSnapshot },
    connection,
    refresh,
  };
}

export type Submission =
  | { status: "sending"; intent: PlayerIntent }
  | {
    status: "accepted"; intent: PlayerIntent; basedOn: PlayerSnapshot;
    snapshotAtAcceptance: number; requestId?: string;
  }
  | { status: "rejected"; message: string }
  | { status: "uncertain" };

type Attempt = {
  command: PlayerCommand;
  basedOn: PlayerSnapshot;
  onAccept?: () => void;
};

export function useCommand(refresh: () => void, selection: string, sync: PlayerSync) {
  const [submission, setSubmission] = useState<Submission | null>(null);
  const inFlight = useRef<AbortController | null>(null);
  const uncertain = useRef<Attempt | null>(null);

  if (submission?.status === "accepted") {
    const { intent, basedOn, snapshotAtAcceptance } = submission;
    const { paused, playing, fallbackChanged, snapshotRequest } = sync.observed;
    const appliedAt = intent.kind === "pause" ? paused
      : intent.kind === "resume" ? playing
        : intent.kind === "skip_narration" ? fallbackChanged : undefined;
    // A fresh snapshot is authoritative even if intermediate playback changes
    // happened while the feed was unavailable.
    if (appliedAt !== undefined && (appliedAt > basedOn.cursor || snapshotRequest > snapshotAtAcceptance)) {
      setSubmission(null);
    }
  }

  useEffect(() => () => inFlight.current?.abort(), []);

  async function send(attempt: Attempt) {
    if (inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setSubmission({ status: "sending", intent: attempt.command.intent });
    try {
      const response = await fetch(playerUrl("commands", selection), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(attempt.command),
        signal: controller.signal,
      });
      if (response.status === 409) {
        uncertain.current = null;
        setSubmission({ status: "rejected", message: "That choice is no longer available. The scene is being refreshed; review it before trying again." });
        refresh();
      } else if (response.status === 400 || response.status === 403 || response.status === 404) {
        uncertain.current = null;
        setSubmission({ status: "rejected", message: "The Table did not accept that request. Your draft has not changed." });
      } else {
        if (response.status !== 202) throw new Error("Missing command receipt");
        const receipt = PlayerReceiptSchema.parse(await response.json());
        if (receipt.key !== attempt.command.key) throw new Error("Unexpected command receipt");
        uncertain.current = null;
        attempt.onAccept?.();
        setSubmission({
          status: "accepted",
          intent: attempt.command.intent,
          basedOn: attempt.basedOn,
          snapshotAtAcceptance: sync.lastStartedSnapshot(),
          requestId: receipt.requestId,
        });
      }
    } catch {
      if (!controller.signal.aborted) {
        uncertain.current = attempt;
        setSubmission({ status: "uncertain" });
      }
    } finally {
      inFlight.current = null;
    }
  }

  return {
    submission,
    start(view: PlayerSnapshot, intent: PlayerIntent, onAccept?: () => void) {
      if (!uncertain.current) {
        void send({
          command: { key: crypto.randomUUID(), expectedRevision: view.sceneRevision, intent },
          basedOn: view,
          onAccept,
        });
      }
    },
    retry() {
      if (uncertain.current) void send(uncertain.current);
    },
  };
}

export function awaitingUpdate(submission: Submission | null, view: PlayerSnapshot | null, observed: PlayerCheckpoints): boolean {
  if (submission?.status === "sending" || submission?.status === "uncertain") return true;
  if (!view || submission?.status !== "accepted") return false;
  const { intent, basedOn } = submission;
  if (intent.kind === "pause" || intent.kind === "resume" || intent.kind === "skip_narration") return true;
  if (intent.kind === "remember") {
    // The receipt says the note was accepted; the journal changes only from the player view.
    const matches = (text: string) => text === intent.text;
    return view.memory.filter(matches).length <= basedOn.memory.filter(matches).length;
  }
  if (intent.kind === "check_response") return view.activeCheck?.id === intent.id;
  return observed.turnUpdate <= basedOn.cursor && observed.snapshotRequest <= submission.snapshotAtAcceptance;
}

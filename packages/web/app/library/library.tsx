"use client";

import {
  LibraryAdventureSchema, LibraryDraftSchema, LibraryOpenSchema,
  type LibraryAdventure, type LibraryCommand, type LibraryDraft, type LibraryIndex, type LibraryLegacy,
} from "@corvran/shared";
import Image from "next/image";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Artwork, artStatus } from "./artwork";
import { ArtworkForm, Conversation, ImportForm, ReviewForm, SystemPicker, fromDraft, type Review } from "./forms";
import { changeLibrary, LibraryRequestError, readLibrary } from "./service";
import styles from "./library.module.css";

type Pane = { kind: "shelf" | "systems" | "chat" | "review" } |
  { kind: "import"; source: LibraryLegacy } | { kind: "art"; id: string };

type DraftReview = Pick<LibraryDraft, "id" | "revision"> & { values: Review };

function reviewsDraft(review: DraftReview | null, draft: LibraryDraft | null | undefined): review is DraftReview {
  return !!review && !!draft && review.id === draft.id && review.revision === draft.revision;
}

const date = new Intl.DateTimeFormat("en", { month: "short", day: "numeric", year: "numeric" });
const activity = {
  open: "Opening the Table…",
  begin: "Starting Session Zero…",
  chat: "The Game Master is writing a reply. This can take a minute.",
  create: "Creating your adventure…",
  discard: "Discarding the draft…",
  import: "Making a separate copy…",
  art: "Saving artwork settings…",
} satisfies Record<LibraryCommand["kind"], string>;

function Arrow() {
  return <svg aria-hidden="true" viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" strokeWidth="1.5">
    <path d="M3 12h17m-6-6 6 6-6 6" />
  </svg>;
}

function Brand() {
  return (
    <header className={styles.masthead}>
      <div className={styles.frame}>
        <Image src="/logo.png" width={32} height={32} alt="" />
        <span>Adventure Engine of Corvran</span>
      </div>
    </header>
  );
}

function Bookmark() {
  return <svg aria-hidden="true" viewBox="0 0 40 64" width="40" height="64" fill="none" stroke="currentColor" strokeWidth="1">
    <path d="M8 .5h24v48L20 41 8 48zM20 12v20m-8-10h16m-13-5 10 10m0-10-10 10" />
  </svg>;
}

function Seal() {
  return <svg className={styles.seal} aria-hidden="true" viewBox="0 0 64 64" width="58" height="58" fill="none" stroke="currentColor" strokeWidth="1">
    <circle cx="32" cy="32" r="24" />
    <path d="M32 4v56M4 32h56M32 13l19 19-19 19-19-19zM32 20l12 12-12 12-12-12z" />
    <circle cx="32" cy="32" r="4" fill="currentColor" />
  </svg>;
}

function Entry({ adventure, system, featured, disabled, open, settings }: {
  adventure: LibraryAdventure;
  system: string;
  featured?: boolean;
  disabled: boolean;
  open(): void;
  settings(): void;
}) {
  const Title = featured ? "h2" : "h3";
  return (
    <article className={styles.entry} data-featured={featured || undefined} data-system={adventure.system}>
      <div className={styles.cover} aria-hidden="true">
        <Seal />
        <div className={styles.coverImage}>
          <Artwork id={adventure.id} art={adventure.art} sizes={featured ? "(max-width: 680px) 90vw, 530px" : "140px"} />
        </div>
        <Bookmark />
      </div>
      <div className={styles.entryContent}>
        <Title>{adventure.title}</Title>
        <p className={styles.entryMeta}>{system}<span className={styles.bullet} aria-hidden="true" />{adventure.character}</p>
        <p className={styles.entryDate}>
          {adventure.lastPlayed ? <>Last played <time dateTime={adventure.lastPlayed}>{date.format(new Date(adventure.lastPlayed))}</time></> : "Not played yet"}
        </p>
        <div className={styles.actions}>
          <button type="button" className={featured ? styles.primary : styles.button} disabled={disabled} onClick={open}>
            Continue <Arrow />
          </button>
          <button type="button" className={styles.textButton} disabled={disabled} onClick={settings}>Artwork settings</button>
        </div>
        <p className={styles.artState} data-state={adventure.art.status}>{artStatus[adventure.art.status]}</p>
      </div>
    </article>
  );
}

function Workspace({ title, subtitle, busy, compact, back, children }: {
  title: string;
  subtitle: string;
  busy: boolean;
  compact: boolean;
  back(): void;
  children: ReactNode;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, [title]);
  return (
    <main className={`${styles.frame} ${styles.workspace}`} id="library-main" tabIndex={-1} data-compact={compact || undefined}>
      <button type="button" className={styles.back} onClick={back} disabled={busy}><Arrow /> Library</button>
      <h1 tabIndex={-1} ref={heading}>{title}</h1>
      <p className={styles.workspaceIntro}>{subtitle}</p>
      {children}
    </main>
  );
}

type OperationError = { message: string; reload: boolean };

function Notice({ busy, error }: { busy: LibraryCommand["kind"] | null; error: OperationError | null }) {
  if (error) return (
    <div className={styles.notice} data-error>
      <p role="alert">{error.message}</p>
      {error.reload && <button type="button" className={styles.textButton} onClick={() => window.location.reload()}>
        Reload library
      </button>}
    </div>
  );
  if (busy) return <p className={styles.notice} role="status">{activity[busy]}</p>;
  return null;
}

export function Library() {
  const [index, setIndex] = useState<LibraryIndex | null>(null);
  const [reading, setReading] = useState(true);
  const [loadingError, setLoadingError] = useState(false);
  const [request, setRequest] = useState(0);
  const [pane, setPane] = useState<Pane>({ kind: "shelf" });
  const [busy, setBusy] = useState<LibraryCommand["kind"] | null>(null);
  const [error, setError] = useState<OperationError | null>(null);
  const [message, setMessage] = useState("");
  const [review, setReview] = useState<DraftReview | null>(null);
  const latestRequest = useRef(0);
  const operation = useRef<AbortController | null>(null);
  const chatAttempt = useRef<Extract<LibraryCommand, { kind: "chat" }> | null>(null);
  const shelfHeading = useRef<HTMLHeadingElement>(null);
  const focusShelf = useRef(false);
  const draft = index?.draft;
  const atShelf = pane.kind === "shelf";
  const locked = reading || !!busy;
  const pollArt = atShelf && !locked && !!index?.adventures.some(({ art }) => art.enabled && art.status === "pending");
  const retryIndex = useCallback(() => {
    const next = ++latestRequest.current;
    setReading(true);
    setLoadingError(false);
    setRequest(next);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    const isCurrent = () => request === latestRequest.current && !controller.signal.aborted;
    void readLibrary(controller.signal).then((loaded) => {
      if (isCurrent()) {
        setReview((current) => reviewsDraft(current, loaded.draft) ? current : null);
        setIndex(loaded);
        setLoadingError(false);
      }
    }, () => {
      // A failed refresh leaves the previous catalog visible and usable.
      if (isCurrent()) setLoadingError(true);
    }).finally(() => {
      if (isCurrent()) setReading(false);
    });
    return () => controller.abort();
  }, [request]);

  useEffect(() => {
    function restore(event: PageTransitionEvent) {
      if (!event.persisted || operation.current) return;
      // Continue leaves its wait state in the cached document. Restore only
      // with a catalog read; never repeat the open or navigate automatically.
      setBusy((current) => current === "open" ? null : current);
      retryIndex();
    }
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, [retryIndex]);

  useEffect(() => {
    if (!pollArt) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const loaded = await readLibrary(controller.signal);
        if (request === latestRequest.current && !controller.signal.aborted) {
          setIndex((current) => current && ({ ...current, adventures: loaded.adventures }));
        }
      } catch {
        // Keep the last known status while the local service reconnects.
      } finally {
        if (!controller.signal.aborted) timer = setTimeout(poll, 4_000);
      }
    }
    timer = setTimeout(poll, 4_000);
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [pollArt, request]);

  useEffect(() => () => operation.current?.abort(), []);

  useEffect(() => {
    if (atShelf && focusShelf.current) {
      shelfHeading.current?.focus();
      focusShelf.current = false;
    }
  }, [atShelf]);

  function show(next: Pane) {
    if (next.kind === "shelf") focusShelf.current = true;
    setError(null);
    setPane(next);
  }

  function setDraft(next: LibraryIndex["draft"]) {
    setIndex((current) => current && ({ ...current, draft: next }));
  }

  function saveEntry(adventure: LibraryAdventure, created = false) {
    setIndex((current) => current && ({
      ...current,
      draft: created ? null : current.draft,
      adventures: [adventure, ...current.adventures.filter(({ id }) => id !== adventure.id)],
    }));
  }

  async function apply<T>(command: LibraryCommand, schema: { parse(value: unknown): T }, commit: (value: T) => void) {
    // A pageshow can start a refresh before React disables the old controls.
    if (reading || request !== latestRequest.current || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(command.kind);
    setError(null);
    let leaving = false;
    try {
      const value = await changeLibrary(command, schema, controller.signal);
      if (!controller.signal.aborted) {
        commit(value);
        leaving = command.kind === "open";
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        const status = failure instanceof LibraryRequestError ? failure.status : 0;
        if (status === 413 && command.kind === "create") {
          setError({
            message: "The setup is too long. Shorten the character sheet or world description, then try again. Your edits are still here.",
            reload: false,
          });
          return;
        }
        if (status === 409 && command.kind === "create") {
          setReview(null);
          retryIndex();
          return;
        }
        const message = failure instanceof LibraryRequestError ? failure.message
          : "The library could not confirm that request. Check the library before trying again.";
        setError({ message, reload: !status || status === 408 || status === 409 || status >= 500 });
      }
    } finally {
      operation.current = null;
      if (!controller.signal.aborted && !leaving) setBusy(null);
    }
  }

  function begin(system: string) {
    void apply({ kind: "begin", system }, LibraryDraftSchema, (next) => {
      setDraft(next);
      setMessage("");
      setReview(null);
      show({ kind: "chat" });
    });
  }

  function send() {
    if (!draft || !message.trim() || operation.current) return;
    const previous = chatAttempt.current;
    const content = message.trim();
    const command = previous?.id === draft.id && previous.revision === draft.revision && previous.message === content
      ? previous
      : { kind: "chat" as const, id: draft.id, revision: draft.revision, message: content, key: crypto.randomUUID() };
    chatAttempt.current = command;
    void apply(command, LibraryDraftSchema, (next) => {
      setDraft(next);
      setMessage("");
      setReview(null);
      chatAttempt.current = null;
    });
  }

  function discard() {
    if (!draft) return;
    const discarded = { parse(result: unknown) {
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) throw new Error("Missing discard receipt");
      return true;
    } };
    void apply({ kind: "discard", id: draft.id, revision: draft.revision }, discarded, () => {
      setDraft(null);
      setMessage("");
      setReview(null);
      chatAttempt.current = null;
      show({ kind: "shelf" });
    });
  }

  function openReview(target: LibraryDraft) {
    if (reading || request !== latestRequest.current || operation.current) return;
    setReview((current) => reviewsDraft(current, target) ? current
      : { id: target.id, revision: target.revision, values: fromDraft(target) });
    show({ kind: "review" });
  }

  function createFromReview(checked: DraftReview, details: Review) {
    if (loadingError || !reviewsDraft(checked, draft)) return;
    void apply({ kind: "create", id: checked.id, revision: checked.revision, ...details },
      LibraryAdventureSchema, (adventure) => {
        saveEntry(adventure, true);
        setReview(null);
        setMessage("");
        show({ kind: "shelf" });
      });
  }

  function openAdventure(id: string) {
    void apply({ kind: "open", id }, LibraryOpenSchema, ({ adventure, selection }) => {
      if (adventure.id !== id) throw new Error("Unexpected adventure");
      window.location.assign(`/table?${new URLSearchParams({ adventure: id, selection })}`);
    });
  }

  const refreshNotice = index && (reading ? <p className={styles.notice} role="status">Refreshing the library…</p>
    : loadingError ? (
      <div className={styles.notice} data-error>
        <p role="alert">The library could not be refreshed. You’re seeing the last loaded information.</p>
        <button type="button" className={styles.textButton} onClick={retryIndex}>Try again</button>
      </div>
    ) : null);

  function workspace(title: string, subtitle: string, content: ReactNode, compact = false) {
    return (
      <Workspace title={title} subtitle={subtitle} busy={locked} compact={compact} back={() => show({ kind: "shelf" })}>
        {refreshNotice}
        {!compact && <Notice busy={busy} error={error} />}
        {content}
      </Workspace>
    );
  }

  function renderPane() {
    if (!index) return null;
    if (pane.kind === "systems") {
      return workspace("Choose a system", "Your choice sets the rules for this adventure. Next, talk through a character and a world in Session Zero.",
        <SystemPicker systems={index.systems} busy={locked} onChoose={begin} />);
    }
    if (pane.kind === "chat" && draft) {
      const system = index.systems.find(({ id }) => id === draft.system)?.name ?? draft.system;
      return workspace("Session Zero", `${system}. Your conversation is saved after each reply and can be resumed from the library.`,
        <Conversation key={draft.id} draft={draft} busy={locked} message={message} onMessage={setMessage} onSend={send}
          onReview={() => openReview(draft)}
          onDiscard={discard} />);
    }
    if (pane.kind === "review") {
      if (!draft) {
        return workspace("Draft no longer available", "This draft was removed. Return to the library to start a new one.", null);
      }
      if (!reviewsDraft(review, draft)) {
        return workspace("Your draft changed",
          "Review the latest draft before creating an adventure. Unsaved edits and artwork choices from the previous review won’t carry over.",
          <button type="button" className={styles.primary} disabled={locked || loadingError} onClick={() => openReview(draft)}>
            Review updated draft
          </button>);
      }
      return workspace("Review your adventure", "Your edits are saved when you select Create adventure.",
        <ReviewForm value={review.values}
          update={(changes) => setReview((current) => reviewsDraft(current, draft)
            ? { ...current, values: { ...current.values, ...changes } }
            : current)}
          busy={locked || loadingError} feedback={<Notice busy={busy} error={error} />} onChat={() => show({ kind: "chat" })}
          onSubmit={(details) => createFromReview(review, details)} />, true);
    }
    if (pane.kind === "import") {
      const { source } = pane;
      return workspace("Import a copy", "The copy includes the world and character sheet, not the transcript, journal, or play history. Your original save stays untouched.",
        <ImportForm key={source.id} source={source} systems={index.systems} busy={locked}
          onSubmit={(details) => void apply({ kind: "import", legacyId: source.id, ...details },
            LibraryAdventureSchema, (adventure) => {
              saveEntry(adventure);
              show({ kind: "shelf" });
            })} />);
    }
    if (pane.kind === "art") {
      const adventure = index.adventures.find(({ id }) => id === pane.id);
      if (adventure) return workspace("Artwork settings", adventure.title,
        <ArtworkForm key={adventure.id} adventure={adventure} busy={locked}
          onSubmit={({ artEnabled, artStyle }) => void apply({
            kind: "art", id: adventure.id, enabled: artEnabled, artStyle,
          }, LibraryAdventureSchema, (updated) => {
            saveEntry(updated);
            show({ kind: "shelf" });
          })} />);
    }
    return null;
  }

  const adventures = index?.adventures.toSorted((a, b) => (b.lastPlayed ?? "").localeCompare(a.lastPlayed ?? "")) ?? [];
  const systemName = (id: string) => index?.systems.find((system) => system.id === id)?.name ?? id;
  function entry(adventure: LibraryAdventure, featured = false) {
    return <Entry adventure={adventure} system={systemName(adventure.system)} featured={featured} disabled={locked}
      open={() => openAdventure(adventure.id)} settings={() => show({ kind: "art", id: adventure.id })} />;
  }

  return (
    <div className={styles.shell}>
      <a className={styles.skip} href="#library-main">Skip to content</a>
      <Brand />
      {renderPane() ?? (
        <main id="library-main" className={styles.frame} tabIndex={-1}>
          <div className={styles.lead}>
            <div className={styles.intro}>
              <h1 ref={shelfHeading} tabIndex={-1}>The Adventure <em>Library</em></h1>
              <p>Return to a tale already in motion, or sit down for Session Zero and make a world of your own.</p>
              <div className={styles.actions}>
                <button type="button" className={styles.primary} disabled={!index || locked}
                  onClick={() => show({ kind: draft ? "chat" : "systems" })}>
                  {draft ? "Resume Session Zero" : "New adventure"} <Arrow />
                </button>
              </div>
              {draft && <p className={styles.draftNote}>Saved draft · {draft.title || systemName(draft.system)}</p>}
            </div>
            {adventures[0] ? entry(adventures[0], true) : index ? (
              <div className={styles.empty}>
                <Bookmark />
                <p>No saved adventures yet.</p>
                <span>Start a new adventure or bring a copy of an older save into the library.</span>
              </div>
            ) : (
              <div className={styles.loading}>
                {loadingError ? <>
                  <p role="alert">The library could not be loaded.</p>
                  <button className={styles.button} type="button" onClick={retryIndex}>Try again</button>
                </> : <p role="status">Loading the library…</p>}
              </div>
            )}
          </div>
          {refreshNotice}
          <Notice busy={busy} error={error} />
          {adventures.length > 1 && (
            <section className={styles.collection} aria-labelledby="saved-adventures">
              <h2 id="saved-adventures">Saved adventures</h2>
              <ul>{adventures.slice(1).map((adventure) => <li key={adventure.id}>{entry(adventure)}</li>)}</ul>
            </section>
          )}
          {!!index?.legacy.length && (
            <section className={styles.collection} aria-labelledby="legacy-saves">
              <h2 id="legacy-saves">Older saves</h2>
              <p>Copy the world and character sheet into a new adventure. Play history stays with the original save.</p>
              <ul>{index.legacy.map((source) => (
                <li className={styles.legacy} key={source.id}>
                  <div>
                    <h3>{source.title}</h3>
                    <p>{source.character || "No character selected"}{source.system ? ` · ${systemName(source.system)}` : ""}</p>
                  </div>
                  <button type="button" className={styles.button} disabled={locked} onClick={() => show({ kind: "import", source })}>
                    Import a copy
                  </button>
                </li>
              ))}</ul>
            </section>
          )}
          <footer className={styles.footer}>Adventure Engine of Corvran</footer>
        </main>
      )}
    </div>
  );
}

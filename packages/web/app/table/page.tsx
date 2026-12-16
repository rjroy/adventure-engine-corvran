"use client";

import { LibraryAdventureSchema, LibraryOpenSchema, type PlayerDelivery, type PlayerIntent, type PlayerSnapshot } from "@corvran/shared";
import Image from "next/image";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import {
  Fragment, Suspense, useEffect, useId, useLayoutEffect, useRef, useState,
  type FormEvent, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject,
} from "react";
import ReactMarkdown from "react-markdown";
import { artStatus } from "../library/artwork";
import { TableAtmosphere, useSceneArtwork } from "./table-atmosphere";
import { awaitingUpdate, isPlayerAuthored, narrationFallbackId, useCommand, usePlayer, type Submission } from "./player-session";
import styles from "./table.module.css";

const modes = [
  { label: "Ask", kind: "ask_gm", hint: "Private question for the Game Master." },
  { label: "Say", kind: "say", hint: "Write what you say and how. The Game Master decides who can hear you." },
  { label: "Act", kind: "perform_action", hint: "Describe what you try. The Game Master resolves the outcome." },
] as const;

const turnActions = [
  { label: "Wait", kind: "wait", hint: "Give up the rest of your turn without sending your message." },
  { label: "Continue", kind: "continue", hint: "Let the scene play out a little further without sending your message." },
] as const;

const narrationHelp = "Read the Game Master’s original response instead of narration.";

const redrawIntent = {
  kind: "ask_gm",
  source: "redraw",
  text: "Please redraw the current scene with a fresh illustration. Keep the scene as it is and do not advance the story.",
} satisfies PlayerIntent;

const deliveryLabels = {
  observation: "Narration",
  answer: "Game Master · Private answer",
  refusal: "Game Master · Ruling",
  check_offer: "Game Master · Check offered",
  character_change: "Character change",
};

export default function TablePage() {
  return <Suspense fallback={<TableNotice loading />}><TableRoute /></Suspense>;
}

function TableRoute() {
  const params = useSearchParams();
  const adventures = params.getAll("adventure");
  const selections = params.getAll("selection");
  if (!adventures.length && !selections.length) return <PlayableTable playerQuery="" />;

  if (adventures.length !== 1 || selections.length !== 1) return <TableNotice />;
  const adventure = LibraryAdventureSchema.shape.id.safeParse(adventures[0]);
  const selection = LibraryOpenSchema.shape.selection.safeParse(selections[0]);
  if (!adventure.success || !selection.success) return <TableNotice />;
  const playerQuery = new URLSearchParams({ adventure: adventure.data, selection: selection.data }).toString();
  return <PlayableTable key={playerQuery} playerQuery={playerQuery} adventureId={adventure.data} />;
}

function TableIdentity({ character }: { character?: string }) {
  return (
    <div className={styles.identity}>
      <Image src="/logo.png" width={36} height={36} alt={character ? "Adventure Engine of Corvran" : ""} className={styles.mark} />
      <div>
        <h1>The Table</h1>
        {character ? <p className={styles.character}>Playing as <strong>{character}</strong></p>
          : <p className={styles.character}>Adventure Engine of Corvran</p>}
      </div>
    </div>
  );
}

function TableNotice({ loading = false }: { loading?: boolean }) {
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (!loading) title.current?.focus(); }, [loading]);
  return (
    <main className={styles.page}>
      <header className={styles.header}><TableIdentity /></header>
      <div className={styles.workspace}>
        <div className={styles.play}>
          {loading ? <p role="status">Connecting to the Table</p> : (
            <section className={styles.playback} aria-labelledby="table-selection">
              <h2 id="table-selection" tabIndex={-1} ref={title}>Open an adventure from the library</h2>
              <p className={styles.pauseReason}>This Table link is no longer active or is missing a selection. Your place is saved.</p>
              <Link href="/" className={styles.quietButton}>Return to library</Link>
            </section>
          )}
        </div>
      </div>
    </main>
  );
}

function ControlIcon({ kind }: { kind: "menu" | "chevron" }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" fill="none"
      stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
      <path d={kind === "menu" ? "M4 6h16M4 12h16M4 18h16" : "m6 9 6 6 6-6"} />
    </svg>
  );
}

function ActionDropdown({ label, opensUp = false, disabled = false, triggerRef, children }: {
  label: string;
  opensUp?: boolean;
  disabled?: boolean;
  triggerRef?: RefObject<HTMLButtonElement | null>;
  children: ReactNode;
}) {
  const id = useId();
  const internalTrigger = useRef<HTMLButtonElement>(null);
  const trigger = triggerRef ?? internalTrigger;
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  function close(restoreFocus = true) {
    panel.current?.hidePopover();
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }

  function dismissOnEscape(event: KeyboardEvent<HTMLElement>) {
    if (event.key !== "Escape" || !panel.current?.matches(":popover-open")) return;
    event.preventDefault();
    close();
  }

  function dismissOnSelection(event: MouseEvent<HTMLDivElement>) {
    const action = event.target instanceof Element && event.target.closest("button, a[href]");
    if (!action || action.matches(":disabled, [aria-disabled='true']")) return;
    close(action instanceof HTMLButtonElement);
  }

  return (
    <div className={styles.dropdown} data-opens-up={opensUp || undefined} onKeyDown={dismissOnEscape}>
      <button
        type="button"
        ref={trigger}
        className={`${styles.quietButton} ${styles.dropdownTrigger}`}
        popoverTarget={id}
        aria-controls={id}
        aria-expanded={open}
        aria-disabled={disabled || undefined}
        aria-label={label}
        title={label}
        onClick={(event) => { if (disabled) event.preventDefault(); }}
      >
        <ControlIcon kind={opensUp ? "chevron" : "menu"} />
      </button>
      <div id={id} className={styles.dropdownPanel} ref={panel} popover="auto"
        onToggle={(event) => setOpen(event.currentTarget.matches(":popover-open"))}
        onClickCapture={dismissOnSelection}>
        {children}
      </div>
    </div>
  );
}

function Composer({ canCompose, mode, setMode, draft, setDraft, submitMessage, choose }: {
  canCompose: boolean;
  mode: number;
  setMode: (mode: number) => void;
  draft: string;
  setDraft: (draft: string) => void;
  submitMessage: (event: FormEvent<HTMLFormElement>) => void;
  choose: (intent: PlayerIntent) => void;
}) {
  const id = useId();
  const modeHint = `${id}-mode-help`;
  const { kind, hint } = modes[mode];
  const asking = kind === "ask_gm";
  return (
    <form className={styles.composer} onSubmit={submitMessage} data-private={asking || undefined}>
      <p className={styles.modeHint} hidden={!asking} id={modeHint}>{hint}</p>
      <div className={styles.modeSelect}>
        <select
          value={mode}
          onChange={(event) => setMode(Number(event.target.value))}
          aria-label="Response mode"
          aria-describedby={modeHint}
          title={hint}
        >
          {modes.map(({ label, kind }, index) => <option key={kind} value={index}>{label}</option>)}
        </select>
        <ControlIcon kind="chevron" />
      </div>
      <textarea
        rows={2}
        maxLength={4_000}
        aria-label="Message"
        aria-describedby={modeHint}
        title={hint}
        placeholder="Message…"
        value={draft}
        onChange={(event) => setDraft(event.target.value)}
      />
      <div className={styles.sendActions}>
        <button className={styles.primaryButton} type="submit" disabled={!canCompose || !draft.trim()}>Submit</button>
        <ActionDropdown label="More actions" opensUp disabled={!canCompose}>
          {turnActions.map(({ label, kind, hint }) => (
            <Fragment key={kind}>
              <button
                type="button"
                className={styles.quietButton}
                disabled={!canCompose}
                aria-describedby={`${id}-${kind}-help`}
                title={hint}
                onClick={() => choose({ kind })}
              >
                {label}
              </button>
              <span hidden id={`${id}-${kind}-help`}>{hint}</span>
            </Fragment>
          ))}
        </ActionDropdown>
      </div>
    </form>
  );
}

function PlayableTable({ adventureId, playerQuery }: { adventureId?: string; playerQuery: string }) {
  const { view, sync, connection, refresh } = usePlayer(playerQuery);
  const turn = useCommand(refresh, playerQuery, sync);
  const playback = useCommand(refresh, playerQuery, sync);
  const journal = useCommand(refresh, playerQuery, sync);
  const [mode, setMode] = useState(0);
  const [draft, setDraft] = useState("");
  const [change, setChange] = useState("");
  const [note, setNote] = useState("");
  const [journalOpen, setJournalOpen] = useState(false);
  const [resumedFrom, setResumedFrom] = useState<number | null>(null);
  const tableMenuButton = useRef<HTMLButtonElement>(null);
  const journalHeading = useRef<HTMLHeadingElement>(null);
  const latestOutcomeId = view?.transcript.findLast((entry) => !isPlayerAuthored(entry))?.id ?? null;
  const { art, checkingArt } = useSceneArtwork(view ? adventureId : undefined, latestOutcomeId);
  const artworkStatus = checkingArt ? "Checking artwork…" : art && art.status !== "ready" ? artStatus[art.status] : null;
  const selected = modes[mode];
  const isLive = connection === "live";
  const holdingTurn = awaitingUpdate(turn.submission, view, sync.observed);
  const changingPlayback = awaitingUpdate(playback.submission, view, sync.observed);
  const canChoose = !!view && view.floor === "human" && !view.pending && isLive && !holdingTurn && !changingPlayback;
  const canCompose = canChoose && !view?.activeCheck;
  const savingNote = awaitingUpdate(journal.submission, view, sync.observed);
  const canSaveNote = !!view && isLive && !savingNote;
  const paused = view?.floor === "paused";
  const narrationId = narrationFallbackId(view);
  const acceptedTurn = turn.submission?.status === "accepted" ? turn.submission : null;
  const acceptedPlayback = playback.submission?.status === "accepted" ? playback.submission : null;
  // An outcome can arrive before the receipt or with a pause. A matching
  // authored row only records what the player submitted.
  const turnOutcomeId = view && acceptedTurn
    ? view.transcript.slice(acceptedTurn.basedOn.transcript.length).findLast((entry) =>
      !isPlayerAuthored(entry) && (!acceptedTurn.requestId || entry.request === acceptedTurn.requestId))?.id
    : undefined;
  const deliveredTurn = turnOutcomeId !== undefined && acceptedTurn
    ? { submission: acceptedTurn, outcomeId: turnOutcomeId }
    : null;
  const waitingForOtherUpdate = (
    (turn.submission?.status === "accepted" && holdingTurn) ||
    (journal.submission?.status === "accepted" && savingNote)
  );

  useLayoutEffect(() => {
    if (journalOpen) journalHeading.current?.focus();
  }, [journalOpen]);

  useEffect(() => {
    if (!acceptedPlayback && !waitingForOtherUpdate) return;
    // An accepted no-op or an interrupted stream may leave no visible transition.
    const timer = setTimeout(refresh, 2_000);
    return () => clearTimeout(timer);
  }, [acceptedPlayback, waitingForOtherUpdate, refresh]);

  function closeJournal() {
    setJournalOpen(false);
    tableMenuButton.current?.focus();
  }

  function controlPlayback(intent: PlayerIntent) {
    if (!view) return;
    setResumedFrom(null);
    playback.start(view, intent, intent.kind === "resume" ? () => setResumedFrom(view.cursor) : undefined);
  }

  function choose(intent: PlayerIntent) {
    if (view && canChoose) turn.start(view, intent);
  }

  function submitMessage(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view || !canCompose || !draft.trim()) return;
    turn.start(view, { kind: selected.kind, text: draft.trim() },
      () => setDraft((current) => current === draft ? "" : current));
  }

  function submitChange(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view || !canCompose || !change.trim()) return;
    turn.start(view, { kind: "request_character_change", text: change.trim() },
      () => setChange((current) => current === change ? "" : current));
  }

  function saveNote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!view || !canSaveNote || !note.trim()) return;
    journal.start(view, { kind: "remember", text: note.trim() },
      () => setNote((current) => current === note ? "" : current));
  }

  // An accepted Resume and a later pause can arrive in the same render. Keep
  // the outcome visible until the floor returns to the player or they act on playback.
  const retryAccepted = resumedFrom !== null && sync.observed.human <= resumedFrom;
  const sendingPlayback = playback.submission?.status === "sending" ? playback.submission : null;
  const resuming = sendingPlayback?.intent.kind === "resume" || acceptedPlayback?.intent.kind === "resume"
    || (retryAccepted && view?.floor === "table");
  const floor = resuming ? "Resuming play…"
    : paused ? (retryAccepted ? "Still paused" : "Play paused")
    : view?.floor === "human" && !view.pending ? "Your turn" : "Scene resolving";
  const waitingForPause = playback.submission?.status === "accepted" && playback.submission.intent.kind === "pause" && !paused;
  const pauseReason = paused && !resuming ? view.pauseReason ?? "Open the Table menu to resume." : undefined;
  const playbackButtonDisabled = changingPlayback || (paused && !isLive);
  const redrawDisabled = !canCompose || checkingArt || art?.status === "pending";

  if (connection === "selection-required") return <TableNotice />;

  return (
    <main className={styles.page} data-playing data-selected={adventureId ? true : undefined}>
      <header className={styles.header}>
        <TableIdentity character={view?.character.name} />
        <section className={styles.headerPlayback} aria-label="Playback" data-attention={paused || resuming}>
          <p role="status" className={styles.floor} data-floor={view?.floor}>
            {view ? (waitingForPause ? "Pause requested" : floor) : "Connecting to the Table"}
            {connection === "reconnecting" && <span> · Reconnecting</span>}
            {connection === "unavailable" && <span> · Not available</span>}
          </p>
        </section>
        {(view || adventureId) && (
          <ActionDropdown label="Table menu" triggerRef={tableMenuButton}>
            {adventureId && <Link href="/" className={styles.quietButton}>Library</Link>}
            {view && (
              <>
                <button
                  type="button"
                  className={styles.quietButton}
                  aria-expanded={journalOpen}
                  aria-controls={journalOpen ? "table-journal" : undefined}
                  onClick={() => journalOpen ? closeJournal() : setJournalOpen(true)}
                >
                  Private journal
                </button>
                <button
                  type="button"
                  className={paused ? styles.primaryButton : styles.quietButton}
                  aria-describedby={pauseReason ? "playback-pause-reason" : undefined}
                  aria-disabled={playbackButtonDisabled}
                  onClick={() => {
                    if (!playbackButtonDisabled) controlPlayback({ kind: paused ? "resume" : "pause" });
                  }}
                >
                  {paused ? "Resume" : "Pause"}
                </button>
                {art && (
                  <button
                    type="button"
                    className={styles.quietButton}
                    aria-describedby={artworkStatus ? "table-artwork-status" : undefined}
                    aria-disabled={redrawDisabled}
                    onClick={() => { if (!redrawDisabled) choose(redrawIntent); }}
                  >
                    Redraw scene
                  </button>
                )}
              </>
            )}
            {narrationId && (
              <>
                <button
                  key={narrationId}
                  type="button"
                  className={styles.quietButton}
                  aria-describedby="playback-narration-help"
                  title={narrationHelp}
                  disabled={changingPlayback || !isLive}
                  onClick={() => controlPlayback({ kind: "skip_narration", narrationId })}
                >
                  Use GM response
                </button>
                <span hidden id="playback-narration-help">{narrationHelp}</span>
              </>
            )}
          </ActionDropdown>
        )}
        <div className={styles.headerNotes}>
          {pauseReason && <p className={styles.pauseReason} id="playback-pause-reason">{pauseReason}</p>}
          {art && <p role="status" id="table-artwork-status" className={styles.atmosphereStatus}>{artworkStatus}</p>}
          {!isLive && connection !== "loading" && (
            <div className={styles.notice}>
              <span>{view ? "Your place is kept while live updates reconnect." : "The scene could not be loaded."}</span>
              <button type="button" className={styles.quietButton} onClick={refresh}>Reconnect now</button>
            </div>
          )}
          <CommandFeedback submission={resuming ? null : playback.submission} retry={playback.retry} />
        </div>
      </header>
      <div className={styles.workspace} data-journal={journalOpen || undefined}>
        <div className={styles.play} data-art={art?.version ? true : undefined}>
          <div className={styles.stage} data-art={art?.version ? true : undefined}>
            {adventureId && art?.version && <TableAtmosphere adventureId={adventureId} art={art} />}
            <Transcript view={view} latestOutcomeId={latestOutcomeId} deliveredTurn={deliveredTurn} />
            {view && (
              <section className={styles.controls} aria-label="Response controls">
                {view.activeCheck && (
                  <CheckControls
                    key={view.activeCheck.id}
                    check={view.activeCheck}
                    offer={view.transcript.findLast((entry) => entry.kind === "check_offer" && entry.check === view.activeCheck?.id)}
                    disabled={!canChoose}
                    choose={choose}
                  />
                )}
                <Composer
                  canCompose={canCompose}
                  mode={mode}
                  setMode={setMode}
                  draft={draft}
                  setDraft={setDraft}
                  submitMessage={submitMessage}
                  choose={choose}
                />
                <CommandFeedback submission={paused && acceptedTurn ? null : turn.submission} retry={turn.retry} waiting={holdingTurn} />
              </section>
            )}
          </div>
          {view && (
            <div className={styles.reference}>
              <details className={styles.characterDetails}>
                <summary>Character</summary>
                {view.character.sheet && <StoryText>{view.character.sheet}</StoryText>}
                <form onSubmit={submitChange}>
                  <label htmlFor="change-message">Request a character change</label>
                  <p id="change-hint" className={styles.hint}>Describe the change and what led to it. Only this request goes to the Game Master.</p>
                  <textarea
                    id="change-message"
                    aria-describedby="change-hint"
                    rows={3}
                    maxLength={4_000}
                    value={change}
                    onChange={(event) => setChange(event.target.value)}
                  />
                  <button className={styles.quietButton} type="submit" disabled={!canCompose || !change.trim()}>Request change</button>
                </form>
              </details>
              {view.rules && <PlayerRules rules={view.rules} />}
            </div>
          )}
        </div>
        {journalOpen && view && (
          <aside className={styles.journal} id="table-journal" aria-labelledby="journal-heading">
            <div className={styles.journalHeading}>
              <h2 id="journal-heading" ref={journalHeading} tabIndex={-1}>Private journal</h2>
              <button type="button" className={styles.quietButton} onClick={closeJournal}>Close journal</button>
            </div>
            <p className={styles.hint}>Only you can read these notes in play. They are not sent to the Game Master.</p>
            <form onSubmit={saveNote}>
              <label htmlFor="journal-note">New note</label>
              <textarea
                id="journal-note"
                rows={4}
                maxLength={4_000}
                value={note}
                onChange={(event) => setNote(event.target.value)}
              />
              <div className={styles.composeActions}>
                <button className={styles.primaryButton} type="submit" disabled={!canSaveNote || !note.trim()}>Save note</button>
                {note.trim() && <span className={styles.hint}>Unsaved note</span>}
              </div>
            </form>
            <CommandFeedback submission={journal.submission} retry={journal.retry} waiting={savingNote} />
            <h3>Saved notes</h3>
            {view.memory.length ? (
              <ul className={styles.notes}>
                {view.memory.map((entry, index) => <li key={index}>{entry}</li>)}
              </ul>
            ) : <p className={styles.hint}>No notes yet.</p>}
          </aside>
        )}
      </div>
    </main>
  );
}

function Transcript({ view, latestOutcomeId, deliveredTurn }: {
  view: PlayerSnapshot | null;
  latestOutcomeId: string | null;
  deliveredTurn: { submission: Submission; outcomeId: string } | null;
}) {
  const scroll = useRef<HTMLDivElement>(null);
  const outcome = useRef<HTMLLIElement>(null);
  const following = useRef(true);
  const opened = useRef(false);
  const revealed = useRef<Submission | null>(null);
  const [away, setAway] = useState(false);
  const transcript = view?.transcript;
  const paused = view?.floor === "paused";
  const deliveredSubmission = deliveredTurn?.submission;
  const outcomeId = deliveredTurn?.outcomeId ?? latestOutcomeId;

  const jumpToLatest = () => {
    following.current = true;
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  };

  useLayoutEffect(() => {
    const box = scroll.current;
    if (!box) return;
    // Reserving space for artwork, playback notices or a resized composer
    // must not hide the latest lines while the player is following them.
    const size = new ResizeObserver(() => {
      if (following.current) box.scrollTop = box.scrollHeight;
    });
    size.observe(box);
    return () => size.disconnect();
  }, []);

  useLayoutEffect(() => {
    if (!transcript) return;
    const openingPaused = !opened.current && paused;
    opened.current = true;
    const ownResult = deliveredSubmission && deliveredSubmission !== revealed.current;
    if (ownResult) revealed.current = deliveredSubmission;
    if (ownResult || openingPaused) {
      jumpToLatest();
      // The composer can be in view while the transcript is above the viewport.
      outcome.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else if (following.current) {
      jumpToLatest();
    }
  }, [transcript, paused, deliveredSubmission, outcomeId]);

  return (
    <section className={styles.transcript} aria-labelledby="transcript-heading">
      <div className={styles.chapter}>
        <h2 id="transcript-heading">Scene transcript</h2>
        <button type="button" className={styles.quietButton} onClick={jumpToLatest} disabled={!away}>Jump to latest</button>
      </div>
      <div
        className={styles.storyScroll}
        ref={scroll}
        tabIndex={0}
        role="group"
        aria-label="Transcript entries"
        onScroll={(event) => {
          const { scrollHeight, clientHeight, scrollTop } = event.currentTarget;
          const nearEnd = scrollHeight - clientHeight - scrollTop < 36;
          following.current = nearEnd;
          setAway(!nearEnd);
        }}
      >
        {transcript?.length ? (
          <ol className={styles.story} role="list">
            {transcript.map((entry) => (
              <li key={entry.id} ref={entry.id === outcomeId ? outcome : undefined}>
                <TranscriptEntry entry={entry} />
              </li>
            ))}
          </ol>
        ) : <p className={styles.intro}>{view ? "No entries yet." : "Loading transcript…"}</p>}
      </div>
    </section>
  );
}

function TranscriptEntry({ entry }: { entry: PlayerDelivery }) {
  if (isPlayerAuthored(entry)) {
    const label = entry.kind === "say" ? entry.speaker : entry.kind === "perform_action" ? "Action" : "Ask GM · Private";
    return (
      <>
        <p className={styles.playerEntryLabel}>{label}</p>
        <p className={styles.playerEntryText}>{entry.text}</p>
      </>
    );
  }
  return (
    <>
      <p className={styles.entryLabel}>{deliveryLabels[entry.kind]}</p>
      <StoryText>{entry.text}</StoryText>
    </>
  );
}

function StoryText({ children }: { children: string }) {
  return <div className={styles.prose}><ReactMarkdown disallowedElements={["img"]}>{children}</ReactMarkdown></div>;
}

function PlayerRules({ rules }: { rules: NonNullable<PlayerSnapshot["rules"]> }) {
  return (
    <details className={styles.characterDetails}>
      <summary>Rules</summary>
      <div className={styles.rules}>
        <StoryText>{rules.introduction}</StoryText>
        {rules.references.map(({ id, text }) => (
          <section key={id}>
            <h3>{id.replace(/[-_]/g, " ")}</h3>
            <StoryText>{text}</StoryText>
          </section>
        ))}
      </div>
    </details>
  );
}

function CheckControls({ check, offer, disabled, choose }: {
  check: { id: string; difficulty?: number };
  offer?: PlayerDelivery;
  disabled: boolean;
  choose: (intent: PlayerIntent) => void;
}) {
  const [negotiating, setNegotiating] = useState(false);
  const [terms, setTerms] = useState("");
  const propose = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!disabled && terms.trim()) choose({ kind: "check_response", id: check.id, choice: "negotiate", text: terms.trim() });
  };

  return (
    <section className={styles.check} aria-label="Proposed check">
      <h3>Proposed check</h3>
      {offer && <StoryText>{offer.text}</StoryText>}
      {check.difficulty !== undefined && <p>Difficulty: {check.difficulty}</p>}
      <p className={styles.hint}>Review the stakes. There is no roll unless you accept.</p>
      <div className={styles.composeActions}>
        <button className={styles.primaryButton} type="button" disabled={disabled} onClick={() => choose({ kind: "check_response", id: check.id, choice: "accept" })}>
          Accept check
        </button>
        <button className={styles.quietButton} type="button" disabled={disabled} onClick={() => choose({ kind: "check_response", id: check.id, choice: "decline" })}>
          Decline
        </button>
        <button className={styles.quietButton} type="button" aria-expanded={negotiating} onClick={() => setNegotiating(!negotiating)}>
          Negotiate
        </button>
      </div>
      {negotiating && (
        <form onSubmit={propose}>
          <label htmlFor="check-terms">What would you change?</label>
          <textarea id="check-terms" rows={2} maxLength={4_000} value={terms} onChange={(event) => setTerms(event.target.value)} />
          <button className={styles.quietButton} type="submit" disabled={disabled || !terms.trim()}>Send proposal</button>
        </form>
      )}
    </section>
  );
}

function CommandFeedback({ submission, retry, waiting }: {
  submission: Submission | null;
  retry: () => void;
  waiting?: boolean;
}) {
  let message = "";
  if (submission?.status === "sending") message = "Sending request…";
  if (submission?.status === "rejected") message = submission.message;
  if (submission?.status === "uncertain") message = "The Table did not confirm receipt. Retry the same request to check without sending it twice.";
  if (submission?.status === "accepted") {
    switch (submission.intent.kind) {
      case "pause":
      case "resume":
        break;
      case "skip_narration":
        message = "GM response requested. It will appear in the transcript.";
        break;
      case "remember":
        message = waiting ? "Note accepted. Updating your journal…" : "Note saved.";
        break;
      default:
        message = "Request accepted.";
    }
  }
  return (
    <div className={styles.feedback}>
      <p role="status">{message}</p>
      {submission?.status === "uncertain" && <button className={styles.quietButton} type="button" onClick={retry}>Retry request</button>}
    </div>
  );
}

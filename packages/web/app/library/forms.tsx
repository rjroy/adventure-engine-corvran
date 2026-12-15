"use client";

import type { LibraryAdventure, LibraryDraft, LibraryLegacy, LibrarySystem } from "@corvran/shared";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { artStatus } from "./artwork";
import styles from "./library.module.css";

type ArtSettings = { artStyle: string; artEnabled: boolean };
type Details = ArtSettings & { title: string; character: string };
export type Review = Details & { sheet: string; world: string };
export type ImportDetails = Details & { system: string };

export function fromDraft(draft: LibraryDraft): Review {
  return {
    title: draft.title, character: draft.character, sheet: draft.sheet, world: draft.world,
    artStyle: draft.artStyle, artEnabled: false,
  };
}

function ArtFields({ value, update }: { value: ArtSettings; update(changes: Partial<ArtSettings>): void }) {
  const hint = useId();
  return (
    <div className={styles.artFields}>
      <label className={styles.check}>
        <input type="checkbox" aria-describedby={hint} checked={value.artEnabled}
          onChange={(event) => update({ artEnabled: event.target.checked })} />
        <span>Generate scene artwork</span>
      </label>
      <p id={hint} className={styles.hint}>
        Optional. Illustrations run in the background using the Codex CLI with ChatGPT login.
        This uses your ChatGPT subscription allowance. No separate API key or access token is needed.
      </p>
      {value.artEnabled && (
        <label className={styles.field}>
          Art style <span className={styles.hint}>(optional)</span>
          <input
            type="text"
            aria-label="Art style"
            value={value.artStyle}
            onChange={(event) => update({ artStyle: event.target.value })}
            maxLength={240}
            placeholder="For example, charcoal with indigo washes"
          />
        </label>
      )}
    </div>
  );
}

function IdentityFields({ value, update }: { value: Details; update(changes: Partial<Details>): void }) {
  return (
    <div className={styles.fieldPair}>
      <label className={styles.field}>
        Adventure title
        <input required maxLength={120} value={value.title} onChange={(event) => update({ title: event.target.value })} />
      </label>
      <label className={styles.field}>
        Character name
        <input required maxLength={120} value={value.character} onChange={(event) => update({ character: event.target.value })} />
      </label>
    </div>
  );
}

export function SystemPicker({ systems, busy, onChoose }: {
  systems: LibrarySystem[];
  busy: boolean;
  onChoose(id: string): void;
}) {
  return systems.length ? (
    <ul className={styles.systems}>
      {systems.map((system) => (
        <li key={system.id}>
          <button
            type="button"
            aria-labelledby={`system-name-${system.id}`}
            aria-describedby={`system-description-${system.id}`}
            disabled={busy}
            onClick={() => onChoose(system.id)}
          >
            <span id={`system-name-${system.id}`} className={styles.systemName}>{system.name}</span>
            <span id={`system-description-${system.id}`}>{system.description}</span>
          </button>
        </li>
      ))}
    </ul>
  ) : <p className={styles.notice}>No game systems are available. Check your installation before starting an adventure.</p>;
}

export function Conversation({ draft, busy, message, onMessage, onSend, onReview, onDiscard }: {
  draft: LibraryDraft;
  busy: boolean;
  message: string;
  onMessage(message: string): void;
  onSend(): void;
  onReview(): void;
  onDiscard(): void;
}) {
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const log = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const node = log.current;
    if (node) node.scrollTop = node.scrollHeight;
  }, [draft.messages.length]);

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!busy && !full && message.trim()) onSend();
  }

  const full = draft.messages.length >= 200;
  const ready = [draft.character, draft.sheet, draft.world].every((part) => part.trim().length > 0);
  const reviewFirst = ready || full;
  const review = (
    <button key="review" type="button" className={reviewFirst ? styles.primary : styles.button} disabled={busy} onClick={onReview}>
      Review draft
    </button>
  );
  const send = !full && (
    <button key="send" type="submit" className={ready ? styles.button : styles.primary} disabled={busy || !message.trim()}>
      Send
    </button>
  );
  return (
    <div className={styles.conversation}>
      {draft.messages.length > 0 ? (
        <div ref={log} tabIndex={0} role="log" aria-label="Session Zero conversation" className={styles.log}>
          <ol>
            {draft.messages.map(({ role, text }, index) => (
              <li key={index} data-speaker={role}>
                <span className={styles.speaker}>{role === "user" ? "You" : "Game Master"}</span>
                <p>{text}</p>
              </li>
            ))}
          </ol>
        </div>
      ) : (
        <p className={styles.prompt}>Who would you like to play, and what sort of trouble might find them? A line or two is enough to begin.</p>
      )}
      <form className={styles.compose} onSubmit={submit}>
        {full ? (
          <p className={styles.hint}>This conversation is full.{!ready && " Select Review draft to finish or make changes."}</p>
        ) : <label className={styles.field}>
          Message
          <textarea
            rows={3} maxLength={1600} disabled={busy} value={message}
            onChange={(event) => onMessage(event.target.value)}
          />
        </label>}
        <div>
          <div role="status">
            {ready && <div className={styles.notice}>
              <p><strong>Ready to review</strong></p>
              <p>Finish or edit your draft before creating the adventure.{!full && " You can also keep chatting."}</p>
            </div>}
          </div>
          <div className={styles.actions}>
            {reviewFirst ? [review, send] : [send, review]}
          </div>
        </div>
      </form>
      {confirmDiscard ? (
        <div className={styles.discard} role="group" aria-label="Confirm discard">
          <p>This will delete the conversation and its suggestions.</p>
          <div className={styles.actions}>
            <button type="button" className={styles.button} disabled={busy} onClick={() => setConfirmDiscard(false)}>Keep draft</button>
            <button type="button" className={styles.dangerButton} disabled={busy} onClick={onDiscard}>Discard draft</button>
          </div>
        </div>
      ) : (
        <button type="button" className={styles.textButton} disabled={busy} onClick={() => setConfirmDiscard(true)}>
          Discard draft
        </button>
      )}
    </div>
  );
}

function submitForm<T extends Details>(
  event: FormEvent<HTMLFormElement>, value: T, submit: (value: T) => void,
) {
  event.preventDefault();
  const title = value.title.trim();
  const character = value.character.trim();
  if (title && character) submit({ ...value, title, character, artStyle: value.artStyle.trim() });
}

export function ReviewForm({ value, update, busy, feedback, onSubmit, onChat }: {
  value: Review;
  update(changes: Partial<Review>): void;
  busy: boolean;
  feedback: ReactNode;
  onSubmit(value: Review): void;
  onChat(): void;
}) {
  const complete = value.title.trim() && value.character.trim() && value.sheet.trim() && value.world.trim();
  return (
    <form onSubmit={(event) => {
      if (busy || !complete) return event.preventDefault();
      submitForm(event, value, onSubmit);
    }}>
      <fieldset className={`${styles.fields} ${styles.reviewFields}`} disabled={busy}>
        <IdentityFields value={value} update={update} />
        <div className={styles.fieldPair}>
          <label className={styles.field}>
            Character sheet
            <textarea required rows={3} maxLength={16000} value={value.sheet} onChange={(event) => update({ sheet: event.target.value })} />
          </label>
          <label className={styles.field}>
            World
            <textarea required rows={3} maxLength={16000} value={value.world} onChange={(event) => update({ world: event.target.value })} />
          </label>
        </div>
        <ArtFields value={value} update={update} />
        {feedback}
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={!complete}>Create adventure</button>
          <button type="button" className={styles.button} onClick={onChat}>Back to conversation</button>
        </div>
      </fieldset>
    </form>
  );
}

export function ImportForm({ source, systems, busy, onSubmit }: {
  source: LibraryLegacy;
  systems: LibrarySystem[];
  busy: boolean;
  onSubmit(value: ImportDetails): void;
}) {
  const [value, setValue] = useState<ImportDetails>(() => ({
    title: source.title, character: source.character, artStyle: "", artEnabled: false,
    system: systems.find(({ id }) => id === source.system)?.id ?? "",
  }));
  function update(fields: Partial<ImportDetails>) {
    setValue((previous) => ({ ...previous, ...fields }));
  }
  return (
    <form onSubmit={(event) => {
      if (busy || !value.system) return event.preventDefault();
      submitForm(event, value, onSubmit);
    }}>
      <fieldset className={styles.fields} disabled={busy}>
        <IdentityFields value={value} update={update} />
        <label className={styles.field}>
          Game system
          <select required value={value.system} onChange={(event) => update({ system: event.target.value })}>
            <option value="" disabled>Choose a system</option>
            {systems.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </select>
        </label>
        <p>
          Supported play history and scene archives are available to the Game Master. Only the linked player character’s
          journal is copied, as private player notes. Journals aren’t sent for migration.
        </p>
        <p>
          Every import requires OpenCode to be running and signed in with an active subscription so the Table can check
          the model’s limits. Only if the save is too large to import directly does the Table send eligible world,
          character, and history files through OpenCode to your subscription provider to summarize them.
          This is separate from optional artwork.
        </p>
        <ArtFields value={value} update={update} />
        <div className={styles.actions}>
          <button type="submit" className={styles.primary} disabled={!value.system || !value.title.trim() || !value.character.trim()}>
            Import copy
          </button>
        </div>
      </fieldset>
    </form>
  );
}

export function ArtworkForm({ adventure, busy, onSubmit }: {
  adventure: LibraryAdventure;
  busy: boolean;
  onSubmit(value: ArtSettings): void;
}) {
  const [value, setValue] = useState<ArtSettings>(() => ({
    artEnabled: adventure.art.enabled, artStyle: adventure.artStyle,
  }));
  function update(fields: Partial<ArtSettings>) {
    setValue((previous) => ({ ...previous, ...fields }));
  }
  return (
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!busy) onSubmit({ ...value, artStyle: value.artStyle.trim() });
    }}>
      <fieldset className={styles.fields} disabled={busy}>
        <p role="status">{artStatus[adventure.art.status]}</p>
        {adventure.art.status === "failed" && value.artEnabled && (
          <p className={styles.hint}>Change the style and save to request a new illustration.</p>
        )}
        <ArtFields value={value} update={update} />
        <div className={styles.actions}>
          <button type="submit" className={styles.primary}>Save artwork settings</button>
        </div>
      </fieldset>
    </form>
  );
}

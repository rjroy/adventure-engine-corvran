---
title: "Building the Table: a daemon-first replacement for Corvran"
date: 2026-12-12
status: draft
tags: [implementation-plan, table, opencode, character-agency]
modules: [backend, shared, web]
related:
  - .lore/work/intents/the-table.md
  - .lore/work/brainstorm/the-table.md
  - .lore/vision.md
---

# Building the Table: a daemon-first replacement for Corvran

**First playable outcome:** A human playing Kael can whisper to Miriam, leave, restart the daemon, and encounter the consequences of Caldris misunderstanding what he saw. Nobody had to write a conspiracy into the campaign or disclose Caldris's suspicion to the GM. Play this scene before investing in adventure creation, a campaign importer, or visual polish.

## Replacement boundary

The latest direction removes the earlier requirement to preserve the single-GM application. Build one replacement, not a second runtime behind a permanent compatibility switch. Keep the Bun workspace, TypeScript, Hono, React/Next.js, and useful test infrastructure because they fit. No API, prompt, file layout, Pi dependency, or UI flow gets grandfathered in.

Use a fresh data root for Table adventures. Do not delete, convert, or load old saves, campaign notes, art, or lore as part of the rewrite. Identify unsupported formats clearly. Preserve a known runnable Git revision and document how to use the original version with original saves. Source replacement does not authorize deleting user data. No migration or feature parity promise.

**RPG system plugins are required.** Keep `plugins/` as authored game material. The plugin contract and instructions can change. Use `plugins/apocrypha-system/` as the first full port. Retain d20 and Daggerheart for subsequent ports and separate reusable material in `plugins/corvran/` from old single-GM instructions. Preserve attribution and licenses.

## Architecture and ownership

```text
Browser: Next.js / React  ->  Hono commands + player event stream
                                      |
                      Bun daemon: one writer per adventure
                      Table scheduler, role tools, delivery
                         |                         |
             Markdown + private journal      Agent runtime adapter
                                             embedded OpenCode SDK
```

- `packages/backend/src/table/`: plain TypeScript participants, mailboxes, floor, consequences, and recovery. No SDK, HTTP, or React types. One local human and one active adventure writer initially. A role is a grant of capabilities, not whatever a prompt claims.
- `packages/backend/src/agents/`: role instructions, context assembly, and an adapter that runs one bounded activation. Scripted agents and OpenCode use the same tool handlers. The SDK manages model sessions; Corvran owns durable identity and game state.
- `packages/backend/src/storage/` and `routes/`: scoped reads, reliable commits, human commands, and event replay. Bind locally. The browser never receives provider credentials, raw SDK events, agent records, or a general-purpose filesystem API.
- `packages/shared/`: only versioned browser-safe command, receipt, snapshot, and event schemas. Keep private types server-side. `packages/web/`: render the human view and submit intent. Next may proxy transport, never orchestrate a turn.

## How a turn works

1. Accept a human command with an idempotency key and expected scene revision. Bind the human from the current game, not a caller-supplied role. Persist before acknowledging. Separate `ask_gm`, `say`, `perform_action`, `request_character_change`, private notes/recall, and `wait`. A question is not an action.
2. Deliver only to the intended recipient. The GM determines consequences and sends observations to specific participants. Delivery does not force a response. A scene roster helps the GM; it does not determine perception. An unread observation remains available when that character next wakes.
3. Start with a GM-managed floor. The GM can invite one character at a time, then return to the human. A character may consult private memory, communicate one outward intent, or yield. An outward call enqueues a request and ends the activation. A later private reply resumes that participant by request ID. Never block a GM call waiting for an NPC that needs the GM to answer it. Invalidate stale invitations when circumstances change.
4. Bound activations, tool calls, elapsed time, and token use per exchange. On exhaustion, pause with a resumable state and a human-readable reason; do not invent a decision. Accept pause independently of the model call. At each activation boundary honor a durable human pause before queued work. After one invited character's exchange, offer the human Act or Continue before another invitation. Preserve pending questions and addressed replies across pauses and restarts; recheck invitations against the new scene before resuming. No autonomous background play or parallel NPC races in the first release.
5. Commit the GM's consequential changes, any recorded roll, recipient deliveries, and next runnable work together before presenting results. Narration consumes a committed human-facing delivery, never the GM conversation. Send the final account to the human and GM, not the rest of the cast.

## Build order

### 0. Prove the agent boundary before removing Pi

In an isolated fixture, test the local Bun 1.4.3 with matching `@opencode/sdk` and `@opencode/plugin` 2.5.1 (registry candidates, not verified compatibility). Pin the working set. Use the [embedded SDK](https://opencode.ai/docs/build/sdk) and [server plugins](https://opencode.ai/docs/build/plugins/server), not the user's shared coding service. Own and close the host. Use independent root sessions, never parent/child notifications for routing. Start from an empty working location outside the checkout and campaign. Do not assume that a fresh session suppresses inherited configuration.

Run two characters and a GM with different private canaries. Bind each tool call to a daemon-issued activation, session, adventure, and participant. Expose only that role's tools; reject stale, forged, and duplicate calls at dispatch. Demonstrate one question, a yield, private reply, cancellation, and rehydration in a fresh session. Capture final provider input and effective tool definitions using a test provider. Check inherited prompts, extensions, MCP, skills, file/shell access, delegation, session lookup, cross-session events, and retained SDK data. No provider secrets or private text in ordinary logs.

**Decision gate:** prove isolation, controlled stopping, and usable context limits on the pinned versions. If embedding inherits unsafe process settings, try the same SDK in a dedicated isolated worker with a clean configuration and storage root. If that still fails, report the concrete blocker before changing runtime or weakening privacy. No broad rewrite depends on an unverified SDK assumption.

### 1. Play the library with no browser or paid model

Create a small, test-owned adventure with Kael, Miriam, Caldris, and a silent guard. Implement the scheduler and role tools in memory. Give the GM scoped world/character operations, answers, targeted observations, invitations, adjudication, character creation/change, and handoff. Keep game rules in adventure material. Scripted participants drive the actual handlers, not a mock transcript.

Inspect each inbox: Miriam sees a smile, Kael hears a whisper, Caldris sees an exchange, the guard receives nothing. Only Caldris records a mistaken belief. Test a private follow-up, a refused action, a stale invitation, an attempted cross-character read, and a loop that hits its budget. Prove a human and AI controller can issue the same character command. This trace becomes the regression fixture for later stages.

Then try “Tomas is still alive.” Queue competing responses, pause during Miriam's private question, and let Kael intervene before Caldris can interrupt. Verify no reply is lost or redirected. Repeat with a restart in stage 2. Once the SDK probe passes, play one in-memory exchange with the actual adapter to challenge the pacing and tool protocol before building storage.

### 1a. Make the game system selectable

Define a Corvran system package independently of OpenCode's runtime plugins. The daemon resolves an adventure's selected system by stable ID, validates its manifest and reference paths, and supplies a small role-specific introduction plus on-demand rules and templates. A package can request supported capabilities such as dice, never grant itself tools or filesystem access. Explicit freeform play works without a package. Missing, incompatible, or ambiguous selections fail clearly rather than silently switching rules.

Port Apocrypha's `bootstrap.md`, rules, player, combat, and adversary skills and references. Replace `mcp__corvran__roll_dice` and single-GM assumptions. Give human and AI characters the same player-facing rules; keep GM guidance and adversary notes out of character and Narrator contexts. Keep keyword interpretation, Hope/Fear, advancement, and stakes in Apocrypha, not in Table scheduling or web code.

Run the same fixture in freeform and Apocrypha. For an Apocrypha check, the GM announces stakes and difficulty, the player can negotiate or decline before any roll, and acceptance produces one recorded pair of labeled dice. Resume during negotiation and after the roll in stage 2. Verify no rules bleed between adventures. Exercise player advancement and GM reference retrieval with the real adapter in stage 3.

### 2. Make consequences survive a restart

Start with the intent's Markdown ownership layout: adventure and roster, world and GM notes, character sheets shared with the GM, private journals and memories, and per-human narration. Resolve paths from stable IDs, never model-selected paths. Reject traversal and symlink escapes. Keep game meaning in owner-editable Markdown.

Acquire an OS-held exclusive lock for the canonical adventure directory before recovery or mutation. Refuse a second writer. Give the new daemon its own protected Unix socket and guard startup before removing a stale socket; do not copy the unconditional unlink in `packages/backend/src/index.ts`. Test two processes, refusal without disturbing the first, then takeover after process death.

Use a daemon-private per-adventure transaction journal (proposed: Bun SQLite for operational records only) for command keys, request IDs, pending work, commit receipts, and recipient outboxes. Stage Markdown changes with before/after hashes and durable recovery data. Persist the decision before applying atomic file replacements. Finish or reconcile incomplete writes before publishing or accepting more work. A hash matching neither version pauses for owner reconciliation; never overwrite an intervening edit. Finished transactions must not replay old content over later edits. Treat the journal as sensitive, never as shared model history.

For systems with dice, assign each requested roll a durable Table operation ID under the pending adjudication, independent of SDK session or tool-call IDs. Record the result before returning it to the GM. Resume the pending adjudication with that receipt, not a new roll. Only a distinct new request draws again. Kill immediately after returning a roll but before adjudication; verify one draw with injected randomness.

Also kill and reopen at decision, partial file application, publication, and post-commit/pre-narration boundaries. Retry the same command and reconnect twice: one effect, one recorded outcome, no duplicated dialogue. A failed pre-commit activation can be retried from its last safe point. Reopen after an owner edit and confirm the next context reflects it.

### 3. Run the actual cast

Connect the proven adapter to the durable Table. Start with fresh bounded sessions reconstructed from each participant's own records, recent authorized exchanges, and pending question. Never depend on a live session or replay global history. Use role-specific prompts, trusted system references, and explicit scoped tools instead of granting even the GM unrestricted filesystem access. Validate shape, identity, revision, and permissions in code; leave judgments of perception and meaning to the GM.

Force a small context budget. Before dropping history, let each character update private memories in its own voice, with source and uncertainty intact. Summarize GM continuity and presentation separately. Keep the old context until the replacement is safely saved. Test dormancy, restart, corrected records, and failed compaction. Exercise one character-requested and one GM-initiated change under the same game rules. Contrast upbringing with a binding oath without hard-coding either.

Run the library against a controlled provider and then an explicitly configured live model. The live run evaluates plausibility, player agency, and surprising decisions, not exact wording. Record elapsed time, call counts, token use, and time to first useful response by role. Structural privacy is testable; whether the GM accidentally implied a secret needs play review.

**Required integration evidence:** carry the controlled-provider trace through the real SDK and storage. Caldris records his suspicion privately, the daemon exits, and a fresh Caldris session uses that record to attempt to follow Kael. Require the provider fixture to see the restored memory before it issues the attempt. Inspect the GM's actual input: the attempt arrives, the private reason does not. Adjudicate it and verify the human sees only the resulting observation. Preserve this as one continuous restart test, not separate demonstrations.

### 4. Ship the smallest playable web path

Expose a game snapshot, command submission, and a reconnectable human-only SSE feed with per-recipient cursors. Acknowledge submissions separately from outcomes. Rebuild the page from snapshot plus later events. A browser disconnect only detaches the viewer. No direct SDK streaming, generic tool results, private file browser, hidden roster, or raw error messages.

From the first browser test use a separate Hono entry point and dedicated Next routes with an explicit method/path allowlist, local origin checks, and sanitized errors. Never point `packages/web/app/api/daemon/[...path]` at the Table socket. Verify legacy file/history endpoints cannot access the new data root and errors never expose paths or private content.

Start with a prebuilt scenario, transcript, text composer with explicit Ask/Say/Act modes, Wait, private journal, character changes, and pause/resume. Show who has the floor, pending work, and recoverable errors without exposing hidden actors. Direct controls avoid a second model interpreting human intent. Defer an assistant until its interpretation can be inspected.

Drive the scene through a real browser with a scripted daemon: submit, refresh mid-turn, reconnect, and resume after process restart. Check both the visible transcript and network payloads for private canaries. Confirm keyboard operation, readable errors, and that “Could I take it?” never takes the letter.

### 5. Add the optional performance layer

Compare direct GM delivery to an optional Narrator on the same committed scene. Give it human-visible material, its own continuity, and `ask_gm` for clarification only. Preserve dialogue and player agency. Bypass it for factual answers. Buffer a complete account for the first version; publish once, then make it available to the GM before the next action. Failed narration can be retried or skipped in favor of the original delivery, never rerunning adjudication.

Play the clock example: the human examines a decorative clock introduced by narration; the GM knows about it. A consequential clue requires consultation. Compare enjoyment, pacing, and responsiveness with narration off and on before making it a default.

### 6. Cut over and remove obsolete machinery

Require the continuous Caldris restart test, direct live play, browser recovery, and a playable Apocrypha check alongside freeform play before switching defaults. Point root scripts and CI at the replacement. Remove Pi dependencies, single-GM runner, all-seeing prompt assembly, broad file/tool streams, legacy compaction, and obsolete web routes with their callers. Inventory tests by behavior before removal: retain useful dice, confinement, delivery, and reconnect coverage; replace assumptions about one shared transcript. Retain unported system packages but advertise only verified systems. Document setup, system authoring, data roots, recovery, and unsupported legacy saves. Keep the optional Narrator off the critical path.

Run a clean frozen install, `bun run lint`, `bun run typecheck`, `bun test`, and `bun run build`, plus a production-mode browser smoke from a new data directory. Verify original adventures remain byte-for-byte unchanged. Review privacy at model, storage, and browser boundaries and the interrupted-turn traces before switching defaults.

## Sequencing and limits

The SDK probe and scripted Table can proceed independently with an agreed activation contract. Persistence follows the scripted trace; live play needs both persistence and the SDK gate. Web work can use the scripted daemon as soon as snapshots and delivery are stable. Cutover requires direct live play and browser recovery, not narration. Keep one writer per package during integration.

Defer general import, multiplayer, autonomous off-screen play, concurrent interruptions, a universal rules engine, mood generation, and characterization of every background extra. Revisit scheduling first if characters feel passive or the human spends too long watching the cast talk. Do not compensate for poor play by adding more agents by default.

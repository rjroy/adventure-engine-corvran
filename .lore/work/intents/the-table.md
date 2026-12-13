---
title: "The Table: Independent Participants in a Shared Fiction"
date: 2026-12-12
status: draft
tags: [collaborative-storytelling, character-agency, perspective, memory, narration]
related:
  - .lore/work/brainstorm/the-table.md
  - .lore/work/intents/world-engine-perspective-agents.md
  - .lore/vision.md
  - .lore/work/intents/adventure-file-structure.md
  - .lore/work/intents/rpg-system-plugin.md
  - .lore/work/retros/2026-05-pi-agent-migration.md
---

# The Table: Independent Participants in a Shared Fiction

**Miriam can suspect Kael is lying, tell nobody, and act on that suspicion weeks later. The GM can be as surprised as Kael.** Corvran should make that possible without requiring the GM to invent Miriam's suspicion, approve it, or remember it for her.

This specification replaces [World Engine and Perspective Agents](world-engine-perspective-agents.md). It clarifies the original intent: give characters independent agency in a shared story. Limiting what they know is one means to that end. The earlier proposal gave the GM access to their private assessments and authority over their beliefs. Those responsibilities belong to the characters themselves.

## The people at the table

**The Game Master** runs the world. The GM establishes circumstances, applies the adventure's rules, adjudicates attempts, and tells each participant what they experience. The GM can introduce characters, invite responses, advance time, and initiate character changes. The GM knows what characters communicate, not everything they think.

**A character** decides what to believe, ask, say, attempt, or keep private. A human and an AI controlling different characters have the same means of participating. A companion, a recurring antagonist, and the human's protagonist need no different kinds of agency. An AI character can disagree with the GM's expectations without malfunctioning.

**The optional Narrator** presents the human's experience. It has no independent authority over outcomes and no privileged view of the world. Play must also work with direct GM responses.

**The Table** is the software connecting them. It maintains identities, delivers communications, keeps private records separate, and suspends and resumes participation. It does not decide what counts as evidence, who can hear through a wall, or which rule would make a scene more fun.

## How a character participates

The character's conversation is private. A tool call communicates only what that interaction calls for. These names describe capabilities, not final API signatures.

| Character interaction | What crosses the boundary |
|---|---|
| `ask_gm(question)` | The GM gets the question and answers the asker privately. Asking about a possibility does not attempt it. |
| `say(dialogue, delivery?)` | The GM receives the words and intended delivery. Addressing Kael does not guarantee that only Kael hears. |
| `perform_action(attempt)` | The GM receives an attempt, resolves it, and communicates the consequences separately to those affected. |
| `request_character_change(change, reason)` | The GM receives the requested change and whatever explanation the character supplies, not access to the journal behind it. |
| `remember` / `recall` | The character updates or consults private records. No message goes to the GM. |
| `wait()` | The character yields the floor without having to say or do anything in the fiction. |

The GM needs corresponding ways to answer questions, resolve actions, inform one or several participants, invite a response, create or change a character, and advance a scene. Participants interact with one another through the fiction. There is no automatic broadcast of dialogue or shared transcript of everyone's inputs.

The human may use explicit controls or speak naturally through an assistant. Either way, the human owns their words, decisions, and actions. An assistant can ask for clarification. It cannot turn “Could I take the letter?” into taking it.

### A scene that distinguishes the roles

Kael tells the GM, “I smile at Miriam, but I'm terrified of what the Lexicon told me. I don't want her to know.”

1. With no other established cues, the GM tells Miriam, “Kael smiles at you.” No invented hesitation or mention of what Kael didn't say.
2. Miriam remembers that Kael avoided her questions yesterday. She asks whether he looks injured. The GM answers her privately. Nobody else learns she asked.
3. Miriam whispers, “We need to leave.” Kael hears the words. Caldris sees them speaking but hears nothing. The guard notices neither.
4. Caldris privately concludes that the two are conspiring. He lets them go. His mistaken belief is neither a world fact nor a proposed edit for the GM to review.
5. After play resumes another day, Caldris acts on that belief. The GM adjudicates what he attempts without needing to know why.

Different circumstances could justify entirely different observations. The GM could decide that Miriam recognizes a tell or call for a roll. The Table guarantees private delivery, not perfect judgment about what the GM puts in a message. A second referee is not required.

## Character growth and game rules

Both the character and the GM can initiate a change to the established character record. **The same game rules govern either direction.** The GM adjudicates the change and communicates what changed, what didn't, or what it would take. Ordinary opinions and suspicions need no approval.

“Above all else, Miriam is loyal to the Custodians” has different implications under *Training and upbringing* and *Divine decree*. Experience might change the first. Breaking the second might take an entire adventure. Miriam can privately resent either obligation.

The adventure and its game system supply the meaning of those origins, the GM's discretion, and any procedures for resolving the change. Corvran supplies communication and persistence. A freeform story needs neither a compulsory character schema nor a built-in progression system. The measure of a ruling is how it serves play under the chosen rules.

## What persists, and who can see it

Each participant has a stable identity independent of a running model session. An AI character can sleep through twenty sessions without acquiring twenty sessions of knowledge. On return, it gets its own records and experiences, including any off-screen developments the GM communicates to it.

The ownership boundaries below matter more than the proposed filenames. Preserve readable, editable Markdown for game-meaningful state. Keep technical records for resuming conversations and delivery separate from the fiction.

| Adventure material | Ownership during play |
|---|---|
| `adventure.md`, participant roster | The Table associates identities, roles, controllers, and the selected game system. A roster entry does not reveal a character's existence to others. |
| `world/`, `gm/` | The GM maintains world facts, unresolved questions, plans, and private continuity. Others learn through play. |
| `characters/<id>/character.md` | The character and GM can read established traits, origins, capabilities, and changes. The GM records adjudicated changes. |
| `characters/<id>/journal.md`, `memories/` | Only that character reads and writes personal interpretations, intentions, and recollections. |
| `narrator/<human-id>/` | Style, continuity, and the account presented to that human. No access to other perspectives or the human's private journal. |
| Private conversations and `table/` runtime records | The Table restores each conversation separately and tracks pending interactions. Its records are not a shared source of character knowledge. |

The human owner can inspect and correct files on disk. That does not give an in-game participant unrestricted access. The next session must honor corrections rather than silently restoring stale copies.

When context fills, preserve what matters to each role. A character can reflect on whom they trust, what they were told, what they promised, and what remains uncertain. “Caldris says the council agreed” must not become “the council agreed” through summarization. The GM preserves established consequences and unresolved situations; the Narrator preserves presentation continuity. Private context must stay private through tools, summaries, model inputs, visible streams, and resume.

## Narration is part of the human experience

Human input goes to the GM without passing through the Narrator. On the return path, the Narrator is **90% formatter**: make the account readable and fun through pacing, atmosphere, voice, and emphasis. Preserve the substance of dialogue and outcomes. Never supply the human's choices or inner reactions. Straight answers can bypass narration.

The Narrator can use `ask_gm` to check a detail before presenting it. The GM answers within the human's perspective. If the Narrator adds a ticking library clock and Kael examines it, the GM says “yes, and” and plays on. If the clock stopped at the exact moment of a murder, that's a potential clue. Ask first.

The GM receives the final account the human actually saw, so later play can build on it. That doesn't make every line of prose objective truth or require cataloguing every prop. The GM remains the only referee.

## What good play looks like

Return to the library after a break. Miriam remembers her concerns. Caldris still has the wrong idea. Kael can examine the clock. The guard doesn't know a conversation took place. The player can change the course of the scene before the AI characters finish it among themselves.

The experience should also hold up as a conversation. Independent characters should produce distinctive, plausible surprises without making the human wait through needless exchanges. Compare the story, responsiveness, and cost of the same scene with and without narration. A technically isolated cast that makes play tedious misses the point.

## Boundaries and open decisions

This describes desired play, not a migration of existing adventures. Preserve the existing single-GM experience while exploring the Table. Don't treat a legacy history containing private player input as everyone's shared memory. The current backend uses Pi; the archived spec's Claude SDK requirement does not carry forward.

- **The floor:** When Kael says “I think Tomas is still alive,” Miriam wants to object, Caldris wants to interrupt, and a third character wants to slip out. Who gets invited, who can signal intent, and when do we return control to the human? Separate conversational scheduling from a particular game's initiative rules.
- **The human interface:** Direct controls, an assistant, or both? How can the human see and correct what an assistant is about to communicate?
- **Continuity:** How much history can a character deliberately recall beyond their journal? How should edits affect summaries without erasing honest differences in recollection?
- **Interrupted play:** How should the Table resume an adjudicated action if narration stops halfway through? The player should not have to repeat the action or accept a second outcome.
- **Adoption:** Which existing files can be reused, and how should an owner introduce independent characters to an ongoing adventure without giving them knowledge they never acquired?

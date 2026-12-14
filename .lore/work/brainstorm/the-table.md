---
title: "The Table: An Agent-Based Architecture for Collaborative Storytelling"
date: 2026-12-12
status: draft
tags: [collaborative-storytelling, character-agency, perspective, memory, narration]
related:
  - .lore/vision.md
  - .lore/work/brainstorm/world-engine-perspective-agents.md
  - .lore/work/intents/world-engine-perspective-agents.md
---

# The Table: An Agent-Based Architecture for Collaborative Storytelling

This is a clarification of Corvran's original intent. The earlier [brainstorm](world-engine-perspective-agents.md) and [specification](../intents/world-engine-perspective-agents.md) captured the problem of an omniscient GM, but missed part of what independent participation means.

**Miriam should be able to surprise the GM.** She can misunderstand Kael, keep her suspicions to herself, and act on them three sessions later. The GM doesn't need to invent the misunderstanding, approve it, or even know it exists.

The point of giving Miriam her own perspective is what she can do with it. As the [vision](../../vision.md) puts it, the story is the product.

## Who sits at the table?

| Role | Responsibility | Private context |
|---|---|---|
| Game Master | Run the world, administer the chosen game system, adjudicate actions, and tell each character what they experience. | World state, notes, plans, and the GM's own conversation. |
| Character | Decide what to ask, say, and attempt. Interpret experiences and develop over time. | Personal conversation, memories, motives, and beliefs. |
| Narrator (optional) | Present the human character's experience as an enjoyable story. | Previous narration, style, pacing, and continuity notes. |

The **Table** is software, not another agent. It delivers messages, keeps conversations separate, manages context and storage, and decides when to run or resume an agent according to the flow of play.

Human and AI are ways of controlling a character. Both use the same capabilities. Whether a human selects buttons, speaks naturally to an agent acting on their behalf, or uses some combination is open. An assistant must not invent a player's dialogue, decisions, or actions.

## The conversation is private. Tools are how a character participates.

Think of an agent's conversation as its private inner monologue. Only what the character explicitly communicates leaves that space. Asking the GM a question reveals the question, not the deliberation behind it. The GM has no more automatic access to Miriam's thoughts than to the human player's.

Possible tools, not a settled API:

| Character tool | What it does |
|---|---|
| `ask_gm(question)` | Ask what I perceive, know about the situation, or might be able to do. |
| `say(dialogue, delivery?)` | Speak in the fiction, possibly naming an intended listener or manner of speaking. |
| `perform_action(attempt)` | Tell the GM what I try to do. The GM determines the outcome. |
| `request_character_change(change, reason)` | Ask for a change to my established character, disclosing the reason I choose to give. |
| `remember` / `recall` | Maintain and consult my own records privately. |
| `wait()` | Yield until there's something else to respond to. |

The GM needs corresponding ways to answer privately, resolve attempts, inform individuals or groups, invite participation, introduce characters, change character records, and advance the scene. The GM also has world files and whatever references or tools the game system supplies.

### A whisper in the library

Kael tells the GM, “I smile at Miriam, but I'm terrified of what the Lexicon told me. I don't want her to know.”

The GM tells Miriam, “Kael smiles at you.” No invented hesitation, no unspoken dialogue, no mention of a voice he didn't mention.

Miriam remembers that Kael avoided her questions yesterday. She asks `ask_gm("Does he look injured?")`. The GM replies, “No visible injuries. His clothes are damp from the rain.”

Miriam quietly says to Kael, “We need to leave.” She doesn't tell the GM why.

The GM decides Kael hears her words. Caldris, in the corridor, sees them speaking but hears nothing. The guard notices neither. Caldris might act on what he saw. He might also get it completely wrong.

`say` expresses an intention, not a broadcast. A scene roster might help the GM remember who's nearby. It cannot settle who heard a whisper over thunder, read lips, or listened by magic.

## What the Table enforces, and what the GM decides

The Table can prevent Miriam from opening Kael's journal or receiving a private answer meant for Caldris. It cannot decide whether years of friendship let her see through Kael's smile. That's a judgment for the GM, informed by the game rules, the circumstances, and what makes for an interesting story.

We still trust the GM to describe observations fairly. Another agent empowered to veto those judgments would need much the same discretion as the GM. Start without a second referee.

The same distinction applies to character growth. **Either the character or the GM can initiate a change. The same game rules govern both.** The engine supplies the means to request, adjudicate, and record the change. It doesn't prescribe which traits can change.

“Above all else, Miriam is loyal to the Custodians” means something different under *Divine decree* than under *Training and upbringing*. One might require breaking an oath. The other might erode through years of experience. Miriam can privately resent the Custodians in either case. Whether that changes an established binding is a question for this particular game.

## What survives between turns?

A character can persist without a continuously running model. When something happens to Miriam, the Table resumes her with her own context. If she was absent for twenty sessions, she doesn't automatically receive twenty sessions of world history.

One possible adventure layout:

```text
adventure.md
participants.md
world/                       Shared fiction maintained by the GM
gm/
  notes.md
  conversation.jsonl
characters/<id>/
  character.md               Shared by the GM and this character
  journal.md                 Private to this character
  memories/
  conversation.jsonl
narrator/<human-id>/
  style.md
  continuity.md
  conversation.jsonl
table/                       Delivery, pending interactions, resume state
```

These are ownership boundaries during play. The human owner can still inspect and edit the adventure on disk. Keep game-meaningful records readable in Markdown. The exact format for resumable conversations and Table bookkeeping is open.

Context is finite. One idea is to treat character compaction as **reflection**. Before older exchanges leave active context, Miriam records what mattered, who told her what, what she's unsure of, promises she made, and what she intends to do next. She might write, “Caldris says the council agreed. I don't trust his account.” The GM doesn't write or approve that entry.

The GM's compaction has a different job: preserve established events, consequences, and open questions. The Narrator needs continuity of presentation. None should inherit another's private history through a shared summary or event log.

## A little theater

The human speaks to the GM. On the way back, an optional Narrator turns the GM's account into prose. Other characters receive their own observations directly from the GM. A simple rules answer can skip narration entirely.

The Narrator is **90% formatter**. Preserve what happened, the substance of dialogue, and the player's agency. Use rhythm, atmosphere, and emphasis to make the scene read well. If a detail might change the situation, `ask_gm` before introducing it.

Suppose the Narrator adds a ticking clock to the library. Kael walks over to examine it. A good GM says “yes, and” and gives him a clock to examine. The GM should receive the prose the human actually saw so that the clock is there next turn. No need to register every decorative noun as a world object.

Deciding that the clock stopped at the exact moment of a murder is another matter. Ask the GM. The Narrator isn't a second GM.

## Where to pick this up

Kael says, “I think Tomas is still alive.” Miriam wants to challenge him. Caldris wants to interrupt. A third character wants to leave unnoticed.

**How does the Table give all three a chance to act without making them take turns reacting to a scene that has already changed?**

- Does the GM invite responses, do characters signal interest, or both?
- Can a character observe without needing a model call right away? What wakes them up?
- What happens to a pending question or action when another character interrupts?
- How do we keep a lively exchange between AI characters from taking the floor away from the human?

That scene is a useful place to explore scheduling before committing to a turn protocol.

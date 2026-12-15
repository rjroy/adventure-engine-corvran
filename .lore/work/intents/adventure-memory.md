---
title: Adventure memory and agentic legacy import
date: 2026-12-14
status: draft
tags: [memory, legacy-import, retrieval, privacy, compaction]
related: [.lore/work/intents/the-table.md, .lore/work/intents/compaction-system.md]
---

# Adventure memory and agentic legacy import

An adventure can outgrow a model's context without outgrowing the game. Gothic Steam's expanded sheet and world occupy about 43 KB. The Broken Lands needs about 221 KB, including one 174 KB narrative. Raising the exchange ceiling helped the former but not the latter. Compaction should decide what is immediately present, not what survives.

## Memory during play

New and imported adventures use the same model. Working memory holds the current scene, immediate objectives, recent exchanges, compacted continuity and a small selection of relevant records. Long-term memory persists across sessions independently of that selection. A character owns their observations, promises, suspicions and beliefs, including mistaken ones. The GM maintains world knowledge: events, locations, factions, relationships, quests, secrets and source documents. A private belief is not a world fact.

Retrieval is hybrid. Surface relevant memories automatically using cues already available to the actor. Let the actor search further, inspect a specific record and revise their own notes. A character meeting an old acquaintance might be reminded of a promise, then search for its exact words. Neither the reminder nor the search should reveal what another character privately inferred about the meeting.

Provide `remember`, `search_memory`, `read_memory` and `update_memory` for private records. Provide `search_world`, `read_world` and `update_world` for the GM's world records. Characters learn hidden world information through play, not by searching the GM's notes. The Table binds tools to the adventure and actor, not to arbitrary paths or identities supplied by the model. Enforce the same boundaries before automatic selection, search, summaries and direct reads. Even the GM cannot inspect another participant's private store. Keep retrieval bounded so a large result cannot crowd out the current turn.

## Migration is an agent task

Convert legacy adventures over as many bounded passes as needed, not one session containing every document. Include available historical session transcripts and journals alongside sheets, world records and referenced narrative. Preserve the originals unchanged and retain source references so details omitted from a summary can be recovered without granting agents drive access.

Use current sheets and world records for present state when older accounts conflict. Preserve mechanical state exactly. Recover earlier events, choices, unresolved threads and relationships from history. Distinguish what happened from what each participant witnessed, heard or believed. Process private material within its owner's scope. Do not turn uncertain attribution, private asides or GM secrets into shared recollections. Flag unresolved conflicts rather than inventing a resolution.

Produce a compact GM briefing for resuming play, searchable world records and participant-specific memories where supported by evidence. The player should be able to continue from the last established situation without reading spoilers or manually shortening source files. A failed conversion must not publish a partial adventure.

Success means The Broken Lands can resume within the opening-turn budget and a detail from early in its narrative can still be found later, even when absent from the briefing. The same should hold for events accumulated during future play.

Storage format, retrieval ranking and the interface for reviewing migration uncertainties remain open.

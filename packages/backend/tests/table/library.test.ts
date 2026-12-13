import { describe, expect, test } from "bun:test";
import { openTable } from "./driver";
import { drain, type Intent, type Request } from "./contract";
import { library, openLibrary } from "./library";

describe("scripted Table in the library", () => {
  test.each(["freeform", "apocrypha"])("%s: routes only what each character perceives", async (system) => {
    let miriamTurns = 0;
    const followUps: Request[] = [];
    const miriamInput: string[] = [];
    const caldrisInput: string[] = [];
    let crossRead: boolean | undefined;
    const table = await openLibrary(openTable, {
      system,
      scripts: {
        async gm({ request, call }) {
          if (request?.intent.kind === "ask_gm") {
            followUps.push(request);
            await call({ name: "answer", request: request.id, text: library.answer });
          } else if (request?.from === "miriam" && request.intent.kind === "say") {
            await call({ name: "observe", to: "kael", text: request.intent.text });
            await call({ name: "observe", to: "caldris", text: library.exchange });
            await call({ name: "invite", character: "caldris" });
            await call({ name: "handoff" });
          } else if (request?.intent.kind === "perform_action") {
            await call({ name: "observe", to: "miriam", text: library.smile });
            await call({ name: "invite", character: "miriam" });
          }
        },
        async miriam({ inbox, call }) {
          miriamInput.push(...inbox);
          const firstTurn = miriamTurns++ === 0;
          if (firstTurn) await call({ name: "remember", text: library.miriamMemory });
          const intent: Intent = firstTurn ? { kind: "ask_gm", text: library.question }
            : { kind: "say", to: "kael", text: library.whisper };
          await call({ name: "intent", intent });
        },
        async caldris({ inbox, memory, call }) {
          caldrisInput.push(...inbox, ...memory);
          crossRead = (await call({ name: "recall", character: "miriam" })).ok;
          await call({ name: "remember", text: library.suspicion });
          await call({ name: "intent", intent: { kind: "wait" } });
        },
      },
    });

    expect((await table.submit({ kind: "perform_action", text: "Smile at Miriam." })).ok).toBe(true);
    const initialTurns = await drain(table);
    const beforeInvite = table.inspect();
    expect(beforeInvite.inboxes.kael).not.toContain(library.smile);
    expect(beforeInvite.inboxes.kael).toContain(library.whisper);
    expect(beforeInvite.inboxes.caldris).toContain(library.exchange);
    expect(initialTurns).not.toContain("caldris");
    expect(beforeInvite.floor).toBe("human");

    expect((await table.submit({ kind: "continue" })).ok).toBe(true);
    await drain(table);
    const state = table.inspect();
    expect(followUps).toHaveLength(1);
    expect(followUps[0]).toMatchObject({
      from: "miriam", intent: { kind: "ask_gm", text: library.question },
    });
    expect(miriamInput).toContain(library.smile);
    expect(miriamInput).toContain(library.answer);
    expect(caldrisInput).toContain(library.exchange);
    expect(caldrisInput).not.toContain(library.whisper);
    expect(caldrisInput).not.toContain(library.answer);
    expect(caldrisInput).not.toContain(library.miriamMemory);
    expect(crossRead).toBe(false);
    expect(state.memories).toEqual({
      kael: [], miriam: [library.miriamMemory], caldris: [library.suspicion], guard: [],
    });
    expect(state.inboxes.guard).toEqual([]);
    expect(state.inboxes.kael).not.toContain(library.answer);
    expect(state.world).toBe(library.world);
    expect(JSON.stringify(state.inboxes)).not.toContain(library.suspicion);
  });

  test("keeps a pending reply private through pause and returns the floor before Caldris", async () => {
    const resumedMiriam: string[] = [];
    let miriamTurns = 0;
    let proposedCaldris: boolean | undefined;
    const table = await openLibrary(openTable, {
      system: "freeform",
      scripts: {
        async gm({ request, call }) {
          switch (request?.intent.kind) {
            case "ask_gm":
              await call({ name: "answer", request: request.id, text: library.privateReply });
              break;
            case "perform_action":
              await call({ name: "advance_scene" });
              await call({ name: "handoff" });
              break;
            case "say":
              await call({ name: "observe", to: "miriam", text: library.announcement });
              await call({ name: "observe", to: "caldris", text: library.announcement });
              await call({ name: "invite", character: "miriam" });
              proposedCaldris = (await call({ name: "invite", character: "caldris" })).ok;
              break;
            default:
              await call({ name: "handoff" });
          }
        },
        async miriam({ inbox, call }) {
          if (miriamTurns++ === 0) {
            await call({ name: "intent", intent: { kind: "ask_gm", text: library.objection } });
          } else {
            resumedMiriam.push(...inbox);
            await call({ name: "intent", intent: { kind: "wait" } });
          }
        },
        async caldris({ call }) {
          await call({ name: "intent", intent: { kind: "say", text: library.interruption } });
        },
      },
    });

    await table.submit({ kind: "say", text: library.announcement });
    expect(await table.step()).toBe("gm");
    expect(await table.step()).toBe("miriam");
    // A competing invitation can be queued without giving Caldris the floor.
    expect(proposedCaldris).toBe(true);
    const [question] = table.inspect().pending;
    expect(question).toMatchObject({ from: "miriam", intent: { kind: "ask_gm", text: library.objection } });
    await table.pause();
    expect(table.inspect().floor).toBe("paused");
    expect(await table.step()).toBeNull();
    expect(table.inspect().pending).toContainEqual(question);

    await table.resume();
    const turns = await drain(table);
    expect(turns).toContain("miriam");
    expect(turns).not.toContain("caldris");
    expect(resumedMiriam.filter((text) => text === library.privateReply)).toHaveLength(1);
    expect(table.inspect().floor).toBe("human");

    expect((await table.submit({ kind: "perform_action", text: library.intervention })).ok).toBe(true);
    expect(await drain(table)).not.toContain("caldris");
    await table.submit({ kind: "continue" });
    expect(await drain(table)).not.toContain("caldris");
    const after = table.inspect();
    expect(after.inboxes.kael).not.toContain(library.privateReply);
    expect(after.inboxes.caldris).not.toContain(library.privateReply);
    expect(after.pending).not.toContainEqual(question);
  });

  test("receives the same typed action from human and AI controllers and refuses it without mutation", async () => {
    const action = { kind: "perform_action", text: library.action } as const;
    const question = { kind: "ask_gm", text: "Could I take the letter?" } as const;
    const received: Request[] = [];
    const table = await openLibrary(openTable, {
      system: "freeform",
      scripts: {
        async gm({ request, call }) {
          if (request?.intent.kind === "ask_gm") {
            received.push(request);
            await call({ name: "answer", request: request.id, text: "Only if you open the drawer." });
            await call({ name: "handoff" });
            return;
          }
          if (request?.intent.kind === "perform_action") {
            received.push(request);
            await call({ name: "refuse", request: request.id, reason: library.refused });
            if (request.from === "kael") await call({ name: "invite", character: "miriam" });
            await call({ name: "handoff" });
          }
        },
        async miriam({ call }) {
          await call({ name: "intent", intent: action });
        },
      },
    });
    expect((await table.submit(question)).ok).toBe(true);
    await drain(table);
    expect(table.inspect().world).toBe(library.world);
    expect((await table.submit(action, "same-key")).ok).toBe(true);
    await drain(table);
    expect((await table.submit(action, "same-key")).ok).toBe(true);
    await drain(table);
    expect(received.map(({ from }) => from)).toEqual(["kael", "kael"]);
    await table.submit({ kind: "continue" });
    await drain(table);
    expect(received.map(({ from, intent }) => ({ from, intent }))).toEqual([
      { from: "kael", intent: question }, { from: "kael", intent: action }, { from: "miriam", intent: action },
    ]);
    const state = table.inspect();
    expect(state.inboxes.kael.filter((text) => text === library.refused)).toHaveLength(1);
    expect(state.inboxes.miriam.filter((text) => text === library.refused)).toHaveLength(1);
    expect(state.world).toBe(library.world);
  });

  test("stops a repeating GM-character exchange at its budget without inventing an outcome", async () => {
    const table = await openLibrary(openTable, {
      system: "freeform",
      activationBudget: 3,
      scripts: {
        async gm({ request, call }) {
          if (request?.intent.kind === "ask_gm") {
            await call({ name: "answer", request: request.id, text: library.answer });
          } else {
            await call({ name: "invite", character: "miriam" });
          }
        },
        async miriam({ call }) {
          await call({ name: "intent", intent: { kind: "ask_gm", text: library.question } });
        },
      },
    });
    await table.submit({ kind: "wait" });
    expect(await drain(table)).toEqual(["gm", "miriam", "gm"]);
    const state = table.inspect();
    expect(state.floor).toBe("paused");
    expect(state.pauseReason).toMatch(/budget|limit/i);
    expect(state.world).toBe(library.world);
    expect(await table.step()).toBeNull();
    await table.resume();
    expect(await table.step()).toBe("miriam");
  });
});

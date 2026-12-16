import assert from "node:assert/strict";
import { test } from "bun:test";
import { PlayerDeliverySchema, PlayerEventSchema, PlayerIntentSchema } from "../src/player";

test("player transcript entries preserve their attribution on the delivery event", () => {
  const entries = [
    { id: "input-1", request: "request-1", kind: "say", text: "I am ready.", speaker: "Kael" },
    { id: "input-2", request: "request-2", kind: "perform_action", text: "I open the door." },
    { id: "input-3", request: "request-3", kind: "ask_gm", text: "Is it locked?", private: true },
    { id: "answer-1", request: "request-3", kind: "answer", text: "No." },
  ] as const;
  for (const [index, delivery] of entries.entries()) {
    assert.deepEqual(PlayerDeliverySchema.parse(delivery), delivery);
    const event = { version: 1, cursor: index + 1, kind: "delivery", delivery };
    assert.deepEqual(PlayerEventSchema.parse(event), event);
  }
  assert.equal(PlayerDeliverySchema.safeParse({ ...entries[0], speaker: undefined }).success, false);
  assert.equal(PlayerDeliverySchema.safeParse({ ...entries[2], private: false }).success, false);
  assert.equal(PlayerDeliverySchema.safeParse({ ...entries[2], private: undefined }).success, false);
});

test("a redraw control identifies itself independently of the question text", () => {
  const question = { kind: "ask_gm", text: "Please redraw the current scene." } as const;
  const control = { ...question, source: "redraw" };
  assert.deepEqual(PlayerIntentSchema.parse(question), question);
  assert.deepEqual(PlayerIntentSchema.parse(control), control);
  assert.equal(PlayerIntentSchema.safeParse({ ...question, source: "composer" }).success, false);
  assert.equal(PlayerIntentSchema.safeParse({ ...control, kind: "say" }).success, false);
});

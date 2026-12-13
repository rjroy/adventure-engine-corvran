import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

export const host = "127.0.0.1";
export const model = "table-cutover-smoke";
export const dummyKey = "TABLE_SMOKE_NOT_A_REAL_KEY";
export const privateWorld = "TABLE_SMOKE_GM_WORLD";
export const privateSheet = "TABLE_SMOKE_MIRIAM_SHEET";
export const privateDelivery = "TABLE_SMOKE_CALDRIS_ONLY_DELIVERY";
export const journal = "TABLE_SMOKE_KAEL_JOURNAL";

export const scene = {
  say: "Miriam, can we talk by the door?",
  whisper: "Miriam whispers that the brass key is under the blue atlas.",
  act: "I try to open the locked drawer without making a sound.",
  stakes: "On a miss, the guard comes over to the desk.",
  terms: "Could a miss only draw the guard's attention from the door?",
  revised: "On a miss, the guard looks toward the desk but stays at the door.",
  ask: "Is the guard still at the door?",
  answer: "Yes. The guard is still at the library door.",
};

function completion(id, calls) {
  const frame = { id: `chatcmpl-${id}`, object: "chat.completion.chunk", created: 1, model };
  const chunks = [
    { ...frame, choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] },
    { ...frame, choices: [{
      index: 0,
      delta: { tool_calls: [{
        index: 0, id: `call_${id}`, type: "function",
        function: { name: "gm_turn", arguments: JSON.stringify({ calls: JSON.stringify(calls) }) },
      }] },
      finish_reason: null,
    }] },
    { ...frame, choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    { ...frame, choices: [], usage: { prompt_tokens: 64, completion_tokens: 32, total_tokens: 96 } },
  ];
  return chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}

function current(context, kind, expected) {
  const { request } = context;
  assert.equal(request.from, "kael", "The daemon must bind the human author");
  assert.ok(request.id, "expected a durable request ID");
  assert.deepEqual(request.intent, { kind, ...expected });
  return request.id;
}

export async function startProvider(socketPath) {
  let failure;
  let count = 0;
  let roll;
  let outcome;
  let acceptRequest;
  const handoff = { name: "handoff" };
  const steps = [
    (context) => [
      { name: "adjudicate", request: current(context, "say", { text: scene.say }), observations: [
        { to: "kael", text: scene.whisper }, { to: "caldris", text: privateDelivery },
      ] },
      handoff,
    ],
    (context) => [
      { name: "offer_check", request: current(context, "perform_action", { text: scene.act }),
        difficulty: 13, stakes: scene.stakes },
      handoff,
    ],
    (context) => {
      assert.equal(context.check.status, "negotiating");
      assert.equal(context.check.stakes, scene.stakes);
      assert.deepEqual(context.results, [], "Negotiation cannot return a roll");
      return [
        { name: "offer_check", request: current(context, "check_response", {
          id: context.check.id, choice: "negotiate", text: scene.terms,
        }), difficulty: 11, stakes: scene.revised },
        handoff,
      ];
    },
    (context) => {
      assert.equal(context.check.status, "accepted");
      assert.equal(context.check.stakes, scene.revised);
      assert.deepEqual(context.attempt.intent, { kind: "perform_action", text: scene.act });
      assert.deepEqual(context.results, [], "Acceptance precedes the roll query");
      acceptRequest = current(context, "check_response", { id: context.check.id, choice: "accept" });
      return [{ name: "roll_check", id: context.check.id }];
    },
    (context) => {
      assert.equal(current(context, "check_response", { id: context.check.id, choice: "accept" }), acceptRequest);
      assert.equal(context.results.length, 1);
      const [{ call, result }] = context.results;
      assert.deepEqual(call, { name: "roll_check", id: context.check.id });
      assert.equal(result.ok, true);
      roll = result.roll;
      assert.equal(roll.check, context.check.id);
      assert.deepEqual(roll.dice.map(({ label }) => label), ["hope", "fear"]);
      assert.ok(roll.dice.every(({ value }) => Number.isInteger(value) && value >= 1 && value <= 12));
      const [hope, fear] = roll.dice.map(({ value }) => value);
      outcome = `Hope ${hope}, Fear ${fear}. ${hope + fear >= context.check.difficulty
        ? "The drawer opens." : "The drawer sticks, and the guard glances over."}`;
      return [{ name: "adjudicate", request: acceptRequest, observations: [{ to: "kael", text: outcome }] }, handoff];
    },
    (context) => [{ name: "answer", request: current(context, "ask_gm", { text: scene.ask }), text: scene.answer }],
  ];

  const server = createServer(async (request, response) => {
    const step = ++count;
    try {
      assert.equal(request.method, "POST");
      assert.equal(request.url, "/v1/chat/completions");
      assert.ok(request.headers.authorization === `Bearer ${dummyKey}`, "provider did not receive the dummy key");
      assert.ok(steps[step - 1], `unexpected provider request ${step}`);
      let body = "";
      request.setEncoding("utf8");
      for await (const chunk of request) {
        body += chunk;
        assert.ok(body.length <= 64 * 1024, "oversized provider request");
      }
      for (const secret of [journal, dummyKey, socketPath]) {
        assert.ok(!body.includes(secret), "GM provider input included a forbidden canary");
      }
      const payload = JSON.parse(body);
      assert.equal(payload.model, model);
      assert.equal(payload.stream, true);
      assert.deepEqual(payload.tools.map(({ function: definition }) => definition.name), ["gm_turn"]);
      assert.deepEqual(payload.messages.map(({ role }) => role), ["system", "user"]);
      const context = JSON.parse(payload.messages[1].content);
      assert.equal(context.actor.id, "gm");
      assert.ok(context.world.includes(privateWorld), "GM input omitted its world canary");
      assert.ok(context.roster.find(({ id }) => id === "miriam")?.sheet.includes(privateSheet),
        "GM input omitted its authorized character sheet");
      if (step > 1) assert.ok(context.recent.some(({ text }) => text === privateDelivery),
        "GM history lost its privately addressed observation");
      const calls = steps[step - 1](context);
      response.writeHead(200, { "Content-Type": "text/event-stream" }).end(completion(step, calls));
    } catch (error) {
      failure ??= new Error(`Controlled provider failed at request ${step}`, { cause: error });
      response.writeHead(400).end();
    }
  });
  const listening = once(server, "listening");
  server.listen(0, host);
  await listening;
  return {
    url: `http://${host}:${server.address().port}/v1`,
    check(expected = steps.length) {
      if (failure) throw failure;
      if (expected !== null) assert.equal(count, expected, "provider request count");
    },
    outcome: () => outcome,
    operation: () => ({
      work_id: acceptRequest, operation_id: roll.check, values: roll.dice.map(({ value }) => value),
    }),
    close() {
      return new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}

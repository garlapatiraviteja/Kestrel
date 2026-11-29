// Run with:  node --test
// No extra packages needed (uses Node's built-in test runner).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { verifyText, decide, templateExplain, parseModelJson, buildSystemPrompt } from "./verifier.js";

const load = (name) => JSON.parse(readFileSync(new URL(`../test-fixtures/${name}`, import.meta.url), "utf8"));
const flags = JSON.parse(readFileSync(new URL("../public/flags.json", import.meta.url), "utf8")).flags;
const f0 = flags[0];

// ---- The four tests from the GhostRing README ----------------------------
test("1. text that uses only known numbers is accepted", () => {
  const near = f0.similar_confirmed_frauds[0];
  const text = `Payment ${f0.tx_id} of $${f0.amount.toFixed(2)} has risk ${f0.risk_index}; closest fraud ${near.tx_id}.`;
  assert.equal(verifyText(text, f0).ok, true);
});

test("2. text with an invented amount and transaction ID is rejected", () => {
  const r = verifyText("Payment of $4999.99 matches TX-99999999.", f0);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.startsWith("unknown id TX-99999999")));
  assert.ok(r.problems.some((p) => p.includes("4999.99")));
});

test("3. a refund is downgraded to review unless both thresholds hold", () => {
  assert.equal(decide("refund", 80, 0.9).action, "refund");
  assert.equal(decide("refund", 59.9, 0.9).action, "review"); // risk too low
  assert.equal(decide("refund", 80, 0.5).action, "review"); // similarity too low
  assert.equal(decide("refund", 80, null).action, "review"); // no evidence
});

test("4. an invalid action is replaced", () => {
  const r = decide("delete", 90, 0.9);
  assert.equal(r.action, "review");
  assert.match(r.note, /invalid action 'delete'/);
});

// ---- Parity with the real Python verifier --------------------------------
for (const c of load("parity.json")) {
  test(`parity verify_text: ${c.name}`, () => {
    const r = verifyText(c.text, c.facts);
    assert.equal(r.ok, c.ok);
    assert.deepEqual(r.problems.sort(), [...c.problems].sort());
  });
}

for (const d of load("decide_parity.json")) {
  test(`parity decide(${JSON.stringify(d.proposed)}, ${d.risk}, ${d.sim})`, () => {
    const r = decide(d.proposed, d.risk, d.sim);
    assert.equal(r.action, d.action);
    assert.equal(r.note, d.note);
  });
}

for (const m of load("mock_parity.json")) {
  test(`parity template text for ${m.facts.tx_id}`, () => {
    const r = templateExplain(m.facts);
    assert.equal(r.explanation, m.text);
    assert.equal(r.action, m.action);
    assert.equal(verifyText(r.explanation, m.facts).ok, true); // the fallback must always pass
  });
}

// ---- Extras for the browser version --------------------------------------
test("the template fallback passes the verifier for all 15 flagged payments", () => {
  for (const f of flags) assert.equal(verifyText(templateExplain(f).explanation, f).ok, true, f.tx_id);
});

test("the exported facts never contain the hidden fraud label", () => {
  const s = JSON.stringify(flags).toLowerCase();
  assert.equal(s.includes("is_fraud"), false);
});

test("parseModelJson handles clean JSON, code fences and junk", () => {
  assert.deepEqual(parseModelJson('{"action":"review","explanation":"ok"}'), { action: "review", explanation: "ok" });
  assert.deepEqual(parseModelJson('```json\n{"action":"refund","explanation":"x"}\n```'), { action: "refund", explanation: "x" });
  assert.deepEqual(parseModelJson('Sure! {"action":"approve","explanation":"y"} Hope that helps'), { action: "approve", explanation: "y" });
  assert.equal(parseModelJson("no json here"), null);
  assert.equal(parseModelJson(undefined), null);
});

test("system prompt carries the merchant threshold", () => {
  assert.match(buildSystemPrompt({ refundMinRisk: 60, refundMinSim: 0.7 }), /0\.70 or higher/);
});

// ---- Negative facts (fix over the Python verifier) -------------------------
test("negative similarity written in the text is accepted; an invented number is still rejected", () => {
  const facts = { amount: 1.46, risk_index: 29.9, similar_confirmed_frauds: [{ tx_id: "TX-0624", amount: 3.76, similarity: -0.01 }] };
  assert.equal(verifyText("Closest fraud TX-0624 has similarity -0.01.", facts).ok, true);
  assert.equal(verifyText("Closest fraud TX-0624 has similarity -0.07.", facts).ok, false);
});

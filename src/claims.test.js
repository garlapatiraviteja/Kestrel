import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { REASON_CODES, buildExplanation, buildPrompt, cleanNote, parseProposal, supportedReasons, verifyProposal } from "./claims.js";
import { verifyText } from "./verifier.js";

const flags = JSON.parse(readFileSync(new URL("../public/flags.json", import.meta.url), "utf8")).flags;
const f0 = flags[0];
const good = (f) => ({ action: "review", reasons: supportedReasons(f).slice(0, 2), note: "" });

test("every flagged payment has at least one supported reason", () => {
  for (const f of flags) assert.ok(supportedReasons(f).length > 0, f.tx_id);
});

test("an honest proposal is accepted for all 15 flags", () => {
  for (const f of flags) assert.equal(verifyProposal(good(f), f).ok, true, f.tx_id);
});

test("an unsupported reason is rejected (the words-only hallucination case)", () => {
  const r = verifyProposal({ action: "review", reasons: ["LOW_RISK"], note: "" }, f0);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /LOW_RISK not supported/);
});

test("an invented reason code is rejected", () => {
  const r = verifyProposal({ action: "review", reasons: ["CLOSING_COSTS"], note: "" }, f0);
  assert.ok(r.problems.some((p) => p.includes("unknown reason CLOSING_COSTS")));
});

test("empty reasons, too many reasons and bad actions are rejected", () => {
  assert.equal(verifyProposal({ action: "review", reasons: [], note: "" }, f0).ok, false);
  assert.equal(verifyProposal({ action: "review", reasons: REASON_CODES, note: "" }, f0).ok, false);
  assert.equal(verifyProposal({ action: "delete", reasons: supportedReasons(f0).slice(0, 1), note: "" }, f0).ok, false);
});

test("the optional note goes through the number/ID check", () => {
  const base = { action: "review", reasons: supportedReasons(f0).slice(0, 1) };
  assert.equal(verifyProposal({ ...base, note: "Worth a quick look." }, f0).ok, true);
  assert.equal(verifyProposal({ ...base, note: "About 40% of these are refunded." }, f0).ok, false);
  assert.equal(verifyProposal({ ...base, note: "See TX-99999999." }, f0).ok, false);
  assert.equal(verifyProposal({ ...base, note: "x".repeat(300) }, f0).ok, false);
});

test("assembled explanations always pass the number/ID verifier", () => {
  for (const f of flags) {
    for (const code of supportedReasons(f)) assert.equal(verifyText(buildExplanation(f, [code]), f).ok, true, `${f.tx_id} ${code}`);
    assert.equal(verifyText(buildExplanation(f, supportedReasons(f)), f).ok, true, f.tx_id);
  }
});

test("parseProposal normalises case and tolerates code fences", () => {
  const p = parseProposal('```json\n{"action":"Review","reasons":["high_risk"],"note":" hi "}\n```');
  assert.deepEqual(p, { action: "review", reasons: ["HIGH_RISK"], note: "" });
  assert.equal(parseProposal("nothing"), null);
  assert.deepEqual(parseProposal('{"action":"approve"}'), { action: "approve", reasons: [], note: "" });
});

test("the prompt lists every reason code and embeds the facts", () => {
  const p = buildPrompt(f0);
  for (const c of REASON_CODES) assert.ok(p.system.includes(c), c);
  assert.ok(p.user.includes(f0.tx_id));
});

test("cleanNote drops notes that echo field names or say nothing, keeps real ones", () => {
  assert.equal(cleanNote("tx_id TX-0700, risk_index 99.8"), "");
  assert.equal(cleanNote("ok"), "");
  assert.equal(cleanNote(""), "");
  assert.equal(cleanNote("Worth checking the buyer's history first."), "Worth checking the buyer's history first.");
});

test("the explanation no longer says 'flagged for review' (the action is shown separately)", () => {
  assert.ok(!buildExplanation(f0, ["HIGH_RISK"]).includes("for review"));
});

test("the review threshold is a fact, so a note may quote it without being rejected", () => {
  const facts = { ...f0, review_min_risk: 25 };
  const r = verifyProposal({ action: "review", reasons: supportedReasons(facts).slice(0, 1), note: "Anything under 25 is treated as low." }, facts);
  assert.equal(r.ok, true);
});

test("the prompt gives the model real thresholds, not field names", () => {
  const p = buildPrompt({ ...f0, review_min_risk: 25 });
  assert.ok(p.system.includes("HIGH_RISK: risk_index is at least 60"));
  assert.ok(p.system.includes("LOW_RISK: risk_index is below 25"));
  assert.ok(p.system.includes("at least 0.7"));
  assert.ok(!p.system.includes("refund_min_risk") && !p.system.includes("review_min_risk"));
  assert.ok(p.system.includes("do not assume fraud"));
});

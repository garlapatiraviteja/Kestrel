import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { explainFlag, summarize } from "./cascade.js";
import { supportedReasons } from "./claims.js";

const flags = JSON.parse(readFileSync(new URL("../public/flags.json", import.meta.url), "utf8")).flags;
const f0 = flags[0];

// fake models: they receive {system, user} and return a string, like the Firebase wrappers do
const honest = (facts) => async () => JSON.stringify({ action: "review", reasons: supportedReasons(facts).slice(0, 2), note: "" });
const liar = async () => JSON.stringify({ action: "review", reasons: ["LOW_RISK"], note: "" });
const junk = async () => "I am not JSON at all";
const boom = async () => { throw new Error("model unavailable"); };
const spy = (fn) => { const s = async (p) => { s.calls++; return fn(p); }; s.calls = 0; return s; };

test("device answers and passes: cloud is never called, nothing leaves the device", async () => {
  const cloud = spy(honest(f0));
  const r = await explainFlag(f0, { device: honest(f0), cloud });
  assert.equal(r.path, "device");
  assert.equal(r.leftDevice, false);
  assert.equal(r.escalated, false);
  assert.equal(cloud.calls, 0);
  assert.equal(r.textVerified, true);
});

test("device lies about a reason: verifier rejects it and the cloud answer is used", async () => {
  const r = await explainFlag(f0, { device: liar, cloud: honest(f0) });
  assert.equal(r.path, "cloud");
  assert.equal(r.escalated, true);
  assert.equal(r.leftDevice, true);
  assert.equal(r.attempts[0].ok, false);
  assert.match(r.attempts[0].problems[0], /not supported/);
});

test("device returns junk or throws: escalates to cloud", async () => {
  assert.equal((await explainFlag(f0, { device: junk, cloud: honest(f0) })).path, "cloud");
  assert.equal((await explainFlag(f0, { device: boom, cloud: honest(f0) })).path, "cloud");
});

test("no on-device model at all: cloud answers, tagged as cloud", async () => {
  const r = await explainFlag(f0, { device: null, cloud: honest(f0) });
  assert.equal(r.path, "cloud");
  assert.equal(r.attempts[0].skipped, "unavailable");
});

test("both models fail: safe template is used and still verifies", async () => {
  const r = await explainFlag(f0, { device: liar, cloud: boom });
  assert.equal(r.path, "template");
  assert.equal(r.textVerified, true);
  assert.equal(r.finalAction, "refund"); // flags[0] is high risk with a close match, so policy allows it
});

test("privacy mode: cloud is never contacted, even when the device fails", async () => {
  const cloud = spy(honest(f0));
  const r = await explainFlag(f0, { device: liar, cloud, allowCloud: false });
  assert.equal(r.path, "template");
  assert.equal(r.leftDevice, false);
  assert.equal(cloud.calls, 0);
  assert.equal(r.attempts[1].skipped, "cloud disabled");
});

test("code downgrades a refund when similarity is weak, even if the model asks for one", async () => {
  const weak = structuredClone(f0);
  weak.similar_confirmed_frauds[0].similarity = 0.5;
  const model = async () => JSON.stringify({ action: "refund", reasons: ["HIGH_RISK", "WEAK_FRAUD_MATCH"], note: "" });
  const r = await explainFlag(weak, { device: model });
  assert.equal(r.path, "device");
  assert.equal(r.proposedAction, "refund");
  assert.equal(r.finalAction, "review");
  assert.match(r.actionNote, /downgraded/);
});

test("latency is recorded per attempt and in total (fake clock)", async () => {
  let t = 0;
  const now = () => (t += 10);
  const r = await explainFlag(f0, { device: honest(f0), now });
  assert.ok(r.attempts[0].ms > 0 && r.totalMs > 0);
});

test("summarize counts paths, rejections and data that left the device", async () => {
  const results = [
    await explainFlag(flags[0], { device: honest(flags[0]), cloud: honest(flags[0]) }),
    await explainFlag(flags[1], { device: honest(flags[1]), cloud: honest(flags[1]) }),
    await explainFlag(flags[2], { device: liar, cloud: honest(flags[2]) }),
    await explainFlag(flags[3], { device: liar, cloud: boom }),
  ];
  const s = summarize(results);
  assert.equal(s.total, 4);
  assert.equal(s.device.count, 2);
  assert.equal(s.cloud.count, 1);
  assert.equal(s.template.count, 1);
  assert.equal(s.deviceRejectedByVerifier, 2);
  assert.equal(s.leftDevice.count, 2);
  assert.equal(s.allTextVerified, true);
});

test("all 15 flagged payments run through the cascade with an honest model", async () => {
  const results = [];
  for (const f of flags) results.push(await explainFlag(f, { device: honest(f), cloud: honest(f) }));
  assert.ok(results.every((r) => r.path === "device" && r.textVerified));
});

test("a note that only echoes field names is dropped, the verified reasons still count", async () => {
  const model = async () => JSON.stringify({ action: "review", reasons: supportedReasons(f0).slice(0, 1), note: `tx_id ${f0.tx_id}, risk_index ${f0.risk_index}` });
  const r = await explainFlag(f0, { device: model });
  assert.equal(r.path, "device");
  assert.equal(r.note, null);
});

test("free-text notes from the model are ignored (e.g. an invented IP-address suggestion)", async () => {
  const model = async () => JSON.stringify({ action: "review", reasons: supportedReasons(f0).slice(0, 1), note: `Consider checking the IP address of ${f0.tx_id}.` });
  const r = await explainFlag(f0, { device: model });
  assert.equal(r.path, "device");
  assert.equal(r.note, null);
  assert.ok(!r.explanation.toLowerCase().includes("ip address"));
});

test("progress events are emitted for each step", async () => {
  const ev = (opts) => { const out = []; return explainFlag(f0, { ...opts, onStep: (e) => out.push(`${e.path}:${e.status}`) }).then(() => out); };
  assert.deepEqual(await ev({ device: liar, cloud: honest(f0) }), ["device:running", "device:rejected", "cloud:running", "cloud:accepted"]);
  assert.deepEqual(await ev({ device: null, cloud: boom }), ["device:skipped", "cloud:running", "cloud:error", "template:used"]);
  assert.deepEqual(await ev({ device: honest(f0), cloud: honest(f0) }), ["device:running", "device:accepted"]);
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { BANDS, bandOf, formatBenchmark, mixedSample, summarizeByBand } from "./benchmark.js";
import { explainFlag } from "./cascade.js";
import { supportedReasons } from "./claims.js";
import { friendlyError } from "./friendly.js";
import { buildPipeline, parseTransactions } from "./pipeline.js";

const pipe = buildPipeline(parseTransactions(readFileSync(new URL("../public/demo_tx.csv", import.meta.url), "utf8")));
const queue = pipe.queue();
const honest = (f) => async () => JSON.stringify({ action: "review", reasons: supportedReasons(f).slice(0, 1) });
const liar = async () => JSON.stringify({ action: "review", reasons: ["TOP_RANKED"] });

test("the mixed sample has 5 payments from each band, in the right band, and is deterministic", () => {
  const s = mixedSample(queue, 5);
  assert.equal(s.length, 15);
  for (const b of BANDS) assert.equal(s.filter((x) => x.band === b).length, 5);
  assert.ok(s.every((x) => bandOf(x.risk_index) === x.band));
  assert.deepEqual(mixedSample(queue, 5).map((x) => x.tx_id), s.map((x) => x.tx_id));
  assert.equal(new Set(s.map((x) => x.tx_id)).size, 15);
});

test("per-band summary and the printed table", async () => {
  const results = [];
  for (const q of mixedSample(queue, 5)) {
    const f = pipe.facts(q.tx_id);
    // pretend the device model is wrong on every low-band payment
    const r = await explainFlag(f, { device: q.band === "low" ? liar : honest(f), cloud: honest(f) });
    r.band = q.band;
    results.push(r);
  }
  const by = summarizeByBand(results);
  assert.equal(by.high.device.pct, 100);
  assert.equal(by.low.device.pct, 0);
  assert.equal(by.low.cloud.pct, 100);
  assert.equal(by.all.total, 15);
  assert.deepEqual(by.rejections.low[0], ["reason TOP_RANKED not supported by the facts", 5]);
  assert.equal(by.rejections.high.length, 0);
  const text = formatBenchmark(by);
  for (const w of ["high", "mid", "low", "all", "left device", "why the device answer was rejected"]) assert.ok(text.includes(w), w);
});

test("friendly error messages", () => {
  assert.match(friendlyError("AI: Local LanguageModel API not available in this environment. (AI/api-not-enabled)"), /on-device model not available/);
  assert.match(friendlyError("[401 ] Firebase App Check token is invalid."), /App Check token missing/);
  assert.equal(friendlyError("something odd"), "something odd");
});

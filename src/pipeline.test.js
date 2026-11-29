// Checks the JavaScript port of graph_ghost.py + core.py against what the Python code produced.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { buildPipeline, parseTransactions } from "./pipeline.js";
import { verifyText } from "./verifier.js";
import { templateExplain } from "./verifier.js";

const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const pyFlags = JSON.parse(read("../public/flags.json")).flags;
const pyBacktest = JSON.parse(read("../public/backtest.json"));

const t0 = performance.now();
const pipe = buildPipeline(parseTransactions(read("../public/demo_tx.csv")));
const ms = performance.now() - t0;
const jsFlags = pipe.flags(15);

test("scores the 794-row sample in the browser-friendly time budget", () => {
  assert.ok(ms < 5000, `took ${Math.round(ms)} ms`);
  console.log(`# scored 794 rows in ${Math.round(ms)} ms`);
});

test("same 15 flagged payments, in the same order, as the Python scorer", () => {
  assert.deepEqual(jsFlags.map((f) => f.tx_id), pyFlags.map((f) => f.tx_id));
});

test("risk index, rank, amount and counts match the Python output", () => {
  jsFlags.forEach((f, i) => {
    const p = pyFlags[i];
    assert.ok(Math.abs(f.risk_index - p.risk_index) <= 0.1, `${f.tx_id} risk ${f.risk_index} vs ${p.risk_index}`);
    assert.equal(f.rank, p.rank);
    assert.equal(f.amount, p.amount);
    assert.equal(f.n_new_transactions, p.n_new_transactions);
    assert.equal(f.n_confirmed_frauds, p.n_confirmed_frauds);
  });
});

test("same three most-similar confirmed frauds, with matching similarity", () => {
  jsFlags.forEach((f, i) => {
    const p = pyFlags[i];
    assert.deepEqual(f.similar_confirmed_frauds.map((x) => x.tx_id), p.similar_confirmed_frauds.map((x) => x.tx_id), f.tx_id);
    f.similar_confirmed_frauds.forEach((x, j) => {
      assert.ok(Math.abs(x.similarity - p.similar_confirmed_frauds[j].similarity) <= 0.011, `${f.tx_id} sim`);
      assert.equal(x.amount, p.similar_confirmed_frauds[j].amount);
    });
  });
});

test("backtest against the hidden labels matches the Python numbers", () => {
  assert.deepEqual(pipe.backtest(), pyBacktest);
});

test("the facts never contain the hidden label", () => {
  assert.equal(JSON.stringify(jsFlags).toLowerCase().includes("is_fraud"), false);
});

test("templates built from the JS-scored facts pass the verifier", () => {
  for (const f of jsFlags) assert.equal(verifyText(templateExplain(f).explanation, f).ok, true, f.tx_id);
});

test("queue covers all 584 new payments in rank order, and every one can be triaged", () => {
  const q = pipe.queue();
  assert.equal(q.length, 584);
  assert.deepEqual(q.slice(0, 15).map((x) => x.tx_id), pyFlags.map((f) => f.tx_id));
  assert.ok(q.every((x, i) => x.rank === i + 1 && (i === 0 || x.risk_index <= q[i - 1].risk_index)));
  const actions = {};
  for (const x of q) {
    const f = pipe.facts(x.tx_id);
    assert.equal(verifyText(templateExplain(f).explanation, f).ok, true, x.tx_id);
    const a = templateExplain(f).action;
    actions[a] = (actions[a] ?? 0) + 1;
  }
  console.log("# template actions across all 584:", JSON.stringify(actions));
  assert.ok(Object.keys(actions).length >= 2);
});

test("neighbours: strongest links first, no self-links, hidden labels are not leaked", () => {
  const nb = pipe.neighbors("TX-0135", 8);
  assert.ok(nb.length > 0 && nb.length <= 8);
  assert.ok(nb.every((n, i) => n.tx_id !== "TX-0135" && (i === 0 || n.weight <= nb[i - 1].weight)));
  const data = parseTransactions(read("../public/demo_tx.csv"));
  const known = new Set(data.txIds.filter((_, i) => data.known[i]));
  for (const x of pipe.queue().slice(0, 60)) for (const n of pipe.neighbors(x.tx_id)) if (!known.has(n.tx_id)) assert.equal(n.confirmed_fraud, false);
  console.log("# TX-0135 neighbours:", JSON.stringify(nb.slice(0, 4)));
});

/**
 * pipeline.js - JavaScript port of core.py: load transactions, run Graph Ghost,
 * build the evidence (facts per payment) and the backtest.
 *
 * As in core.py, the hidden label column `is_fraud` is used in exactly two places:
 *   1. the labels of the few rows marked known=1 (the "confirmed frauds"), and
 *   2. backtest(), which measures the ranking against the hidden truth.
 * It never appears in the facts shown to the model.
 */
import { GraphGhost, standardScale } from "./graphGhost.js";
import { DEFAULT_THRESHOLDS } from "./verifier.js";

export const TOP_N = 15;

/** Parse the demo CSV (no quoted fields). Columns: tx_id, known, is_fraud, Amount, V1..V28. */
export function parseTransactions(text) {
  const lines = text.trim().split(/\r?\n/);
  const header = lines[0].split(",");
  const col = Object.fromEntries(header.map((h, i) => [h, i]));
  const featureNames = [...header.filter((c) => c.startsWith("V")), "Amount"]; // same order as core.py
  const rows = lines.slice(1).map((l) => l.split(","));
  return {
    txIds: rows.map((r) => r[col.tx_id]),
    known: rows.map((r) => Number(r[col.known]) === 1),
    isFraud: rows.map((r) => Number(r[col.is_fraud])),
    amount: rows.map((r) => Number(r[col.Amount])),
    X: rows.map((r) => Float64Array.from(featureNames.map((f) => Number(r[col[f]])))),
  };
}

// numpy / Python style rounding (half to even)
function roundHalfEven(x, digits) {
  const m = 10 ** digits;
  const v = x * m;
  const f = Math.floor(v);
  const diff = v - f;
  const r = diff < 0.5 ? f : diff > 0.5 ? f + 1 : f % 2 === 0 ? f : f + 1;
  return r / m;
}

export function buildPipeline(data, thresholds = DEFAULT_THRESHOLDS) {
  const n = data.txIds.length;
  const labeledIdx = [];
  data.known.forEach((k, i) => k && labeledIdx.push(i));
  const labels = labeledIdx.map((i) => data.isFraud[i]);
  const nConfirmedFraud = labels.reduce((a, b) => a + b, 0);

  const { score: raw, graph } = new GraphGhost({ k: 10 }).scoreDetailed(data.X, labeledIdx, labels);
  let top = -Infinity;
  for (let i = 0; i < n; i++) if (!data.known[i] && raw[i] > top) top = raw[i];
  const risk = Array.from(raw, (s) => Math.min(100, Math.max(0, roundHalfEven((100 * s) / (top + 1e-12), 1))));

  // evidence: most similar CONFIRMED frauds (cosine on standardised features)
  const Z = standardScale(data.X).map((r) => {
    let s = 0;
    for (const v of r) s += v * v;
    const norm = Math.sqrt(s) + 1e-9;
    return r.map((v) => v / norm);
  });
  const fraudIdx = labeledIdx.filter((_, t) => labels[t] === 1);
  const sim = (i, j) => Z[i].reduce((a, v, c) => a + v * Z[j][c], 0);

  const newIds = data.txIds
    .map((id, i) => ({ id, i }))
    .filter((o) => !data.known[o.i])
    .sort((a, b) => raw[b.i] - raw[a.i] || a.i - b.i)
    .map((o) => o.id);
  const rank = new Map(newIds.map((id, r) => [id, r + 1]));
  const byId = new Map(data.txIds.map((id, i) => [id, i]));

  function facts(txId) {
    const i = byId.get(txId);
    const sims = fraudIdx.map((j) => ({ j, s: sim(i, j) })).sort((a, b) => b.s - a.s || a.j - b.j).slice(0, 3);
    return {
      tx_id: txId,
      amount: roundHalfEven(data.amount[i], 2),
      risk_index: risk[i],
      rank: rank.get(txId),
      n_new_transactions: newIds.length,
      n_confirmed_frauds: nConfirmedFraud,
      refund_min_risk: thresholds.refundMinRisk,
      review_min_risk: 25,
      refund_min_similarity: thresholds.refundMinSim,
      similar_confirmed_frauds: sims.map(({ j, s }) => ({
        tx_id: data.txIds[j],
        amount: roundHalfEven(data.amount[j], 2),
        similarity: roundHalfEven(s, 2),
      })),
    };
  }

  /** Measured against the hidden truth. This is the only place is_fraud is used besides the known labels. */
  function backtest() {
    const truth = (id) => data.isFraud[byId.get(id)];
    const fraudsInNew = newIds.reduce((a, id) => a + truth(id), 0);
    const out = { n_new: newIds.length, frauds_in_new: fraudsInNew };
    for (const k of [10, 15, 20]) {
      const hit = newIds.slice(0, k).reduce((a, id) => a + truth(id), 0);
      out[`top${k}`] = { flagged: k, actual_fraud: hit, precision: roundHalfEven(hit / k, 2) };
    }
    out.base_rate = roundHalfEven(fraudsInNew / newIds.length, 3);
    return out;
  }

  /** The payment's neighbourhood in the Graph Ghost graph, strongest links first. Only labelled rows can be "confirmed fraud". */
  function neighbors(txId, max = 8) {
    const { cols, vals } = graph[byId.get(txId)];
    return cols
      .map((j, t) => ({ j, w: vals[t] }))
      .sort((a, b) => b.w - a.w || a.j - b.j)
      .slice(0, max)
      .map(({ j, w }) => ({
        tx_id: data.txIds[j],
        weight: roundHalfEven(w, 3),
        amount: roundHalfEven(data.amount[j], 2),
        risk_index: risk[j],
        confirmed_fraud: data.known[j] && data.isFraud[j] === 1,
      }));
  }

  /** Every new payment, best-ranked first (cheap: no evidence lookup). */
  const queue = () =>
    newIds.map((id) => {
      const i = byId.get(id);
      return { tx_id: id, amount: roundHalfEven(data.amount[i], 2), risk_index: risk[i], rank: rank.get(id) };
    });

  return { n, newIds, nConfirmedFraud, facts, queue, neighbors, flags: (count = TOP_N) => newIds.slice(0, count).map(facts), backtest };
}

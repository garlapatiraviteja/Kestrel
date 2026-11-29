/**
 * verifier.js - plain code that checks the model. No model involved.
 *
 * JavaScript port of verifier.py (and mock_explain / SYSTEM from llm.py) from the
 * GhostRing project. Rules:
 *   1. Every number in the explanation must equal a number from the facts the
 *      scorer produced (amount, risk index, rank, similarity, counts).
 *   2. Every transaction ID mentioned must be one we supplied.
 *   3. The proposed action must be one of the allowed actions.
 *   4. The final action is decided by CODE: the model can only ask for a refund,
 *      and the refund is downgraded to "review" if the risk or similarity is too low.
 *
 * Fix over the Python version: negative facts (e.g. similarity -0.01) are also accepted in their unsigned form,
 * because the number scan ignores minus signs. The Python verifier wrongly rejects such text.
 *
 * Known difference from the Python version: JavaScript cannot tell the integer 1
 * from the float 1.0, so a fact that is exactly 0 or 1 is not also accepted in
 * percent form (0% / 100%). Fractions strictly between 0 and 1 behave the same.
 */

export const ALLOWED_ACTIONS = new Set(["refund", "review", "approve"]);
export const DEFAULT_THRESHOLDS = { refundMinRisk: 60, refundMinSim: 0.7 };

const ID_RE = /\bTX-\d+\b/g;
const NUM_RE = /\d[\d,]*(?:\.\d+)?/g;

function flatten(obj, out) {
  if (typeof obj === "boolean" || obj === null || obj === undefined) return;
  if (typeof obj === "number") {
    out.push(obj);
    if (obj < 0) out.push(-obj); // the text scan ignores minus signs, so "-0.01" is read as 0.01
    if (!Number.isInteger(obj) && obj >= 0 && obj <= 1) out.push(obj * 100); // "0.87" may be written "87%"
  } else if (Array.isArray(obj)) {
    for (const v of obj) flatten(v, out);
  } else if (typeof obj === "object") {
    for (const v of Object.values(obj)) flatten(v, out);
  }
}

function allowedIds(obj, out) {
  if (typeof obj === "string") {
    for (const m of obj.match(ID_RE) ?? []) out.add(m);
  } else if (Array.isArray(obj)) {
    for (const v of obj) allowedIds(v, out);
  } else if (obj && typeof obj === "object") {
    for (const v of Object.values(obj)) allowedIds(v, out);
  }
}

/** Returns { ok, problems }. */
export function verifyText(text, facts) {
  const problems = [];
  text = String(text ?? "");

  const idsOk = new Set();
  allowedIds(facts, idsOk);
  for (const tid of new Set(text.match(ID_RE) ?? [])) {
    if (!idsOk.has(tid)) problems.push(`unknown id ${tid}`);
  }

  const allowed = [];
  flatten(facts, allowed);
  allowed.push((facts.similar_confirmed_frauds ?? []).length);

  const stripped = text.replace(ID_RE, " ");
  for (const tok of stripped.match(NUM_RE) ?? []) {
    const val = parseFloat(tok.replace(/,/g, ""));
    if (!allowed.some((a) => Math.abs(val - a) < 0.006)) problems.push(`number ${tok} not in data`);
  }
  return { ok: problems.length === 0, problems };
}

/** Python-style {x:g} for the values we print in notes. */
export function fmtG(x) {
  return String(Number(Number(x).toPrecision(6)));
}

/** Code-enforced final action. Returns { action, note }. */
export function decide(proposed, risk, topSimilarity = null, thresholds = DEFAULT_THRESHOLDS) {
  const { refundMinRisk, refundMinSim } = thresholds;
  const p = String(proposed ?? "").trim().toLowerCase();
  if (!ALLOWED_ACTIONS.has(p)) return { action: "review", note: `invalid action '${p}' replaced by review` };
  if (p === "refund") {
    if (risk < refundMinRisk) {
      return { action: "review", note: `refund downgraded: risk ${fmtG(risk)} below threshold ${fmtG(refundMinRisk)}` };
    }
    if (topSimilarity === null || topSimilarity === undefined || topSimilarity < refundMinSim) {
      const shown = topSimilarity === null || topSimilarity === undefined ? "n/a" : fmtG(topSimilarity);
      return {
        action: "review",
        note: `refund downgraded: closest confirmed fraud similarity ${shown} below ${fmtG(refundMinSim)}`,
      };
    }
  }
  return { action: p, note: null };
}

/** Safe template built only from the real facts (used when the model output is rejected). */
export function templateExplain(facts, { symbol = "$", thresholds = DEFAULT_THRESHOLDS } = {}) {
  const { refundMinRisk, refundMinSim } = thresholds;
  const risk = facts.risk_index;
  const near = facts.similar_confirmed_frauds[0];
  const action =
    risk >= refundMinRisk && near.similarity >= refundMinSim ? "refund" : risk >= 25 ? "review" : "approve";
  const text =
    `This ${symbol}${facts.amount.toFixed(2)} payment ranks number ${facts.rank} of ` +
    `${facts.n_new_transactions} new transactions, with a risk index of ${fmtG(risk)}. ` +
    `Its closest match among ${facts.n_confirmed_frauds} confirmed frauds is ` +
    `${near.tx_id} (similarity ${near.similarity.toFixed(2)}). ` +
    `Suggested action: ${action}.`;
  return { action, explanation: text, source: "template" };
}

/** System prompt for the model (from llm.py). The model's output is untrusted until verifyText passes. */
export function buildSystemPrompt(thresholds = DEFAULT_THRESHOLDS) {
  return (
    "You help a small online merchant decide what to do with a suspicious payment. " +
    "You are given FACTS computed by a fraud-scoring system. Write a plain-English " +
    "explanation in at most 3 short sentences and propose one action: " +
    "'refund', 'review' or 'approve'. " +
    "STRICT RULES: use ONLY numbers and transaction IDs that appear in the FACTS. " +
    "Never invent amounts, percentages, dates, names or counts. " +
    "MERCHANT POLICY: propose 'refund' when risk_index is at least refund_min_risk AND " +
    `the closest similar_confirmed_frauds similarity is ${thresholds.refundMinSim.toFixed(2)} or higher; propose 'review' ` +
    "when risk_index is at least 25 but the refund conditions are not met; otherwise " +
    "propose 'approve'. A human still confirms every refund. " +
    "Do not claim certainty; the risk index is a ranking signal, not proof. " +
    'Reply as JSON only: {"action": "...", "explanation": "..."}'
  );
}

/**
 * Small on-device models sometimes wrap JSON in code fences or add stray text.
 * Returns the parsed JSON object, or null if nothing usable was found.
 */
export function extractJson(raw) {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const start = s.indexOf("{");
  const end = s.lastIndexOf("}");
  if (start === -1 || end <= start) return null;
  try {
    const d = JSON.parse(s.slice(start, end + 1));
    return d && typeof d === "object" && !Array.isArray(d) ? d : null;
  } catch {
    return null;
  }
}

/** Parses the older { action, explanation } reply shape. Returns null if unusable. */
export function parseModelJson(raw) {
  const d = extractJson(raw);
  return d ? { action: String(d.action ?? ""), explanation: String(d.explanation ?? "") } : null;
}

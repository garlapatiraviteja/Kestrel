/**
 * claims.js - the model picks REASONS from a fixed list; code checks each one against the facts.
 *
 * Why: verifyText() only catches invented numbers and IDs. It cannot catch an invented
 * claim in words ("closing costs", "stricter manual reviews"). Here the model cannot
 * write free claims at all: every reason is a code whose truth is computed from the facts.
 * The readable explanation is assembled by code from the verified reasons.
 */
import { ALLOWED_ACTIONS, DEFAULT_THRESHOLDS, extractJson, fmtG, verifyText } from "./verifier.js";

export function thresholdsOf(facts) {
  return {
    refundMinRisk: facts.refund_min_risk ?? DEFAULT_THRESHOLDS.refundMinRisk,
    refundMinSim: facts.refund_min_similarity ?? DEFAULT_THRESHOLDS.refundMinSim,
    reviewMinRisk: facts.review_min_risk ?? 25,
  };
}

const near = (f) => f.similar_confirmed_frauds?.[0] ?? null;

/** Each reason: what it means (shown to the model), a test computed from facts, and a sentence built from facts. */
export const REASONS = {
  HIGH_RISK: {
    meaning: "risk_index is at least refund_min_risk",
    test: (f, t) => f.risk_index >= t.refundMinRisk,
    say: (f, t) => `Its risk index is ${fmtG(f.risk_index)}, at or above the ${fmtG(t.refundMinRisk)} refund threshold.`,
  },
  ELEVATED_RISK: {
    meaning: "risk_index is at least review_min_risk but below refund_min_risk",
    test: (f, t) => f.risk_index >= t.reviewMinRisk && f.risk_index < t.refundMinRisk,
    say: (f, t) => `Its risk index is ${fmtG(f.risk_index)}, elevated but below the ${fmtG(t.refundMinRisk)} refund threshold.`,
  },
  LOW_RISK: {
    meaning: "risk_index is below review_min_risk",
    test: (f, t) => f.risk_index < t.reviewMinRisk,
    say: (f) => `Its risk index is ${fmtG(f.risk_index)}, which is low.`,
  },
  CLOSE_FRAUD_MATCH: {
    meaning: "the closest confirmed fraud has similarity at least refund_min_similarity",
    test: (f, t) => near(f) !== null && near(f).similarity >= t.refundMinSim,
    say: (f) => `It closely resembles confirmed fraud ${near(f).tx_id} (similarity ${near(f).similarity.toFixed(2)}).`,
  },
  WEAK_FRAUD_MATCH: {
    meaning: "the closest confirmed fraud has similarity below refund_min_similarity",
    test: (f, t) => near(f) !== null && near(f).similarity < t.refundMinSim,
    say: (f) => `Its closest confirmed fraud ${near(f).tx_id} is only a weak match (similarity ${near(f).similarity.toFixed(2)}).`,
  },
  MULTIPLE_FRAUD_MATCHES: {
    meaning: "at least two of the listed confirmed frauds have similarity at least refund_min_similarity",
    test: (f, t) => (f.similar_confirmed_frauds ?? []).filter((x) => x.similarity >= t.refundMinSim).length >= 2,
    say: () => "More than one of its closest confirmed frauds is a strong match.",
  },
  TOP_RANKED: {
    meaning: "rank is 3 or better",
    test: (f) => f.rank <= 3,
    say: (f) => `It ranks number ${f.rank} of ${f.n_new_transactions} new transactions.`,
  },
};

export const REASON_CODES = Object.keys(REASONS);
export const MAX_REASONS = 4;
export const MAX_NOTE_CHARS = 240;

/** Reasons that are actually true for these facts. */
export function supportedReasons(facts) {
  const t = thresholdsOf(facts);
  return REASON_CODES.filter((c) => REASONS[c].test(facts, t));
}

/** Prompt for the model. Its reply is untrusted until verifyProposal passes. */
export function buildPrompt(facts) {
  const t = thresholdsOf(facts);
  // the model has to compare numbers, so give it the real thresholds instead of field names
  const concrete = (x) =>
    x.replaceAll("refund_min_risk", fmtG(t.refundMinRisk)).replaceAll("review_min_risk", fmtG(t.reviewMinRisk)).replaceAll("refund_min_similarity", fmtG(t.refundMinSim));
  const codes = REASON_CODES.map((c) => `${c}: ${concrete(REASONS[c].meaning)}`).join("\n");
  const system = concrete(
    "You help a small online merchant review one payment that a fraud-scoring system has ranked. " +
      "Most payments are low risk, so do not assume fraud: compare the numbers in the FACTS with the thresholds below. " +
      "Reply with JSON only, no other text: " +
      '{"action": "refund|review|approve", "reasons": ["CODE", ...]}\n' +
      `reasons: choose 1 to ${MAX_REASONS} codes, ONLY from the list below, and ONLY codes that are true for the FACTS.\n` +
      codes +
      "\naction policy: refund if risk_index >= refund_min_risk AND the closest similarity >= refund_min_similarity; " +
      "review if risk_index >= review_min_risk otherwise; else approve. A human confirms every refund.\n" +
      "Do not claim certainty; the risk index is a ranking signal, not proof."
  );
  return { system, user: "FACTS:\n" + JSON.stringify(facts) };
}

/** Parse the model's reply. Returns { action, reasons, note } or null. */
export function parseProposal(raw) {
  const d = extractJson(raw);
  if (!d) return null;
  return {
    action: String(d.action ?? "").trim().toLowerCase(),
    reasons: Array.isArray(d.reasons) ? d.reasons.map((r) => String(r).trim().toUpperCase()) : [],
    note: "", // free-text notes are not used: their wording cannot be verified
  };
}

/** Returns { ok, problems }. Every reason must be a known code AND true for the facts. */
export function verifyProposal(p, facts) {
  const problems = [];
  const t = thresholdsOf(facts);

  if (!ALLOWED_ACTIONS.has(p.action)) problems.push(`invalid action '${p.action}'`);

  const reasons = [...new Set(p.reasons)];
  if (reasons.length === 0) problems.push("no reasons given");
  if (reasons.length > MAX_REASONS) problems.push(`more than ${MAX_REASONS} reasons`);
  for (const code of reasons) {
    if (!REASONS[code]) problems.push(`unknown reason ${code}`);
    else if (!REASONS[code].test(facts, t)) problems.push(`reason ${code} not supported by the facts`);
  }

  if (p.note) {
    if (p.note.length > MAX_NOTE_CHARS) problems.push("note too long");
    for (const m of verifyText(p.note, facts).problems) problems.push(`note: ${m}`);
  }
  return { ok: problems.length === 0, problems };
}

/** Readable explanation assembled by code from verified reasons. Always passes verifyText. */
export function buildExplanation(facts, reasons, { symbol = "$" } = {}) {
  const t = thresholdsOf(facts);
  const wanted = new Set(reasons);
  const parts = [`This ${symbol}${facts.amount.toFixed(2)} payment (${facts.tx_id}) was flagged by the scorer.`];
  for (const code of REASON_CODES) if (wanted.has(code)) parts.push(REASONS[code].say(facts, t));
  return parts.join(" ");
}

/** Drops notes that only echo field names (e.g. "risk_index 99.8") or say almost nothing. Returns "" then. */
export function cleanNote(note) {
  const s = String(note ?? "").trim();
  if (!s) return "";
  if (/\b[a-z]+_[a-z_]+\b/.test(s)) return "";
  if (s.split(/\s+/).length < 3) return "";
  return s;
}

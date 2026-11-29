/**
 * cascade.js - the core of Kestrel.
 *
 *   on-device model -> verifier -> (fail) -> cloud model -> verifier -> (fail) -> safe template
 *
 * The model calls are injected as plain async functions, so this file has no Firebase
 * import and can be tested in Node with fake models. In the app they come from firebase.js.
 *
 * Every result is tagged with the path that produced it, how long it took, and whether
 * the payment facts were sent off the device. Those tags are the evidence for the metrics.
 */
import { buildExplanation, buildPrompt, cleanNote, parseProposal, thresholdsOf, verifyProposal } from "./claims.js";
import { decide, templateExplain, verifyText } from "./verifier.js";

const errMsg = (e) => String(e?.message ?? e).slice(0, 200);

/**
 * @param facts   one flagged payment's facts (from flags.json)
 * @param opts.device  async ({system, user}) => string   (null if unavailable)
 * @param opts.cloud   async ({system, user}) => string   (null if unavailable)
 * @param opts.allowCloud  false = never send facts off the device (offline / privacy mode)
 */
export async function explainFlag(facts, { device = null, cloud = null, allowCloud = true, now = () => performance.now(), onStep = null } = {}) {
  const t0 = now();
  const prompt = buildPrompt(facts);
  const thresholds = thresholdsOf(facts);
  const attempts = [];
  const note = (a) => { attempts.push(a); onStep?.({ status: a.skipped ? "skipped" : a.error ? "error" : a.ok ? "accepted" : "rejected", ...a }); };
  let accepted = null;
  let leftDevice = false;

  for (const [path, generate] of [["device", device], ["cloud", cloud]]) {
    if (!generate) { note({ path, skipped: "unavailable" }); continue; }
    if (path === "cloud" && !allowCloud) { note({ path, skipped: "cloud disabled" }); continue; }

    onStep?.({ path, status: "running" });
    const s = now();
    if (path === "cloud") leftDevice = true; // the facts are about to leave the device
    let raw;
    try {
      raw = await generate(prompt);
    } catch (e) {
      note({ path, ok: false, ms: Math.round(now() - s), error: errMsg(e) });
      continue;
    }
    const proposal = parseProposal(raw);
    if (!proposal) {
      note({ path, ok: false, ms: Math.round(now() - s), problems: ["reply was not usable JSON"], raw });
      continue;
    }
    const v = verifyProposal(proposal, facts);
    note({ path, ok: v.ok, ms: Math.round(now() - s), problems: v.problems, raw });
    if (v.ok) { accepted = { path, proposal }; break; }
  }

  const near = facts.similar_confirmed_frauds?.[0]?.similarity ?? null;
  let out;
  if (accepted) {
    const { proposal } = accepted;
    const { action, note } = decide(proposal.action, facts.risk_index, near, thresholds);
    out = {
      path: accepted.path,
      explanation: buildExplanation(facts, proposal.reasons),
      reasons: [...new Set(proposal.reasons)],
      note: cleanNote(proposal.note) || null,
      proposedAction: proposal.action,
      finalAction: action,
      actionNote: note,
    };
  } else {
    onStep?.({ path: "template", status: "used" });
    const tpl = templateExplain(facts, { thresholds });
    const { action, note } = decide(tpl.action, facts.risk_index, near, thresholds);
    out = {
      path: "template",
      explanation: tpl.explanation,
      reasons: null,
      note: null,
      proposedAction: tpl.action,
      finalAction: action,
      actionNote: note,
    };
  }

  // Safety net: the text we show must always pass the number/ID check.
  out.textVerified = verifyText([out.explanation, out.note ?? ""].join(" "), facts).ok;

  return {
    txId: facts.tx_id,
    ...out,
    escalated: attempts.some((a) => a.path === "device" && !a.skipped) && out.path !== "device",
    leftDevice,
    totalMs: Math.round(now() - t0),
    attempts,
  };
}

const median = (xs) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};

/** Summary of many cascade results: the numbers for the proof section. */
export function summarize(results) {
  const n = results.length;
  const by = (p) => results.filter((r) => r.path === p);
  const pct = (x) => (n ? Math.round((1000 * x) / n) / 10 : 0);
  const msOf = (p) => median(by(p).map((r) => r.attempts.find((a) => a.path === p && a.ok)?.ms).filter((x) => x != null));
  const deviceTried = results.filter((r) => r.attempts.some((a) => a.path === "device" && !a.skipped));
  const deviceRejected = deviceTried.filter((r) => {
    const a = r.attempts.find((x) => x.path === "device");
    return a.ok === false;
  });
  return {
    total: n,
    device: { count: by("device").length, pct: pct(by("device").length), medianMs: msOf("device") },
    cloud: { count: by("cloud").length, pct: pct(by("cloud").length), medianMs: msOf("cloud") },
    template: { count: by("template").length, pct: pct(by("template").length) },
    deviceAttempted: deviceTried.length,
    deviceRejectedByVerifier: deviceRejected.length,
    leftDevice: { count: results.filter((r) => r.leftDevice).length, pct: pct(results.filter((r) => r.leftDevice).length) },
    finalActions: results.reduce((acc, r) => ((acc[r.finalAction] = (acc[r.finalAction] ?? 0) + 1), acc), {}),
    allTextVerified: results.every((r) => r.textVerified),
  };
}

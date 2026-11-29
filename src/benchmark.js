/**
 * benchmark.js - the proof run. Runs the cascade on a mixed sample (same number of payments from each
 * risk band, spread evenly and deterministically) and reports pass rates PER BAND, because the device
 * model copes much better with clear-cut high-risk payments than with borderline ones.
 */
import { summarize } from "./cascade.js";
import { friendlyError } from "./friendly.js";

export const BANDS = ["high", "mid", "low"];
export const bandOf = (risk) => (risk >= 60 ? "high" : risk >= 25 ? "mid" : "low");

/** `perBand` payments from each band of the queue, evenly spread. */
export function mixedSample(queue, perBand = 5) {
  const out = [];
  for (const band of BANDS) {
    const items = queue.filter((q) => bandOf(q.risk_index) === band);
    const n = Math.min(perBand, items.length);
    for (let i = 0; i < n; i++) out.push({ ...items[Math.floor(((i + 0.5) * items.length) / n)], band });
  }
  return out;
}

/** results: cascade results with a `band` field attached. */
export function summarizeByBand(results) {
  const out = {};
  for (const b of BANDS) out[b] = summarize(results.filter((r) => r.band === b));
  out.all = summarize(results);
  // why the device answer was rejected, most common first, per band
  out.rejections = {};
  for (const b of BANDS) {
    const counts = {};
    for (const r of results.filter((x) => x.band === b))
      for (const at of r.attempts)
        if (at.path === "device" && at.ok === false)
          for (const prob of at.problems?.length ? at.problems : [at.error ? friendlyError(at.error) : "unknown"]) counts[prob] = (counts[prob] ?? 0) + 1;
    out.rejections[b] = Object.entries(counts).sort((x, y) => y[1] - x[1]).slice(0, 4);
  }
  return out;
}

export function formatBenchmark(by) {
  const p = (v, w) => String(v ?? "-").padStart(w);
  const row = (name, s) =>
    `${name.padEnd(9)}${p(s.total, 5)}${p(s.device.pct + "%", 9)}${p(s.cloud.pct + "%", 8)}${p(s.template.pct + "%", 10)}${p(s.device.medianMs, 10)}${p(s.cloud.medianMs, 9)}${p(s.leftDevice.pct + "%", 11)}`;
  const rej = BANDS.flatMap((b) => (by.rejections?.[b] ?? []).map(([prob, n]) => `  ${b}: ${prob}  x${n}`));
  return [
    "band       runs   device   cloud  template  deviceMs  cloudMs  left device",
    ...BANDS.map((b) => row(b, by[b])),
    row("all", by.all),
    ...(rej.length ? ["", "why the device answer was rejected (most common):", ...rej] : []),
    "",
    "device = answered and verified on the device; cloud = device answer rejected, cloud answered;",
    "template = both failed or cloud was off; ms = median time of accepted answers.",
  ].join("\n");
}

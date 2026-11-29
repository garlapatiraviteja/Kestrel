/**
 * graphGhost.js - JavaScript port of graph_ghost.py (few-label fraud scoring).
 *
 * Same algorithm and constants as the Python file:
 *   standardise -> cosine kNN graph (k=10) with adaptive (Zelnik-Manor) bandwidth ->
 *   symmetrise with max -> normalised adjacency -> label spreading (alpha=0.9, 50 iterations) ->
 *   class-mass normalisation -> fraud score per row.
 * No libraries. Demo scale (a few thousand rows): the kNN step is O(n^2).
 *
 * Original graph_ghost.py: kNN graph with adaptive bandwidth + normalised Laplacian prototype,
 * changed during the PayPal hackathon to iterative label spreading with class-mass normalisation.
 * This file is a direct port of that version.
 */

/** sklearn StandardScaler: per-column mean and population std; zero-variance columns keep scale 1. */
export function standardScale(X) {
  const n = X.length;
  const d = X[0].length;
  const mean = new Float64Array(d);
  const scale = new Float64Array(d);
  for (const r of X) for (let j = 0; j < d; j++) mean[j] += r[j];
  for (let j = 0; j < d; j++) mean[j] /= n;
  for (const r of X) for (let j = 0; j < d; j++) scale[j] += (r[j] - mean[j]) ** 2;
  for (let j = 0; j < d; j++) {
    const s = Math.sqrt(scale[j] / n);
    scale[j] = s < 1e-12 ? 1 : s;
  }
  return X.map((r) => {
    const o = new Float64Array(d);
    for (let j = 0; j < d; j++) o[j] = (r[j] - mean[j]) / scale[j];
    return o;
  });
}

function unitRows(Z) {
  return Z.map((r) => {
    let s = 0;
    for (let j = 0; j < r.length; j++) s += r[j] * r[j];
    const norm = Math.sqrt(s) || 1;
    const o = new Float64Array(r.length);
    for (let j = 0; j < r.length; j++) o[j] = r[j] / norm;
    return o;
  });
}

const dot = (a, b) => {
  let s = 0;
  for (let j = 0; j < a.length; j++) s += a[j] * b[j];
  return s;
};

/** Symmetric kNN affinity graph, cosine distance, adaptive bandwidth. Returns sparse rows {cols, vals}. */
export function buildKnnGraph(Z, k = 10) {
  const n = Z.length;
  k = Math.min(k, n - 1);
  const U = unitRows(Z);
  const idx = new Array(n);
  const dist = new Array(n);
  for (let i = 0; i < n; i++) {
    const cand = [];
    for (let j = 0; j < n; j++) {
      if (j === i) continue; // drop self
      cand.push([Math.max(0, 1 - dot(U[i], U[j])), j]);
    }
    cand.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    idx[i] = cand.slice(0, k).map((c) => c[1]);
    dist[i] = cand.slice(0, k).map((c) => c[0]);
  }
  // local scale: distance to this point's own (k/2)th neighbour
  const sig = dist.map((d) => d[Math.max(0, Math.floor(k / 2) - 1)] + 1e-9);

  const W = new Float64Array(n * n);
  for (let i = 0; i < n; i++) {
    for (let t = 0; t < k; t++) {
      const j = idx[i][t];
      W[i * n + j] = Math.exp(-(dist[i][t] ** 2) / (sig[i] * sig[j] + 1e-12));
    }
  }
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const m = Math.max(W[i * n + j], W[j * n + i]); // W = max(W, W^T)
      W[i * n + j] = m;
      W[j * n + i] = m;
    }
  }
  // to sparse rows
  const rows = new Array(n);
  for (let i = 0; i < n; i++) {
    const cols = [];
    const vals = [];
    for (let j = 0; j < n; j++) {
      const w = W[i * n + j];
      if (w > 0) { cols.push(j); vals.push(w); }
    }
    rows[i] = { cols, vals };
  }
  return rows;
}

/** S = D^-1/2 W D^-1/2 */
export function normalizedAdjacency(W) {
  const d = W.map((r) => r.vals.reduce((a, b) => a + b, 0) + 1e-8);
  return W.map((r, i) => ({ cols: r.cols, vals: r.vals.map((w, t) => w / Math.sqrt(d[i] * d[r.cols[t]])) }));
}

/** Label spreading (Zhou et al. 2004): F <- alpha * S F + (1 - alpha) * Y. Returns a fraud score per node. */
export function spreadScores(S, labeledIdx, labels, alpha = 0.9, iters = 50) {
  const n = S.length;
  const Y0 = new Float64Array(n);
  const Y1 = new Float64Array(n);
  labeledIdx.forEach((node, t) => {
    if (labels[t] ? 1 : 0) Y1[node] = 1;
    else Y0[node] = 1;
  });
  let F0 = Float64Array.from(Y0);
  let F1 = Float64Array.from(Y1);
  for (let it = 0; it < iters; it++) {
    const N0 = new Float64Array(n);
    const N1 = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const { cols, vals } = S[i];
      let a = 0;
      let b = 0;
      for (let t = 0; t < cols.length; t++) {
        a += vals[t] * F0[cols[t]];
        b += vals[t] * F1[cols[t]];
      }
      N0[i] = alpha * a + (1 - alpha) * Y0[i];
      N1[i] = alpha * b + (1 - alpha) * Y1[i];
    }
    F0 = N0;
    F1 = N1;
  }
  // class-mass normalisation: each class column sums to 1
  let s0 = 1e-12;
  let s1 = 1e-12;
  for (let i = 0; i < n; i++) { s0 += F0[i]; s1 += F1[i]; }
  const score = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const a = F0[i] / s0;
    const b = F1[i] / s1;
    score[i] = b / (a + b + 1e-12);
  }
  return score;
}

/** Fit-free scorer: scores(X, labeledIdx, labels) -> fraud score per row (higher = more fraud-like). */
export class GraphGhost {
  constructor({ k = 10, alpha = 0.9, iters = 50 } = {}) {
    Object.assign(this, { k, alpha, iters });
  }
  /** Same scores as before, plus the symmetric neighbour graph (sparse rows) for visualisation. */
  scoreDetailed(X, labeledIdx, labels) {
    const Z = standardScale(X);
    const W = buildKnnGraph(Z, this.k);
    return { score: spreadScores(normalizedAdjacency(W), labeledIdx, labels, this.alpha, this.iters), graph: W };
  }
  score(X, labeledIdx, labels) {
    return this.scoreDetailed(X, labeledIdx, labels).score;
  }
}

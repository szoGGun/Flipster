// What opening a case can bring beyond its average: the typical drop and the spread of a run of openings. Pure, tested
// in test/analysis.test.js. outcomes: [{ p, value }], every possible drop with its chance (the chances of the rarities
// without prices are left out, so they are normalised here) and what it brings after the fee.

const rng = (seed) => () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

/** the value a share q of drops stays at or under (q 0.5: the median, the drop of a typical opening); null without outcomes */
export function dropQuantile(outcomes, q) {
  const os = (outcomes || []).filter((o) => o.p > 0).sort((a, b) => a.value - b.value);
  const tot = os.reduce((s, o) => s + o.p, 0);
  if (!tot) return null;
  let acc = 0;
  for (const o of os) { acc += o.p / tot; if (acc >= q - 1e-12) return o.value; }
  return os[os.length - 1].value;
}

/**
 * What n openings bring together: the percentiles 0-100 of the sum of n drops (101 numbers), from `sims` simulated
 * runs with a fixed seed, so the same case always shows the same numbers. null without outcomes.
 */
export function runPercentiles(outcomes, n, { sims = 20000, seed = 1 } = {}) {
  const os = (outcomes || []).filter((o) => o.p > 0);
  const tot = os.reduce((s, o) => s + o.p, 0);
  if (!tot || !(n > 0)) return null;
  const cum = [];
  let acc = 0;
  for (const o of os) { acc += o.p / tot; cum.push(acc); }
  const pick = (u) => { let lo = 0, hi = cum.length - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cum[m] < u) lo = m + 1; else hi = m; } return os[lo].value; };
  const rnd = rng(seed);
  const sums = new Float64Array(sims);
  for (let i = 0; i < sims; i++) { let s = 0; for (let k = 0; k < n; k++) s += pick(rnd()); sums[i] = s; }
  sums.sort();
  return Array.from({ length: 101 }, (_, i) => Math.round(sums[Math.round((i / 100) * (sims - 1))]));
}

/** chance (0-1) that the run brings at least x, read off its percentiles (linear between them, 0 above the top one) */
export function runChance(pcts, x) {
  if (!pcts?.length) return null;
  if (x <= pcts[0]) return 1;
  for (let i = 1; i < pcts.length; i++) {
    if (pcts[i] >= x) {
      const span = pcts[i] - pcts[i - 1];
      const pos = i - 1 + (span > 0 ? (x - pcts[i - 1]) / span : 1);
      return Math.max(0, 1 - pos / 100);
    }
  }
  return 0;
}

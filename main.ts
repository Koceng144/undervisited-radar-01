// Undervisited Radar: rank the Roblox games most likely to pass 100,000
// total visits within 30 days after the snapshot.
//
// Idea (fitted on the 12 public practice snapshots, tuned on p01-p08 and
// validated on p09-p12):
//  * A breakout is a game whose daily visits keep growing. Fit a log-linear
//    trend to its 14 daily counts and project it forward: grow for D days,
//    then flat at the peak. D is capped by age, because growth runs out
//    roughly 60 days after release (no practice breakout is older than 59).
//  * One-day spikes are the trap: a day far above the median of the days
//    before it is a spike, and the days after it are its fading tail, so
//    the series is truncated at the spike day before fitting. A game whose
//    last four days are already falling is flattened to its recent median.
//  * Staying power (favorites share, session length) nudges the growth
//    rate up or down a little.
//  * Games with fewer than 4 non-zero days are new launches: their future
//    is a lottery the snapshot cannot price, so they are never picked.
//    With only 4-6 non-zero days the slope is noisy, so the effective
//    growth rate is capped at 0.20/day for those games.
//  * Sustained-growth bonus: a game with at least 10 non-zero days whose
//    first-half slope is already positive was growing before the recent
//    days, not just blooming late (late bloomers are often platform drift
//    or a spike tail). It gets a small confidence bonus. The day count is
//    measured before spike truncation, so a truncated game is not punished
//    for the cut.
//  * The week kind is read off the platform itself: the median log-slope
//    of the big (ineligible) games separates viral / normal / quiet /
//    no-breakout weeks cleanly, and caps how many picks are allowed. In a
//    no-breakout week the answer is the empty list.
//  * Only games whose projected 30-day total reaches 100,000 are picked,
//    except in a normal week: there the denominator is already the number
//    of breakouts (4-8), so filling up to 6 picks with the best
//    sub-threshold games (projected >= ~74,000, a band that breaks out
//    about a third of the time) is nearly free upside.
//
// Deterministic, stdlib only, no network, exits 0 on every path.
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, basename } from "node:path";

function logFit(pts: Array<[number, number]>): [number, number] {
  // Least-squares line through (x, ln y); returns [slope, intercept].
  const n = pts.length;
  if (n === 0) return [0, 0];
  if (n === 1) return [0, Math.log(Math.max(1, pts[0][1]))];
  let mx = 0, my = 0;
  for (const [x, y] of pts) { mx += x; my += Math.log(Math.max(1, y)); }
  mx /= n; my /= n;
  let num = 0, den = 0;
  for (const [x, y] of pts) {
    const dx = x - mx, dy = Math.log(Math.max(1, y)) - my;
    num += dx * dy; den += dx * dx;
  }
  const s = den > 0 ? num / den : 0;
  return [s, my - s * mx];
}

function median(xs: number[]): number {
  if (xs.length === 0) return 0;
  const v = [...xs].sort((a, b) => a - b);
  return v[Math.floor(v.length / 2)];
}

interface Scored { id: string; conf: number }

function scoreSnapshot(snap: any): string[] {
  const games: any[] = Array.isArray(snap?.games) ? snap.games : [];

  // Platform drift: median log-slope of the big (ineligible) games.
  const platSlopes: number[] = [];
  for (const g of games) {
    if (typeof g?.visits !== "number" || g.visits < 25000) continue;
    const d: any[] = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    const nz: Array<[number, number]> = [];
    for (let j = 0; j < d.length; j++) if (typeof d[j] === "number" && d[j] > 0) nz.push([j, d[j]]);
    if (nz.length >= 10) platSlopes.push(logFit(nz)[0]);
  }
  platSlopes.sort((a, b) => a - b);
  const drift = platSlopes.length > 0 ? platSlopes[Math.floor(platSlopes.length / 2)] : 0;
  // Week kind -> pick cap. Drift bands measured on practice data:
  // viral +0.026..+0.027, normal -0.000..+0.003, quiet -0.012..-0.003,
  // no-breakout -0.025..-0.022.
  const kind = drift > 0.015 ? "viral" : drift > -0.0075 ? "normal" : drift > -0.017 ? "quiet" : "none";
  const cap = kind === "viral" ? 10 : kind === "normal" ? 8 : kind === "quiet" ? 4 : 0;
  if (cap === 0) return [];

  const scored: Scored[] = [];
  const fillers: Scored[] = [];
  for (const g of games) {
    if (typeof g?.id !== "string" || typeof g?.visits !== "number") continue;
    if (g.visits >= 25000) continue;
    const d: any[] = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    const n = d.length;
    if (n === 0) continue;

    // Non-zero days over the whole 14-day window (before truncation).
    let nzAll = 0;
    for (let j = 0; j < n; j++) if (typeof d[j] === "number" && d[j] > 0) nzAll++;

    // Truncate at a spike: a day > 4x the median of the non-zero days
    // before it (needs at least 3 such days).
    let cut = n;
    const prev: number[] = [];
    for (let j = 0; j < n; j++) {
      const v = typeof d[j] === "number" ? d[j] : 0;
      if (v > 0) prev.push(v);
      if (j >= 3 && v > 0 && prev.length >= 4) {
        const med = median(prev.slice(0, -1));
        if (med > 0 && v > 4 * med) { cut = j; break; }
      }
    }
    const nz: Array<[number, number]> = [];
    for (let j = 0; j < cut; j++) {
      const v = typeof d[j] === "number" ? d[j] : 0;
      if (v > 0) nz.push([j, v]);
    }
    // New launches (< 4 non-zero days) are a lottery: never pick them.
    if (nz.length < 4) continue;
    // V6: a very young launch (4 non-zero days) whose last day already fell
    // below the previous day is fading, not ramping: skip it.
    if (nz.length <= 4 && nz.length >= 2 && nz[nz.length - 1][1] < nz[nz.length - 2][1]) continue;

    const [s, a] = logFit(nz);
    const level = Math.exp(a + s * (n - 1));
    const [sRec] = logFit(nz.slice(-4));
    // First-half slope: was the game already growing early on?
    const half = Math.max(2, Math.floor(nz.length / 2));
    const [s1] = logFit(nz.slice(0, half));
    const last3 = nz.slice(-3).map((p) => p[1]);
    const lmed = median(last3);

    const visits = Math.max(0, g.visits);
    const fav = typeof g.favorites === "number" && visits > 0
      ? Math.max(0, g.favorites) / visits : 0;
    const sess = typeof g.avg_session_min === "number" ? g.avg_session_min : 14;
    const age = typeof g.days_since_release === "number" ? g.days_since_release : 999;
    // Staying-power nudge to the growth rate.
    const q = Math.min(0.05, 0.04 * Math.log(Math.max(0.01, fav) / 0.05)
      + 0.025 * (sess - 14) / 10);

    let sEff = s + q;
    let L = level;
    if (sRec < 0) { // already falling (spike tail / fading launch): flatten
      sEff = Math.min(sEff, 0);
      L = lmed;
    }
    sEff = Math.max(-0.02, Math.min(0.35, sEff));
    // Short histories give noisy slopes: cap the effective growth rate.
    if (nz.length < 7) sEff = Math.min(sEff, 0.20);
    // Growth runs out ~60 days after release; at least 4 days left.
    const D = Math.min(11, Math.max(4, 60 - age));
    let proj = 0;
    for (let t = 1; t <= 30; t++) proj += L * Math.exp(sEff * Math.min(t, D));
    const total = visits + proj;
    let conf = Math.log(Math.max(1, total) / 100000);
    // Sustained-growth bonus: growing since the first half, not a late
    // bloomer. Measured on the pre-truncation day count.
    if (nzAll >= 10 && s1 > 0.03) conf += 0.15;
    if (conf >= 0) scored.push({ id: g.id, conf });
    else if (conf >= -0.3) fillers.push({ id: g.id, conf });
  }

  const byConf = (x: Scored, y: Scored) => (y.conf - x.conf) || (x.id < y.id ? -1 : x.id > y.id ? 1 : 0);
  scored.sort(byConf);
  const out = scored.slice(0, cap).map((s) => s.id);
  // Normal weeks: the denominator is already the breakout count (4-8),
  // so filling up to 6 picks with the best sub-threshold games is nearly
  // free upside. Quiet weeks keep the strict threshold (each extra pick
  // grows the denominator there); viral weeks already fill all 10.
  if (kind === "normal" && out.length < 6) {
    fillers.sort(byConf);
    out.push(...fillers.slice(0, Math.min(6 - out.length, cap - out.length)).map((s) => s.id));
  }
  return out;
}

function main(): void {
  let inPath = "";
  let outPath = "";
  try {
    const argvIn = process.argv[2];
    const argvOut = process.argv[3];
    if (argvIn && argvOut) {
      inPath = argvIn;
      outPath = argvOut;
    } else {
      const inDir = process.env.MAKEFUN_INPUT_DIR || "/input";
      const outDir = process.env.MAKEFUN_OUTPUT_DIR || "/output";
      let files: string[] = [];
      try { files = readdirSync(inDir).filter((f) => f.endsWith(".in")).sort(); } catch { files = []; }
      if (files.length === 0) return; // nothing to read; exit 0
      const f = files[0];
      inPath = join(inDir, f);
      outPath = join(outDir, basename(f).replace(/\.in$/, "") + ".out");
    }
    let ranked: string[] = [];
    try {
      const raw = readFileSync(inPath, "utf8");
      const snap = JSON.parse(raw);
      ranked = scoreSnapshot(snap);
    } catch {
      ranked = [];
    }
    try {
      writeFileSync(outPath, JSON.stringify({ ranked }) + "\n", "utf8");
    } catch {
      // Nowhere to write; still exit 0.
    }
  } catch {
    // Exit 0 on every path.
  }
  void existsSync;
}

main();

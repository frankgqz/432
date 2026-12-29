// tempo matching (Frank 2026-12-27): "can we have the bpm for the purpose of
// the bpm normilzation to be more around the mid range, and then songs need
// only a slight speed up or decrease". the fold lifts the analyzer's octave
// guesses into the felt band (70 reads as 140, 220 reads as 110) and the
// ratio pulls each song to the target tempo - clamped by the rubber band.
export const MIX_TARGETS = [115, 128, 138];
// the bound ladder: each rung admits one more cell tier - 10% = ±10,
// 20% = ±10/±20 (the 5% rung died with the 5% cells: it would admit only
// 1.00 and silently mean "never shift")
export const MIX_BOUNDS = [Infinity, 0.1, 0.2];

// the ratio window (Frank 2026-12-29: "range min max should be 0.8 and 1.2
// for now - this stuff I'll probably adjust later") - ONE pair of knobs for
// the whole system: matcher cells, the manual knob and the server's renders
// all live inside it. adjusting later = editing these two numbers.
export const RATIO_MIN = 0.8;
export const RATIO_MAX = 1.2;

// the render grid: every 10% cell in the window, 1.00 excluded (the source
// plays untouched there). the half-steps (0.95, 1.05) died with the 5%
// design. derived from the window so the two never drift apart;
// server/job.py mirrors this exactly - one grid for matcher, knob and
// pre-renders.
export const RENDER_GRID: number[] = [];
for (let k = Math.round(RATIO_MIN * 10); k <= Math.round(RATIO_MAX * 10); k++) {
  const cell = k / 10;
  if (Math.abs(cell - 1) > 1e-9) RENDER_GRID.push(cell);
}

// the fold: trust the number inside 80-175, double/halve outside it
// (Frank: "if it's 70 it's treated as 140 as it's below the 90")
export function foldBpm(bpm: number): number {
  let b = bpm;
  if (!(b > 0)) return 0;
  while (b < 80) b *= 2;
  while (b > 175) b /= 2;
  return b;
}

// the play ratio for one song: target over its folded bpm, clamped into the
// rubber band (the band is the max stretch - beyond it the song plays nearer
// its own speed). 1 = leave alone

// the shelf render name: <stem>__<pct>.opus - mirrored by server/job.py
export function renderName(name: string, ratio: number): string {
  const stem = name.replace(/\.[^.]+$/, "");
  return stem + "__" + String(Math.round(ratio * 100)).padStart(3, "0") + ".opus";
}

// every ratio lands on a multiple of 0.10, so the matcher, the manual
// buttons and the render cache all share one grid. the bound limits which
// cells are eligible (10% bound = 0.90/1.00/1.10 only).
export function snap10(ratio: number): number {
  return Math.round(ratio * 10) / 10;
}
export function mixRatio(bpm: number | null | undefined, target: number, bound: number): number {
  if (!bpm || bpm <= 0 || !target) return 1;
  const f = foldBpm(bpm);
  if (!f) return 1;
  const r = target / f;
  const lo = Math.max(RATIO_MIN, 1 - bound);
  const hi = Math.min(RATIO_MAX, 1 + bound);
  let best = 1, bestd = Math.abs(r - 1);
  for (let k = Math.ceil(lo * 10 - 1e-9); k <= Math.floor(hi * 10 + 1e-9); k++) {
    const cell = k / 10;
    const d = Math.abs(r - cell);
    // exact ties prefer the cell closer to 1.00 (shift less)
    if (d < bestd - 1e-9 || (Math.abs(d - bestd) <= 1e-9 && Math.abs(cell - 1) < Math.abs(best - 1) - 1e-9)) {
      best = cell; bestd = d;
    }
  }
  return best;
}
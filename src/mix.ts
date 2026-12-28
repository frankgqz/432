// tempo matching (Frank 2026-12-27): "can we have the bpm for the purpose of
// the bpm normilzation to be more around the mid range, and then songs need
// only a slight speed up or decrease". the fold lifts the analyzer's octave
// guesses into the felt band (70 reads as 140, 220 reads as 110) and the
// ratio pulls each song to the target tempo - clamped by the rubber band.
export const MIX_TARGETS = [115, 128, 138];
// the bound ladder (Frank 2026-12-28: "5% 10% 20%") - each rung admits one
// more cell tier: 5% = ±5, 10% = ±5/±10, 20% = ±5/±10/±15/±20
export const MIX_BOUNDS = [Infinity, 0.05, 0.1, 0.2];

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
//
// 5% CELLS (Frank 2026-12-28: "songs to only shift by increments of 5%
// compared to their original bpm, so it can sit in these bake % more") -
// every ratio lands on a multiple of 0.05, so the matcher, the manual ±5%
// buttons and the bake cache all share one grid. the bound limits which
// cells are eligible (5% bound = 0.95/1.00/1.05 only).
export function snap5(ratio: number): number {
  return Math.round(ratio * 20) / 20;
}
export function mixRatio(bpm: number | null | undefined, target: number, bound: number): number {
  if (!bpm || bpm <= 0 || !target) return 1;
  const f = foldBpm(bpm);
  if (!f) return 1;
  const r = target / f;
  const lo = Math.max(0.5, 1 - bound);
  const hi = Math.min(2, 1 + bound);
  let best = 1, bestd = Math.abs(r - 1);
  for (let k = Math.ceil(lo * 20 - 1e-9); k <= Math.floor(hi * 20 + 1e-9); k++) {
    const cell = k / 20;
    const d = Math.abs(r - cell);
    // exact ties prefer the cell closer to 1.00 (shift less)
    if (d < bestd - 1e-9 || (Math.abs(d - bestd) <= 1e-9 && Math.abs(cell - 1) < Math.abs(best - 1) - 1e-9)) {
      best = cell; bestd = d;
    }
  }
  return best;
}
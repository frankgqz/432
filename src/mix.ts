// tempo matching (Frank 2026-12-27): "can we have the bpm for the purpose of
// the bpm normilzation to be more around the mid range, and then songs need
// only a slight speed up or decrease". the fold lifts the analyzer's octave
// guesses into the felt band (70 reads as 140, 220 reads as 110) and the
// ratio pulls each song to the target tempo - clamped by the rubber band.
export const MIX_TARGETS = [115, 128, 138];
export const MIX_BOUNDS = [Infinity, 0.04, 0.08, 0.2];

// the fold: trust the number inside 90-180, double/halve outside it
// (Frank: "if it's 70 it's treated as 140 as it's below the 90")
export function foldBpm(bpm: number): number {
  let b = bpm;
  if (!(b > 0)) return 0;
  while (b < 90) b *= 2;
  while (b > 180) b /= 2;
  return b;
}

// the play ratio for one song: target over its folded bpm, clamped into the
// rubber band (the band is the max stretch - beyond it the song plays nearer
// its own speed). 1 = leave alone
export function mixRatio(bpm: number | null | undefined, target: number, bound: number): number {
  if (!bpm || bpm <= 0 || !target) return 1;
  const f = foldBpm(bpm);
  if (!f) return 1;
  const r = target / f;
  if (bound === Infinity) return r;
  return Math.max(1 - bound, Math.min(1 + bound, r));
}
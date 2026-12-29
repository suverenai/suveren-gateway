/**
 * How much longer `fn` takes on four times the input: about 4 for a linear scan, about 16 for a quadratic one.
 *
 * For timing tests on hostile input. A fixed limit in milliseconds fails on a slow CI runner (windows-latest is several
 * times slower than a developer Mac) while the code is linear; the growth does not depend on the runner's speed. The
 * two sizes are measured in turn, best of `runs`, so a busy machine slows both alike.
 */
export function growthOnFourTimesTheInput(make: (scale: 1 | 4) => string, fn: (text: string) => unknown, runs = 11): { ratio: number; detail: string } {
  const small = make(1);
  const large = make(4);
  const time = (text: string) => { const t = performance.now(); fn(text); return performance.now() - t; };
  let bestSmall = Infinity;
  let bestLarge = Infinity;
  for (let i = 0; i < runs; i++) {
    bestSmall = Math.min(bestSmall, time(small));
    bestLarge = Math.min(bestLarge, time(large));
  }
  return {
    ratio: bestLarge / Math.max(bestSmall, 0.05),
    detail: `${small.length} chars took ${bestSmall.toFixed(2)} ms, ${large.length} chars took ${bestLarge.toFixed(2)} ms`,
  };
}

/** The limit for growthOnFourTimesTheInput: between linear (about 4; up to 6 seen on a throttled Mac) and quadratic (about 16; 15.7 seen). */
export const LINEAR_GROWTH_LIMIT = 10;

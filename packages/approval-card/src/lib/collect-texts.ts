/**
 * Every sentence a texts module can say: its strings, and what its functions return for a few sample arguments, read now (so a
 * `liveTexts` object has its ending resolved). Used by the tests that guard what the person reads (no promise of support, no
 * marker left in a sentence). Pure: no React, no network.
 */

const SAMPLES: unknown[][] = [
  ['Anna\'s iPhone', 'last week', 'Ann', 'abcd1234'],
  [3, 'x', 'y', 'z'],
  ['Ann', 'ann@example.com', 1, 2],
  [1],
  [],
];

export function collectTexts(root: unknown, depth = 0, seen = new Set<unknown>()): string[] {
  if (depth > 4 || root === null || root === undefined) return [];
  if (typeof root === 'string') return [root];
  if (typeof root === 'function') {
    const out: string[] = [];
    for (const args of SAMPLES) {
      try { out.push(...collectTexts((root as (...a: unknown[]) => unknown)(...args), depth + 1, seen)); } catch { /* another sample may fit */ }
    }
    return out;
  }
  if (typeof root !== 'object' || seen.has(root)) return [];
  seen.add(root);
  const out: string[] = [];
  for (const k of Object.keys(root as object)) {
    let v: unknown;
    try { v = (root as Record<string, unknown>)[k]; } catch { continue; }
    out.push(...collectTexts(v, depth + 1, seen));
  }
  return out;
}

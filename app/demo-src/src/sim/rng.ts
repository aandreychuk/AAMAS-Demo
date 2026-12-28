/** Seeded PRNG streams. Layout, demand, dispatch and the policy never share a stream. */
export type Random = () => number;

export function mulberry32(seed: number): Random {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffled<T>(values: readonly T[], random: Random): T[] {
  const result = values.slice();
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

export function pickInt(random: Random, maxExclusive: number): number {
  return Math.floor(random() * maxExclusive);
}

/** Sample an index from non-negative weights; returns -1 when the total weight is zero. */
export function pickWeighted(random: Random, weights: readonly number[]): number {
  let total = 0;
  for (const weight of weights) total += weight > 0 ? weight : 0;
  if (total <= 0) return -1;
  let value = random() * total;
  let lastPositive = -1;
  for (let index = 0; index < weights.length; index++) {
    const weight = weights[index] > 0 ? weights[index] : 0;
    if (weight === 0) continue;
    lastPositive = index;
    if (value < weight) return index;
    value -= weight;
  }
  // Even when floating point rounds the draw up to total, zero means excluded.
  return lastPositive;
}

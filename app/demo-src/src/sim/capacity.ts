import type { ScenarioPreset } from './presets.ts';
import type { TrialResult, TrialWindow } from './trial.ts';
export type Candidate = { robots: number; arms: number; rate: number };
export type Search = {
  goal: 'fleet' | 'rate'; model: 'bfs' | 'dmm' | 'tmm'; window: TrialWindow; seeds: number[];
  candidates: Candidate[]; armCost: number; preset: ScenarioPreset;
};
export type Verification = Candidate & { window: TrialWindow };
export type LiveCheck = { start: number; until: number; model: string; choice: Verification; result?: TrialResult; interrupted?: string };
export type Row = { index: number; seed: number; result: TrialResult };
export type Estimate = ReturnType<typeof compare>[number];

export function grid(min: number, max: number, step: number): number[] {
  if (![min, max, step].every(n => Number.isSafeInteger(n) && n > 0) || max < min || (max - min) / step > 100)
    throw new RangeError('Check range, positive step and sample count.');
  const values = [min];
  for (let i = min + step; i < max; i += step) values.push(i);
  if (max !== min) values.push(max);
  return values;
}

export function compare(search: Search, rows: Row[]) {
  return search.candidates.map((candidate, index) => {
    const results = rows.filter(row => row.index === index).map(row => row.result);
    const sum = (f: (r: TrialResult) => number) => results.reduce((total, r) => total + f(r), 0);
    const avg = (f: (r: TrialResult) => number) => results.length ? sum(f) / results.length : null;
    const arrivals = sum(r => r.arrivals);
    const complete = results.length === search.seeds.length;
    return { ...candidate, index, count: results.length, complete, stable: complete && results.every(r => r.stable),
      cost: candidate.robots + search.armCost * candidate.arms,
      throughput: avg(r => r.outRate), drift: avg(r => r.drift), peak: Math.max(0, ...results.map(r => r.peakQueue)),
      p95: results.length && results.every(r => r.p95 !== null) ? Math.max(...results.map(r => r.p95!)) : null,
      onTime: arrivals ? 1 - sum(r => r.overdue) / arrivals : null,
      passed: sum(r => Number(r.stable)), samples: arrivals, starvation: sum(r => r.inheritedLate),
      lowSample: results.some(r => r.arrivals < 20) };
  });
}

export function recommend(search: Search, rows: Row[]): Estimate | undefined {
  const valid = compare(search, rows).filter(c => c.stable);
  return valid.sort((a,b) => (search.goal === 'fleet' ? a.cost - b.cost : b.rate - a.rate)
    || (a.p95 ?? Infinity) - (b.p95 ?? Infinity) || a.index - b.index)[0];
}

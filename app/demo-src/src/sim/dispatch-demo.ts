import { decodePreset, isTripPolicy, type ScenarioPreset } from './presets.ts';
import type { StoragePolicy, TimedOrder, TripPolicy } from './types.ts';

export const DISPATCH_EXAMPLES = ['known', 'late'] as const;
export type DispatchExample = typeof DISPATCH_EXAMPLES[number];
export type DispatchDemo = Readonly<{
  schema: 'demo-aamas/dispatch-example-v1';
  example: DispatchExample;
  preset: ScenarioPreset;
  inputTrace: readonly TimedOrder[];
}>;

const LOCATIONS = Object.freeze([113, 93, 137, 225, 269, 357, 401, 489, 533, 621]);
const STOCK = Object.freeze(LOCATIONS.slice(0, 8).map((cell, product) => Object.freeze({ cell, product, remaining: 12 })));
const WEIGHTS = Object.freeze(Array<number>(8).fill(1));

export function demoPolicies(example: DispatchExample): readonly [TripPolicy, TripPolicy] {
  return example === 'known' ? ['single', 'planned'] : ['planned', 'adaptive'];
}

const arrival = (tick: number, quantity: number): TimedOrder => Object.freeze({
  tick, source: 'scheduled', lines: Object.freeze([Object.freeze({ code: 'A', quantity })]),
});

/** Exactly the same initial warehouse and immutable input for the two policies in each example. */
export function makeDispatchDemo(example: DispatchExample, tripPolicy: TripPolicy, storagePolicy: StoragePolicy): DispatchDemo {
  if (!demoPolicies(example).includes(tripPolicy)) throw new RangeError('This policy is not part of the example comparison.');
  const preset: ScenarioPreset = Object.freeze({
    schema: 'demo-aamas/preset-v1', width: 44, height: 33, agents: 3, storage: LOCATIONS, stock: STOCK,
    run: Object.freeze({ seed: 1, fillRatio: 0.8, maxTripsPerStation: 1, pickTicks: 3, popularityWindowTicks: 300,
      productCount: 8, tripPolicy, storagePolicy }),
    strategies: Object.freeze({ order: 'fifo', pallet: 'greedy', assignment: 'greedy' }),
    demand: Object.freeze({ demandPreset: 'manual', orderRate: 0, demandWeights: WEIGHTS, demandSwitchTick: 1000 }),
  });
  return Object.freeze({ schema: 'demo-aamas/dispatch-example-v1', example, preset,
    inputTrace: Object.freeze([arrival(0, 2), arrival(example === 'known' ? 0 : 44, 1)]) });
}

export function decodeDispatchDemo(value: unknown): DispatchDemo {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Expected a dispatch example.');
  const { schema, example, preset, inputTrace } = value as Record<string, unknown>;
  if (schema !== 'demo-aamas/dispatch-example-v1' || (example !== 'known' && example !== 'late')) {
    throw new RangeError('Expected a dispatch example v1.');
  }
  const supplied = decodePreset(preset);
  const policy = supplied.run.tripPolicy;
  if (!isTripPolicy(policy)) throw new RangeError('Expected an explicit trip policy.');
  const expected = makeDispatchDemo(example, policy, supplied.run.storagePolicy);
  if (JSON.stringify(supplied) !== JSON.stringify(decodePreset(expected.preset))
    || !Array.isArray(inputTrace) || inputTrace.length !== expected.inputTrace.length
    || inputTrace.some((value, i) => {
      const row = value as Partial<TimedOrder> | null;
      const canonical = expected.inputTrace[i];
      if (!row || row.tick !== canonical.tick || row.source !== canonical.source || row.lines?.length !== 1) return true;
      const line = row.lines[0];
      return !line || typeof line !== 'object' || !('code' in line) || line.code !== 'A' || line.quantity !== canonical.lines[0].quantity;
    })) {
    throw new RangeError('This example was edited. Load custom presets and input traces separately.');
  }
  return expected;
}

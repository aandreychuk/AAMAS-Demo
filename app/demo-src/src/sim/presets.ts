import { decodeFloor, type FloorPlan } from './floor.ts';
import { DEFAULT_PRODUCT_COUNT, MAX_PRODUCT_COUNT } from './catalog.ts';
import { mulberry32, shuffled } from './rng.ts';
import { presetPalletCount } from './layout.ts';
import { DEFAULT_POPULARITY_WINDOW_TICKS, MAX_POPULARITY_WINDOW_TICKS } from './parking.ts';
import type { Cell, DemandSettings, DispatchStrategy, OrderStrategy, PalletStrategy, SimConfig, TripPolicy } from './types.ts';
import { DEFAULT_PICK_TICKS, MAX_PICK_TICKS, MIN_PICK_TICKS, type SimSettings } from './scenario.ts';

import { validateFlow } from './orders.ts';
import { validateInbound, type InboundSettings } from './inbound.ts';
export type InitialStock = NonNullable<SimConfig['initialPallets']>;
export type RestartSettings = Pick<SimConfig, 'seed' | 'fillRatio' | 'storagePolicy' | 'maxTripsPerStation' | 'popularityWindowTicks' | 'pickTicks' | 'productCount' | 'tripPolicy' | 'denseStorage' | 'clearingPolicy' | 'stageNextPallet' | 'inbound'>;
export type PresetStrategies = { order: OrderStrategy; pallet: PalletStrategy; assignment: DispatchStrategy };
export const DEFAULT_STRATEGIES: PresetStrategies = { order: 'fifo', pallet: 'greedy', assignment: 'greedy' };
export type ScenarioPreset = {
  schema: 'demo-aamas/preset-v1' | 'demo-aamas/preset-v2';
  width: number;
  height: number;
  floor?: FloorPlan;
  agents: number;
  storage: readonly Cell[];
  /** null deliberately retains the seeded initial stock generator. */
  stock: InitialStock | null;
  run: RestartSettings;
  strategies: PresetStrategies;
  demand: DemandSettings;
};

export function seededStock(cells: Iterable<Cell>, seed: number, ratio: number, productCount = DEFAULT_PRODUCT_COUNT,
  mix?: readonly number[]): InitialStock {
  const sorted = [...cells].sort((a, b) => a - b);
  const counts = Array<number>(productCount).fill(0);
  const weighted = mix?.length === productCount && mix.some(n => n > 0);
  return shuffled(sorted, mulberry32(seed)).slice(0, presetPalletCount(sorted.length, ratio)).sort((a, b) => a - b)
    .map((cell, index) => {
      let product = index % productCount;
      if (weighted && index >= productCount) {
        for (let i = 0; i < counts.length; i++) {
          if (mix[i] * counts[product] > mix[product] * counts[i]) product = i;
        }
      }
      counts[product]++;
      return { cell, product, remaining: 12 };
    });
}

/** Validate the portable envelope on both sides; Simulator validates geometry and occupancy. */
export function decodePreset(value: unknown): ScenarioPreset {
  const object = (entry: unknown): Record<string, unknown> => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new TypeError('Expected preset fields.');
    return entry as Record<string, unknown>;
  };
  const integer = (entry: unknown, min: number, max: number, name: string): number => {
    if (typeof entry !== 'number' || !Number.isSafeInteger(entry) || entry < min || entry > max) {
      throw new RangeError(name + ': ' + min + '–' + max);
    }
    return entry;
  };
  const p = object(value);
  const width = integer(p.width, 1, 1000, 'Width'), height = integer(p.height, 1, 1000, 'Height');
  if (p.schema !== 'demo-aamas/preset-v2' &&
    (p.schema !== 'demo-aamas/preset-v1' || width !== 44 || height !== 33 || p.floor !== undefined)) {
    throw new Error('Expected a warehouse preset v1 (44 × 33) or v2 with floor plan.');
  }
  const floor = p.schema === 'demo-aamas/preset-v2' ? decodeFloor(width, height, p.floor) : undefined;
  const agents = integer(p.agents, 1, 1000, 'Agents');
  const r = object(p.run);
  const seed = integer(r.seed, 0, 0xffffffff, 'Seed');
  const maxTripsPerStation = integer(r.maxTripsPerStation, 1, 3, 'K');
  const productCount = integer(r.productCount === undefined ? DEFAULT_PRODUCT_COUNT : r.productCount,
    DEFAULT_PRODUCT_COUNT, MAX_PRODUCT_COUNT, 'Product count');
  const tripPolicy = r.tripPolicy;
  if (tripPolicy !== undefined && !isTripPolicy(tripPolicy)) throw new RangeError('Trip policy unavailable.');
  const denseStorage = r.denseStorage;
  if (denseStorage !== undefined && typeof denseStorage !== 'boolean') throw new RangeError('Dense storage must be on or off.');
  const stageNextPallet = r.stageNextPallet;
  if (stageNextPallet !== undefined && typeof stageNextPallet !== 'boolean') throw new RangeError('Stage the next pallet must be on or off.');
  const clearingPolicy = r.clearingPolicy;
  if (clearingPolicy !== undefined && !isClearingPolicy(clearingPolicy)) throw new RangeError('Clearing policy unavailable.');
  // Existing v1 presets did not specify packing time.
  const pickTicks = integer(r.pickTicks === undefined ? DEFAULT_PICK_TICKS : r.pickTicks,
    MIN_PICK_TICKS, MAX_PICK_TICKS, 'Packing time');
  const popularityWindowTicks = integer(
    r.popularityWindowTicks === undefined ? DEFAULT_POPULARITY_WINDOW_TICKS : r.popularityWindowTicks,
    1, MAX_POPULARITY_WINDOW_TICKS, 'Popularity window',
  );
  const fillRatio = r.fillRatio;
  if (typeof fillRatio !== 'number' || !Number.isFinite(fillRatio) || fillRatio <= 0 || fillRatio > 0.9) {
    throw new RangeError('Fill: 1–90%');
  }
  const storagePolicy = r.storagePolicy;
  if (storagePolicy !== 'original' && storagePolicy !== 'nearest' && storagePolicy !== 'station' && storagePolicy !== 'popularity') throw new RangeError('Storage strategy unavailable.');
  if (!Array.isArray(p.storage) || p.storage.length > width * height) throw new RangeError('Invalid storage list.');
  const storage = p.storage.map(cell => integer(cell, 0, width * height - 1, 'Storage cell'));
  if (!Array.isArray(p.stock) && p.stock !== null) throw new RangeError('Invalid stock list.');
  if (p.stock && p.stock.length > storage.length) throw new RangeError('Invalid stock list.');
  const stock = p.stock === null ? null : p.stock.map(entry => {
    const row = object(entry);
    return {
      cell: integer(row.cell, 0, width * height - 1, 'Pallet cell'),
      product: integer(row.product, 0, productCount - 1, 'Product'),
      remaining: integer(row.remaining, 1, 12, 'Units'),
    };
  });
  // Older v1 files omitted strategies entirely, or were saved before pallet choice was exposed.
  const strategy = p.strategies === undefined ? DEFAULT_STRATEGIES : object(p.strategies);
  const { order, pallet = DEFAULT_STRATEGIES.pallet, assignment } = strategy;
  if ((order !== 'fifo' && order !== 'distance' && order !== 'flow')
    || (pallet !== 'greedy' && pallet !== 'random')
    || (assignment !== 'greedy' && assignment !== 'hungarian')) {
    throw new RangeError('Dispatch strategy unavailable.');
  }
  const d = object(p.demand);
  const demandPreset = d.demandPreset;
  if (demandPreset !== 'uniform' && demandPreset !== 'bestseller' && demandPreset !== 'pareto'
    && demandPreset !== 'switch' && demandPreset !== 'weighted' && demandPreset !== 'manual'
    && demandPreset !== 'overlap-high' && demandPreset !== 'overlap-mid' && demandPreset !== 'overlap-low') {
    throw new RangeError('Invalid demand preset.');
  }
  const orderRate = d.orderRate;
  if (typeof orderRate !== 'number' || !Number.isFinite(orderRate) || orderRate < 0 || orderRate > 100_000) {
    throw new RangeError('Demand per 1000 ticks: 0–100000');
  }
  const demandSwitchTick = integer(d.demandSwitchTick ?? 1000, 0, Number.MAX_SAFE_INTEGER, 'Switch tick');
  const weights = d.demandWeights;
  if (!Array.isArray(weights) || weights.length !== productCount
    || weights.some(weight => typeof weight !== 'number' || !Number.isFinite(weight) || weight < 0)) {
    throw new RangeError('Demand needs ' + productCount + ' non-negative weights.');
  }
  return {
    schema: p.schema, width, height, ...(floor && { floor }), agents, storage, stock,
    run: { seed, maxTripsPerStation, fillRatio, storagePolicy, popularityWindowTicks, pickTicks, productCount,
      ...(r.inbound === undefined ? {} : { inbound: validateInbound(r.inbound as InboundSettings) }),
      ...(tripPolicy === undefined ? {} : { tripPolicy }),
      ...(denseStorage === undefined ? {} : { denseStorage }),
      ...(clearingPolicy === undefined ? {} : { clearingPolicy }),
      ...(stageNextPallet === undefined ? {} : { stageNextPallet: stageNextPallet && !denseStorage && maxTripsPerStation === 1 }) },
    strategies: { order, pallet, assignment },
    demand: { demandPreset, orderRate, demandWeights: [...weights], demandSwitchTick,
      ...(d.flow !== undefined && { flow: validateFlow(d.flow as NonNullable<DemandSettings['flow']>) }) },
  };
}

export function presetSettings(preset: ScenarioPreset): SimSettings {
  const { order, pallet, assignment } = preset.strategies;
  return { ...preset.run, ...preset.demand, orderStrategy: order, palletStrategy: pallet, dispatchStrategy: assignment,
    inbound: preset.run.inbound,
    initialPallets: preset.stock ?? undefined, inputTrace: undefined, tripPolicy: preset.run.tripPolicy,
    stageNextPallet: preset.run.stageNextPallet ?? false,
    denseStorage: preset.run.denseStorage ?? false, clearingPolicy: preset.run.clearingPolicy ?? 'auto' };
}

export function isTripPolicy(value: unknown): value is TripPolicy {
  return value === 'single' || value === 'planned' || value === 'adaptive';
}

export function isClearingPolicy(value: unknown): value is NonNullable<SimConfig['clearingPolicy']> {
  return value === 'auto' || value === 'serial' || value === 'parallel';
}

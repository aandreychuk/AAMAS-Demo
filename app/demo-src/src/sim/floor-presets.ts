import { rowStorage, type FloorSpec } from './floor.ts';
import { decodePreset, DEFAULT_STRATEGIES, type ScenarioPreset } from './presets.ts';
import { DEFAULT_PICK_TICKS } from './scenario.ts';

export const floorPresets = {
  compact: { name: 'Compact', width: 26, height: 18, agents: 24, products: 8, rate: 75, aisle: 0, shipping: 'right',
    supply: { capacity: 1440, leadTicks: 100, interval: 1800, targetFill: 80 } },
  split: { name: 'Split docks', width: 36, height: 27, agents: 52, products: 16, rate: 165, aisle: 12, shipping: 'left',
    supply: { capacity: 3000, leadTicks: 150, interval: 2400, targetFill: 80 } },
  central: { name: 'Central conveyor', width: 43, height: 33, agents: 80, products: 16, rate: 250, aisle: 0, shipping: 'interior',
    supply: { capacity: 4800, leadTicks: 180, interval: 2800, targetFill: 80 } },
  hub: { name: 'Regional hub', width: 52, height: 39, agents: 128, products: 32, rate: 360, aisle: 16, shipping: 'right',
    supply: { capacity: 8400, leadTicks: 200, interval: 3250, targetFill: 80 } },
  showcase: { name: 'Central cross-dock', width: 52, height: 39, agents: 100, products: 32, rate: 320, aisle: 0, shipping: 'custom',
    supply: { capacity: 8400, leadTicks: 200, interval: 3250, targetFill: 80 } },
} as const;

const showcaseWidth = 52;
const showcaseHeight = 39;
const showcaseCell = (x: number, y: number) => y * showcaseWidth + x;

function showcaseStorage(): number[] {
  const cells: number[] = [];
  const outerRows = Array.from({ length: showcaseHeight }, (_, y) => y).filter(y => y % 3 !== 1);
  for (const y of outerRows) {
    if (y === showcaseHeight - 1) {
      for (let x = 0; x <= 18; x++) cells.push(showcaseCell(x, y));
      for (let x = 32; x <= 48; x++) cells.push(showcaseCell(x, y));
      cells.push(showcaseCell(51, y));
    } else if (y === 0) {
      for (let x = 0; x <= 19; x++) cells.push(showcaseCell(x, y));
      for (let x = 31; x <= 51; x++) cells.push(showcaseCell(x, y));
    } else {
      for (let x = 1; x <= 18; x++) if (x !== 9) cells.push(showcaseCell(x, y));
      for (let x = 32; x <= 50; x++) if (x !== 41) cells.push(showcaseCell(x, y));
    }
  }
  for (let y = 3; y <= 17; y++) {
    if (y === 10) continue;
    for (const [from, to] of [[20, 21], [23, 24], [26, 27], [29, 30]]) {
      for (let x = from; x <= to; x++) cells.push(showcaseCell(x, y));
    }
  }
  return cells;
}

function showcasePreset(): ScenarioPreset {
  const belt = (x: number, y: number, dir: 'east' | 'north' | 'west') => ({ cell: showcaseCell(x, y), dir });
  const arms = [
    ...Array.from({ length: 9 }, (_, i) => ({ cell: showcaseCell(21 + i, 21), dir: 'north' as const })),
    ...[21, 22, 23, 24, 26, 27, 28, 29].map(x => ({ cell: showcaseCell(x, 25), dir: 'south' as const })),
    ...[21, 22, 23, 24, 26, 27, 28, 29].map(x => ({ cell: showcaseCell(x, 31), dir: 'north' as const })),
    ...[21, 22, 23, 24, 26, 27, 28, 29].map(x => ({ cell: showcaseCell(x, 35), dir: 'south' as const })),
  ];
  const belts = [
    ...Array.from({ length: 16 }, (_, i) => i + 23)
      .filter(y => y !== 23 && y !== 33)
      .map(y => belt(25, y, 'north')),
    ...[23, 33].flatMap(y => [
      ...[21, 22, 23, 24].map(x => belt(x, y, 'east')),
      belt(25, y, 'north'),
      ...[26, 27, 28, 29].map(x => belt(x, y, 'west')),
    ]),
  ];
  const floor = {
    shipping: 'custom' as const,
    arms,
    belts,
    inlets: Array.from({ length: 11 }, (_, i) => showcaseCell(20 + i, 0)),
    repair: showcaseCell(50, showcaseHeight - 1),
    walls: [],
  };
  return decodePreset({
    schema: 'demo-aamas/preset-v2', width: showcaseWidth, height: showcaseHeight, floor,
    agents: 100, storage: showcaseStorage(), stock: null,
    run: { seed: 7, fillRatio: 0.9, maxTripsPerStation: 1, pickTicks: DEFAULT_PICK_TICKS,
      inbound: floorPresets.showcase.supply, stageNextPallet: true, storagePolicy: 'station',
      tripPolicy: 'adaptive', productCount: floorPresets.showcase.products },
    strategies: { ...DEFAULT_STRATEGIES, order: 'flow' },
    demand: { demandPreset: 'uniform', orderRate: floorPresets.showcase.rate,
      demandWeights: Array(floorPresets.showcase.products).fill(1) },
  });
}

export function floorPreset(key: keyof typeof floorPresets): ScenarioPreset {
  if (key === 'showcase') return showcasePreset();
  const { width, height, agents, products, rate, shipping, aisle, supply } = floorPresets[key];
  const rows = Array.from({ length: height - 2 }, (_, i) => i);
  const arms = rows.map(i => i + 1).filter(y => key === 'hub' || (key === 'compact' ? y % 3 !== 0 : y % 5 !== 0));
  const inlets = rows.filter(y => y % (key === 'compact' ? 4 : 3) === 1)
    .map(y => y * width + (shipping === 'right' ? 0 : width - 1));
  if (key === 'split') for (const x of [11, 23]) inlets.push(x, x + width * (height - 1));
  const paired = rows.filter(y => y >= 3 && y % 2 === 1);
  const spec: FloorSpec = { width, height, floor: shipping === 'interior'
    ? { shipping, beltX: Math.floor(width / 2), left: paired, right: [...paired],
      inlets: inlets.flatMap(c => [c, c - width + 1]) }
    : { shipping, arms, inlets } };
  return decodePreset({ schema: 'demo-aamas/preset-v2', ...spec, agents, storage: rowStorage(spec, aisle), stock: null,
    run: { seed: 7, fillRatio: 0.9, maxTripsPerStation: 1, pickTicks: DEFAULT_PICK_TICKS,
      inbound: supply, stageNextPallet: true, storagePolicy: 'nearest', tripPolicy: 'adaptive', productCount: products },
    strategies: { ...DEFAULT_STRATEGIES, order: 'flow' },
    demand: { demandPreset: 'uniform', orderRate: rate, demandWeights: Array(products).fill(1) },
  });
}

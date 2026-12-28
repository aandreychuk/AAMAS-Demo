import { customLayout, customWalls, decodeCustom, footprint, type CustomPlan } from './custom-floor.ts';
import type { WarehouseLayout, LayoutServiceCell } from './scenario.ts';
import type { ScenarioPreset } from './presets.ts';

export const MIN_WIDTH = 18, MAX_WIDTH = 64, MIN_HEIGHT = 12, MAX_HEIGHT = 48;
export type EdgePlan = {
  shipping: 'left' | 'right';
  /** Each row has a dock, arm, carton and a tap into the shared through belt. */
  arms: number[];
  /** Perimeter cells, encoded using the preset width. */
  inlets: number[];
};
export type InteriorPlan = {
  shipping: 'interior';
  beltX: number;
  left: number[];
  right: number[];
  inlets: number[];
};
export type FloorPlan = EdgePlan | InteriorPlan | CustomPlan;
export type FloorSpec = { width: number; height: number; floor: FloorPlan };

export function lanes(width: number, shipping: EdgePlan['shipping']) {
  const dir = shipping === 'right' ? 1 : -1;
  const inlet = dir === 1 ? 0 : width - 1;
  const belt = width - 1 - inlet;
  return { dir, inlet, belt, box: belt - dir, arm: belt - 2 * dir, dock: belt - 3 * dir };
}

// Leave room for a station, a service aisle and the perimeter on each side.
export const BELT_MARGIN = 6;
export const FIRST_INTERIOR_ROW = 2;
export function beltStart(floor?: FloorPlan): number {
  return floor?.shipping === 'interior' ? Math.min(...floor.left, ...floor.right) : 0;
}
export function beltColumn(width: number, floor: FloorPlan) {
  if (floor.shipping === 'custom') return 0; // Free plans use a directed graph instead of a single column.
  return floor.shipping === 'interior' ? floor.beltX : lanes(width, floor.shipping).belt;
}
export function banks({ width, floor }: FloorSpec) {
  if (floor.shipping === 'custom') throw new Error('Custom plans use individual arm tiles.');
  const belt = beltColumn(width, floor);
  const bank = (dir: 1 | -1, rows: number[]) => ({
    dir, rows, dock: belt - 3 * dir, arm: belt - 2 * dir, box: belt - dir,
  });
  if (floor.shipping === 'interior') return [bank(1, floor.left), bank(-1, floor.right)];
  return [bank(floor.shipping === 'right' ? 1 : -1, floor.arms)];
}

export function refillSide({ width, height, floor }: FloorSpec, cell: number) {
  if (floor.shipping === 'custom') return;
  if (floor.shipping !== 'interior') return inletSide(width, height, floor.shipping, cell);
  if (!Number.isSafeInteger(cell) || cell < 0 || cell >= width * height) return;
  const x = cell % width, y = Math.floor(cell / width);
  if (x === 0 && y < height - 2) return 'east';
  if (x === width - 1) return 'west';
  if (x < 3 || x > width - 4) return;
  if (y === 0) return 'south';
  if (y === height - 1 && Math.abs(x - floor.beltX) > 4) return 'north';
}

function inletSide(width: number, height: number, shipping: EdgePlan['shipping'], cell: number) {
  if (!Number.isSafeInteger(cell) || cell < 0 || cell >= width * height) return;
  const x = cell % width, y = Math.floor(cell / width);
  const { inlet, dir } = lanes(width, shipping);
  const col = (x - inlet) * dir;
  if (col === 0 && y < height - 2) return dir === 1 ? 'east' : 'west';
  if (col >= 3 && col <= width - 7) {
    if (y === 0) return 'south';
    if (y === height - 1) return 'north';
  }
}

export function decodeFloor(width: number, height: number, value: unknown): FloorPlan {
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height)
    || width < MIN_WIDTH || width > MAX_WIDTH || height < MIN_HEIGHT || height > MAX_HEIGHT) {
    throw new RangeError('Width ' + MIN_WIDTH + '–' + MAX_WIDTH + ', height ' + MIN_HEIGHT + '–' + MAX_HEIGHT + '.');
  }
  const input = (value ?? {}) as FloorPlan;
  if (input.shipping === 'custom') return decodeCustom({ width, height }, input);
  const { shipping, inlets } = input;
  const sorted = (cells: number[]) => [...cells].sort((a, b) => a - b);
  function rows(list: number[], min: number) {
    if (!Array.isArray(list) || list.length > height - 1 - min || new Set(list).size !== list.length
      || list.some(y => !Number.isSafeInteger(y) || y < min || y >= height - 1)) {
      throw new RangeError('Choose distinct arm rows clear of the end aisles.');
    }
    return sorted(list);
  }
  let floor: FloorPlan;
  if (shipping === 'interior') {
    const { beltX } = input;
    if (!Number.isInteger(beltX) || beltX < BELT_MARGIN || beltX >= width - BELT_MARGIN) {
      throw new RangeError('Leave room on both sides of the belt for arms and robot access.');
    }
    floor = { shipping, beltX, left: rows(input.left, FIRST_INTERIOR_ROW), right: rows(input.right, FIRST_INTERIOR_ROW), inlets };
  } else if (shipping === 'left' || shipping === 'right') {
    floor = { shipping, arms: rows(input.arms, 1), inlets };
  } else throw new RangeError('Choose a conveyor position.');
  if (!banks({ width, height, floor }).some(bank => bank.rows.length)) throw new RangeError('Place at least one picking arm.');
  if (!Array.isArray(inlets) || !inlets.length || inlets.length > 2 * (width + height)
    || new Set(inlets).size !== inlets.length || inlets.some(c => !refillSide({ width, height, floor }, c))) {
    throw new RangeError('Place refill docks on free perimeter cells, away from repair and shipping.');
  }
  return { ...floor, inlets: sorted(inlets) };
}

export function floorLayout({ width, height, floor }: FloorSpec): WarehouseLayout {
  const plan = decodeFloor(width, height, floor);
  if (plan.shipping === 'custom') return customLayout({ width, height, floor: plan });
  const spec = { width, height, floor: plan };
  const repairRight = plan.shipping === 'left';
  const service = (y: number) => ({ x: repairRight ? width - 1 : 0, y, accessSide: repairRight ? 'west' : 'east' });
  // Stable IDs run from the entrance to the exit, left before right at each row.
  const stations = banks(spec).flatMap(({ dir, dock, rows }) => rows.map(y =>
    ({ x: dock, y, accessSide: dir === 1 ? 'west' : 'east' })))
    .sort((a, b) => a.y - b.y || a.x - b.x).map((s, id) => ({ ...s, id }));
  const reloadStations: LayoutServiceCell[] = plan.inlets.map((cell, id) => ({
    x: cell % width, y: Math.floor(cell / width), id, accessSide: refillSide(spec, cell),
  }));
  return { schema: 'demo-aamas/floor-v1', width, height, floor: plan, stations, reloadStations,
    repairStation: service(height - 1), towDepot: service(height - 2), storageLocations: [] };
}

export function presetLayout(preset: ScenarioPreset, legacy: WarehouseLayout): WarehouseLayout {
  const { width, height, floor } = preset;
  const layout = floor ? floorLayout({ width, height, floor }) : legacy;
  return { ...layout, storageLocations: preset.storage.map(cell => ({ x: cell % width, y: Math.floor(cell / width) })) };
}

export function floorWalls({ width, height, floor }: FloorSpec): Set<number> {
  if (floor.shipping === 'custom') return customWalls({ width, height, floor });
  if (floor.shipping === 'interior') {
    const walls = new Set<number>();
    for (let y = beltStart(floor); y < height; y++) walls.add(y * width + floor.beltX);
    for (const { arm, box, rows } of banks({ width, height, floor })) {
      for (const y of rows) {
        walls.add(y * width + arm);
        walls.add(y * width + box);
      }
    }
    return walls;
  }
  const { inlet, dock, dir } = lanes(width, floor.shipping);
  const walls = new Set<number>();
  const inlets = new Set(floor.inlets);
  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let i = 1; i <= 3; i++) walls.add(row + dock + i * dir);
    if (!floor.arms.includes(y)) walls.add(row + dock);
    if (y < height - 2 && !inlets.has(row + inlet)) walls.add(row + inlet);
  }
  return walls;
}

export function storageAllowed({ width, height, floor }: FloorSpec, cell: number) {
  if (floor.shipping === 'custom') {
    const { taken, access } = footprint({ width, height, floor });
    return cell >= 0 && cell < width * height && !taken.has(cell) && !access.has(cell);
  }
  if (floor.shipping === 'interior') {
    const x = cell % width, y = Math.floor(cell / width);
    if (x < 2 || x > width - 3 || y < 0 || y >= height) return false;
    // Keep a cross aisle below the first station and a continuous service aisle on each bank.
    const clearance = (x < floor.beltX ? floor.left : floor.right).length ? 4 : 1;
    if (Math.abs(x - floor.beltX) <= clearance && y >= beltStart(floor) - 2) return false;
    return !floor.inlets.some(c => c === cell || (c < width ? c + width : c - width) === cell);
  }
  const { inlet, dir } = lanes(width, floor.shipping);
  const col = (cell % width - inlet) * dir;
  return cell >= 0 && cell < width * height && col >= 2 && col <= width - 6
    && !floor.inlets.some(c => c === cell || (c < width ? c + width : c - width) === cell);
}

export function rowStorage(spec: FloorSpec, aisleEvery = 0): number[] {
  const { width, height } = spec;
  const cells: number[] = [];
  for (let y = 0; y < height; y++) {
    // A single end row and pairs of racks separated by one permanent aisle.
    // Leave a through aisle inside both end rows, including partial rack pairs.
    if (y === height - 2 || (y !== height - 1 && y % 3 === 1)) continue;
    for (let x = 0; x < width; x++) {
      if (aisleEvery && (x + 1) % aisleEvery === 0) continue;
      const cell = y * width + x;
      if (storageAllowed(spec, cell)) cells.push(cell);
    }
  }
  return cells;
}

/** Legacy coordinates included two columns of decorative padding on the inbound side
 * and omitted the belt. Remove padding without moving stock relative to its docks. */
export type FloorDraft = Pick<ScenarioPreset, 'width' | 'height' | 'floor' | 'storage' | 'stock'>;
export function editableFloor(preset: FloorDraft): FloorDraft & FloorSpec {
  if (preset.floor) return { ...preset, floor: structuredClone(preset.floor) };
  const width = preset.width - 1, height = preset.height;
  const cell = (c: number) => Math.floor(c / preset.width) * width + c % preset.width - 2;
  const rows = Array.from({ length: height - 2 }, (_, i) => i);
  return { ...preset, width,
    floor: { shipping: 'right', arms: rows.map(y => y + 1), inlets: rows.map(y => y * width) },
    storage: preset.storage.map(cell), stock: preset.stock?.map(p => ({ ...p, cell: cell(p.cell) })) ?? null };
}

import type { WarehouseLayout } from './scenario.ts';

export const directions = ['east', 'north', 'west', 'south'] as const;
export type Direction = typeof directions[number];
export type Tile = { cell: number; dir: Direction };
export type CustomPlan = {
  shipping: 'custom';
  arms: Tile[]; // Anchor at the arm. Direction goes from drop-off to belt.
  belts: Tile[];
  inlets: number[];
  repair: number | null;
  walls: number[];
};
export type Size = { width: number; height: number };
export type CustomSpec = Size & { floor: CustomPlan };
export const vectors = {
  east: { dx: 1, dy: 0 }, west: { dx: -1, dy: 0 },
  north: { dx: 0, dy: 1 }, south: { dx: 0, dy: -1 },
} as const;
export function offset({ width, height }: Size, cell: number, dir: Direction, steps = 1) {
  const { dx, dy } = vectors[dir];
  const x = cell % width + steps * dx, y = Math.floor(cell / width) + steps * dy;
  return x >= 0 && x < width && y >= 0 && y < height ? y * width + x : -1;
}

export function inward({ width, height }: Size, c: number): Direction | undefined {
  const x = c % width, y = Math.floor(c / width);
  if (x === 0) return 'east';
  if (x === width - 1) return 'west';
  if (y === 0) return 'north';
  if (y === height - 1) return 'south';
}

// Layout files use screen coordinates for approach names. The 3D view shows row zero at the bottom.
export function approach(dir: Direction) {
  return dir === 'north' ? 'south' : dir === 'south' ? 'north' : dir;
}
export const opposite = (dir: Direction) => directions[(directions.indexOf(dir) + 2) % 4];

export function stationTiles(size: Size, tile: Tile) {
  const at = (n: number) => offset(size, tile.cell, tile.dir, n);
  return { entry: at(-2), dock: at(-1), arm: tile.cell, box: at(1), tap: at(2) };
}
export function repairTiles(size: Size, cell: number) {
  const dir = inward(size, cell);
  if (!dir) return;
  const vertical = dir === 'west' || dir === 'east';
  const along = vertical ? 'south' : 'west';
  let depot = offset(size, cell, along);
  if (depot < 0 || inward(size, depot) !== dir) depot = offset(size, cell, opposite(along));
  return { cell, depot, dir, entry: offset(size, cell, dir), towEntry: offset(size, depot, dir) };
}

export class PlanError extends Error {
  readonly cells: number[];
  constructor(message: string, ...cells: number[]) {
    super(message);
    this.cells = cells.filter(c => c >= 0);
  }
}

export function footprint(spec: CustomSpec) {
  const { floor } = spec;
  const taken = new Set<number>(), access = new Set<number>(), taps = new Set<number>();
  function reserve(c: number) {
    if (taken.has(c)) throw new PlanError('Equipment overlaps. Erase the occupied cell first.', c);
    taken.add(c);
  }
  for (const c of floor.walls) reserve(c);
  for (const { cell } of floor.belts) reserve(cell);
  for (const c of floor.inlets) {
    const dir = inward(spec, c);
    if (!dir) throw new PlanError('Refill docks must face inward from the perimeter.', c);
    reserve(c);
    access.add(offset(spec, c, dir));
  }
  if (floor.repair !== null) {
    const r = repairTiles(spec, floor.repair);
    if (!r) throw new PlanError('Place the repair station on an edge.', floor.repair);
    reserve(r.cell); reserve(r.depot);
    access.add(r.entry); access.add(r.towEntry);
  }
  for (const tile of floor.arms) {
    const { entry, dock, arm, box, tap } = stationTiles(spec, tile);
    if (entry < 0 || tap < 0) throw new PlanError('Leave two cells on each side of the arm. Press R to rotate.', arm);
    reserve(dock); reserve(arm); reserve(box);
    access.add(entry);
    taps.add(tap);
  }
  const belts = new Set(floor.belts.map(t => t.cell));
  for (const c of access) if (taken.has(c) || taps.has(c)) throw new PlanError('Leave the robot approach open.', c);
  for (const c of taps) if (taken.has(c) && !belts.has(c)) throw new PlanError('Leave space for the belt after the carton.', c);
  return { taken, access, taps, belts };
}

export function inspectPlan(spec: CustomSpec) {
  const { floor } = spec;
  const cells = footprint(spec);
  const next = new Map(floor.belts.map(t => [t.cell, offset(spec, t.cell, t.dir)]));
  const done = new Set<number>();
  for (const start of [...cells.taps, ...next.keys()]) {
    const path = new Set<number>();
    let c = start;
    while (c >= 0 && !done.has(c)) {
      if (path.has(c)) throw new PlanError('Conveyor loop. Redirect the marked tiles to an exit.', ...path);
      if (!next.has(c)) throw new PlanError('Connect the marked gap to a belt or draw a route out of the warehouse.', c);
      path.add(c);
      c = next.get(c)!;
    }
    for (const id of path) done.add(id);
  }
  if (!floor.arms.length) throw new PlanError('Place at least one arm.');
  if (!floor.inlets.length) throw new PlanError('Place a refill dock on the perimeter.');
  if (floor.repair === null) throw new PlanError('Place a repair station on the perimeter.');
  return cells;
}

export function decodeCustom(size: Size, input: CustomPlan): CustomPlan {
  const max = size.width * size.height;
  function cell(c: number): number {
    if (!Number.isSafeInteger(c) || c < 0 || c >= max) throw new PlanError('Cell outside the warehouse.');
    return c;
  }
  function list<T>(items: T[], check: (v: T) => T) {
    if (!Array.isArray(items) || items.length > max) throw new PlanError('Invalid floor data.');
    return items.map(check);
  }
  function tile(v: Tile) {
    if (!v || !directions.includes(v.dir)) throw new PlanError('Invalid direction.');
    return { cell: cell(v.cell), dir: v.dir };
  }
  const floor: CustomPlan = { shipping: 'custom', arms: list(input.arms, tile), belts: list(input.belts, tile),
    walls: list(input.walls, cell), inlets: list(input.inlets, cell), repair: cell(input.repair!) };
  inspectPlan({ ...size, floor });
  return floor;
}

export function customLayout(spec: CustomSpec): WarehouseLayout {
  const { width, height, floor } = spec;
  const service = (c: number, dir: Direction, id?: number) =>
    ({ id, x: c % width, y: Math.floor(c / width), accessSide: approach(dir) });
  const r = repairTiles(spec, floor.repair!)!;
  return { schema: 'demo-aamas/floor-v1', width, height, floor, storageLocations: [],
    stations: floor.arms.map((t, id) => service(stationTiles(spec, t).dock, opposite(t.dir), id)),
    reloadStations: floor.inlets.map((c, id) => service(c, inward(spec, c)!, id)),
    repairStation: service(r.cell, r.dir), towDepot: service(r.depot, r.dir) };
}

export function customWalls(spec: CustomSpec) {
  const walls = new Set([...spec.floor.walls, ...spec.floor.belts.map(t => t.cell)]);
  for (const tile of spec.floor.arms) {
    const { arm, box } = stationTiles(spec, tile);
    walls.add(arm); walls.add(box);
  }
  return walls;
}

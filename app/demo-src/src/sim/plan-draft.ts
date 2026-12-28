import { banks, beltColumn, beltStart, editableFloor, type FloorDraft } from './floor.ts';
import { directions, footprint, inward, offset, PlanError, repairTiles, stationTiles,
  type CustomPlan, type CustomSpec, type Direction, type Tile } from './custom-floor.ts';

export type Draft = CustomSpec & { storage: Set<number>; stock: FloorDraft['stock'] };
export type Tool = 'arm' | 'belt' | 'rack' | 'wall' | 'refill' | 'repair' | 'erase';

export function blankPlan(width: number, height: number): Draft {
  return { width, height, storage: new Set(), stock: null, floor: {
    shipping: 'custom', arms: [], belts: [], walls: [], inlets: [], repair: null,
  } };
}

export function asCustom(input: FloorDraft): Draft {
  const spec = editableFloor(input);
  const { width, height, floor, stock, storage } = spec;
  if (floor.shipping === 'custom') return { width, height, floor, stock, storage: new Set(storage) };
  const belt = beltColumn(width, floor);
  const start = beltStart(floor);
  const result = blankPlan(width, height);
  result.storage = new Set(storage);
  result.stock = stock;
  for (let y = start; y < height; y++) result.floor.belts.push({ cell: y * width + belt, dir: 'north' });
  for (const bank of banks(spec)) for (const y of bank.rows) {
    result.floor.arms.push({ cell: y * width + bank.arm, dir: bank.dir === 1 ? 'east' : 'west' });
  }
  result.floor.inlets = [...floor.inlets];
  result.floor.repair = (height - 1) * width + (floor.shipping === 'left' ? width - 1 : 0);
  return result;
}

export function resizePlan(source: Draft, width: number, height: number): Draft {
  const draft = blankPlan(width, height);
  const map = (c: number, edge = false) => {
    let x = c % source.width, y = Math.floor(c / source.width);
    if (edge && x === source.width - 1) x = width - 1;
    if (edge && y === source.height - 1) y = height - 1;
    return x >= width || y >= height ? -1 : y * width + x;
  };
  for (const c of source.storage) if (map(c) >= 0) draft.storage.add(map(c));
  draft.stock = source.stock?.map(p => ({ ...p, cell: map(p.cell) })).filter(p => p.cell >= 0) ?? null;
  // Shrinking clips equipment as a unit. Recheck unfinished belt runs after resizing.
  const add = (tool: Tool, c: number, dir: Direction = 'east') => {
    if (c < 0) return;
    try { paintTile(draft, tool, c, dir); }
    catch (error) { if (!(error instanceof PlanError)) throw error; }
  };
  if (source.floor.repair !== null) add('repair', map(source.floor.repair, true));
  for (const c of source.floor.inlets) add('refill', map(c, true));
  for (const t of source.floor.arms) add('arm', map(t.cell), t.dir);
  for (const t of source.floor.belts) add('belt', map(t.cell), t.dir);
  for (const c of source.floor.walls) add('wall', map(c));
  return draft;
}

export function covers(spec: CustomSpec, arm: Tile, c: number) {
  const { dock, box } = stationTiles(spec, arm);
  return arm.cell === c || dock === c || box === c;
}

/** Geometry takes precedence over rack slots. Only explicit erase replaces other machines. */
export function paintTile(draft: Draft, tool: Tool, cell: number, dir: Direction) {
  if (cell < 0 || cell >= draft.width * draft.height) return;
  const f = draft.floor;
  if (tool === 'erase') {
    draft.storage.delete(cell);
    f.arms = f.arms.filter(t => !covers(draft, t, cell));
    f.belts = f.belts.filter(t => t.cell !== cell);
    f.inlets = f.inlets.filter(c => c !== cell);
    f.walls = f.walls.filter(c => c !== cell);
    if (f.repair !== null && (cell === f.repair || cell === repairTiles(draft, f.repair)?.depot)) f.repair = null;
    return;
  }
  const plan: CustomPlan = { ...f };
  if (tool === 'arm') plan.arms = [...f.arms.filter(t => t.cell !== cell), { cell, dir }];
  if (tool === 'belt') plan.belts = [...f.belts.filter(t => t.cell !== cell), { cell, dir }];
  if (tool === 'refill' && !f.inlets.includes(cell)) plan.inlets = [...f.inlets, cell];
  if (tool === 'wall' && !f.walls.includes(cell)) plan.walls = [...f.walls, cell];
  if (tool === 'repair') plan.repair = cell;
  const { taken, access, taps } = footprint({ ...draft, floor: plan });
  if (tool === 'rack') {
    if (taken.has(cell) || access.has(cell) || taps.has(cell)) throw new PlanError('Reserved for equipment or access.', cell);
    draft.storage.add(cell);
    return;
  }
  draft.floor = plan;
  for (const c of [...taken, ...access, ...taps]) draft.storage.delete(c);
}

/** Complete only unfinished ends. Existing arrows and rack slots are never overwritten. */
export function connectBelts(draft: Draft) {
  const { taken, access, taps } = footprint(draft);
  const next = new Map(draft.floor.belts.map(t => [t.cell, offset(draft, t.cell, t.dir)]));
  const exits = new Set<number>();
  function reachesExit(c: number) {
    const visited = new Set<number>();
    while (c >= 0 && !exits.has(c)) {
      if (visited.has(c)) throw new PlanError('Erase or redirect the loop before connecting.', ...visited);
      if (!next.has(c)) return false;
      visited.add(c);
      c = next.get(c)!;
    }
    for (const id of visited) exits.add(id);
    return true;
  }
  for (const c of next.keys()) reachesExit(c);
  const starts = new Set([...next.values(), ...taps]);
  for (const start of starts) {
    if (start < 0 || next.has(start)) continue;
    const queue = [start];
    const parent = new Map<number, Tile>();
    let end: Tile | undefined;
    for (let i = 0; i < queue.length && !end; i++) {
      const c = queue[i];
      if (taken.has(c) || access.has(c) || draft.storage.has(c)) continue;
      for (const dir of directions) {
        const dest = offset(draft, c, dir);
        if (dest < 0 || exits.has(dest)) { end = { cell: c, dir }; break; }
        if (parent.has(dest) || dest === start || taken.has(dest)) continue;
        queue.push(dest);
        parent.set(dest, { cell: c, dir });
      }
    }
    if (!end) throw new PlanError('No clear route. Erase an obstruction or redirect the final arrow.', start);
    while (end) {
      draft.floor.belts.push(end);
      exits.add(end.cell);
      taken.add(end.cell);
      next.set(end.cell, offset(draft, end.cell, end.dir));
      end = parent.get(end.cell);
    }
    for (const c of next.keys()) reachesExit(c);
  }
}

import type { GridMap } from './grid.ts';

export type DenseRequest = { kind: 'pickup'; palletCell: number; stationCell: number }
  | { kind: 'travel'; source: number; target: number };
export type DenseInput = {
  map: GridMap; parked: Int32Array; storageCells: readonly number[];
  blockedPalletIds: ReadonlySet<number>; unavailableDestinations: ReadonlySet<number>;
  robots: readonly { id: number; cell: number }[]; fixedRobotCells?: ReadonlySet<number>;
  request: DenseRequest; maxStates?: number; maxDepth?: number;
  maxTransitions?: number; maxWave?: number; grabTicks?: number; parkTicks?: number;
};
export type DenseMove = {
  robotId: number; palletId: number; from: number; to: number;
  approach: readonly number[]; carry: readonly number[]; ticks: number;
};
export type DensePlan = {
  status: 'clear' | 'found' | 'no-plan' | 'budget'; waves: readonly (readonly DenseMove[])[];
  explored: number; ticks: number; capped: boolean;
};

function paths(map: GridMap, start: number, pass: (cell: number) => boolean): Int32Array {
  const parent = new Int32Array(map.size).fill(-1);
  parent[start] = start;
  const queue = [start];
  for (let i = 0; i < queue.length; i++) for (const cell of map.neighbors(queue[i])) {
    if (parent[cell] >= 0 || !pass(cell)) continue;
    parent[cell] = queue[i];
    queue.push(cell);
  }
  return parent;
}

function route(parents: Int32Array, target: number): number[] {
  const path = [target];
  while (parents[target] !== target) {
    target = parents[target];
    path.push(target);
  }
  return path.reverse();
}

type State = { parked: Int32Array; cells: number[]; ticks: number; depth: number; waves: DenseMove[][] };
type Candidate = { move: DenseMove; robot: number; footprint: Set<number> };

class Open {
  private nodes: State[] = [];
  get size(): number { return this.nodes.length; }
  add(state: State): void {
    const a = this.nodes;
    let i = a.length;
    a.push(state);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p].ticks <= state.ticks) break;
      a[i] = a[p]; i = p;
    }
    a[i] = state;
  }
  take(): State {
    const a = this.nodes, top = a[0], last = a.pop()!;
    if (!a.length) return top;
    let i = 0;
    while (2 * i + 1 < a.length) {
      let j = 2 * i + 1;
      if (j + 1 < a.length && a[j + 1].ticks < a[j].ticks) j++;
      if (a[j].ticks >= last.ticks) break;
      a[i] = a[j]; i = j;
    }
    a[i] = last;
    return top;
  }
}

/**
 * Bounded uniform-cost search over parked configurations and robot endpoints.
 * Each wave has a collision-free witness with stationary non-participants,
 * full disjoint approach/carry footprints and synchronized wave boundaries.
 * Witnesses are not commands to MAPF or a guarantee about its chosen moves.
 * Completeness/optimality only within the configured depths/waves, the supplied
 * parking candidates and one deterministic shortest route per leg.
 */
export function planDenseClearance(input: DenseInput): DensePlan {
  const { map, request } = input;
  const fixed = input.fixedRobotCells ?? new Set<number>();
  const bound = (value: number | undefined, fallback: number, max: number) => {
    const n = value ?? fallback;
    if (!Number.isSafeInteger(n) || n < 1 || n > max) throw new RangeError('Invalid dense planning budget');
    return n;
  };
  const maxStates = bound(input.maxStates, 300, 100000);
  const maxDepth = bound(input.maxDepth, 4, 50);
  const maxTransitions = bound(input.maxTransitions, 6000, 1000000);
  const maxWave = bound(input.maxWave, 3, 10);
  const dwell = bound(input.grabTicks, 2, 1000) + bound(input.parkTicks, 2, 1000);
  const robots = [...input.robots].sort((a, b) => a.id - b.id);
  const source = request.kind === 'pickup' ? request.palletCell : request.source;
  const target = request.kind === 'pickup' ? request.stationCell : request.target;
  const valid = (cell: number) => Number.isSafeInteger(cell) && cell >= 0 && cell < map.size && !map.walls[cell];
  const initial: State = { parked: input.parked.slice(), cells: robots.map(r => r.cell), ticks: 0, depth: 0, waves: [] };
  if (initial.parked.length !== map.size || !valid(source) || !valid(target)
    || initial.cells.some(c => !valid(c) || fixed.has(c)) || new Set(initial.cells).size !== robots.length
    || new Set(robots.map(r => r.id)).size !== robots.length) throw new RangeError('Invalid dense planning state');
  const parking = [...new Set(input.storageCells)].filter(c => valid(c) && !map.service[c]
    && c !== source && c !== target && !input.unavailableDestinations.has(c)).sort((a, b) => a - b);
  const opens = (s: State) => {
    if (source !== target && s.parked[target] >= 0) return false;
    return paths(map, source, c => (!map.service[c] || c === target) && s.parked[c] < 0)[target] >= 0;
  };
  if (opens(initial)) return { status: 'clear', waves: [], explored: 0, ticks: 0, capped: false };
  let explored = 0, transitions = 0, routeSearches = 0, capped = false;
  let best: State | undefined;
  const queue = new Open();
  const key = (s: State) => s.depth + ':' + s.parked.join(',') + '|' + s.cells.join(',');
  const known = new Map<string, number>();
  const put = (s: State) => {
    if (best && s.ticks >= best.ticks) return;
    if (opens(s)) { best = s; return; }
    const identity = key(s);
    if ((known.get(identity) ?? Infinity) <= s.ticks) return;
    known.set(identity, s.ticks);
    queue.add(s);
  };
  put(initial);
  while (queue.size) {
    if (explored >= maxStates || transitions >= maxTransitions) { capped = true; break; }
    const s = queue.take();
    if (best && s.ticks >= best.ticks) break;
    if (known.get(key(s)) !== s.ticks) continue;
    explored++;
    if (s.depth >= maxDepth) continue;
    const candidates: Candidate[] = [];
    // Stationary robots are obstacles even for empty approaches. This is
    // conservative for robots that could move aside, but gives executable waves.
    enumerate: for (let r = 0; r < robots.length; r++) {
      if (++routeSearches > maxTransitions) { capped = true; break; }
      const occupied = new Set(fixed);
      for (let j = 0; j < s.cells.length; j++) if (j !== r) occupied.add(s.cells[j]);
      const allowed = (cell: number) => !map.service[cell] && !occupied.has(cell);
      const empty = paths(map, s.cells[r], allowed);
      for (let from = 0; from < map.size; from++) {
        const palletId = s.parked[from];
        if (palletId < 0 || empty[from] < 0 || !allowed(from) || input.blockedPalletIds.has(palletId)
          || (request.kind === 'pickup' && from === source)) continue;
        if (++routeSearches > maxTransitions) { capped = true; break enumerate; }
        const carry = paths(map, from, c => allowed(c) && s.parked[c] < 0);
        const approach = route(empty, from);
        for (const to of parking) {
          if (to === from || carry[to] < 0) continue;
          if (candidates.length >= Math.min(maxTransitions, 2000)) { capped = true; break enumerate; }
          const path = route(carry, to);
          const move = { robotId: robots[r].id, palletId, from, to, approach, carry: path,
            ticks: approach.length + path.length - 2 + dwell };
          candidates.push({ move, robot: r, footprint: new Set([...approach, ...path]) });
        }
      }
    }
    candidates.sort((a, b) => a.move.ticks - b.move.ticks || a.robot - b.robot
      || a.move.from - b.move.from || a.move.to - b.move.to);
    const visit = (offset: number, wave: Candidate[], cells: ReadonlySet<number>, time: number): void => {
      if (wave.length) {
        if (transitions >= maxTransitions) { capped = true; return; }
        transitions++;
        const parked = s.parked.slice(), endpoints = s.cells.slice();
        for (const { move, robot } of wave) {
          parked[move.from] = -1; parked[move.to] = move.palletId; endpoints[robot] = move.to;
        }
        put({ parked, cells: endpoints, ticks: time + s.ticks, depth: s.depth + wave.length,
          waves: [...s.waves, wave.map(x => x.move)] });
      }
      if (wave.length >= maxWave || s.depth + wave.length >= maxDepth) return;
      for (let i = offset; i < candidates.length; i++) {
        if (transitions >= maxTransitions) { capped = true; break; }
        const c = candidates[i], nextTime = Math.max(time, c.move.ticks);
        if (best && nextTime + s.ticks >= best.ticks) continue;
        if ([...c.footprint].some(cell => cells.has(cell))) continue;
        visit(i + 1, [...wave, c], new Set([...cells, ...c.footprint]), nextTime);
      }
    };
    visit(0, [], new Set(), 0);
  }
  return best ? { status: 'found', waves: best.waves, ticks: best.ticks, explored, capped }
    : { status: capped ? 'budget' : 'no-plan', waves: [], ticks: 0, explored, capped };
}

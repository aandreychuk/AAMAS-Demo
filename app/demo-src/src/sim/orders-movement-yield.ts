import type { Simulator } from './world.ts';
import type { MovementRequest, Robot } from './types.ts';

export const ORDERS_YIELD_AFTER = 12;
const ACTIONS = 5;
// With two overlapping deliveries per arm, clear a short queue before
// the next carrier arrives. These are hints only. PIBT validates each move.
const NORMAL = { threshold: ORDERS_YIELD_AFTER, maxChain: 4 };
const STAGING = { threshold: 4, maxChain: 8 };

type World = Pick<Simulator, 'map' | 'robots' | 'generation' | 'journal'> & { readonly adaptiveStaging?: boolean; readonly flowDispatch?: boolean };
type Watch = {
  trip: number;
  goal: number;
  loaded: number;
  recent: number[];
  delayed: number;
  stopped: number;
  retry: number;
  attempts: number;
};
type Move = { robotId: number; cell: number; action: number };
type Guidance = { moves: Move[]; delay: number; reason: 'stopped' | 'cycling' };

function travelling(robot: Robot, request: MovementRequest): boolean {
  return robot.state === 'moving' && robot.relocationId === undefined && !request.pinned[robot.id]
    && robot.cell !== request.goals[robot.id];
}

function sameLeg(watch: Watch, robot: Robot, request: MovementRequest): boolean {
  return watch.trip === robot.tripId && watch.goal === request.goals[robot.id] && watch.loaded === request.loaded[robot.id];
}

/** All first steps are occupied. Find a simple chain ending at a vacancy. */
function findChain(first: Move[], distance: Int32Array, reverse: boolean, maxChain: number,
  byCell: Map<number, Robot>, exits: (robot: Robot) => Move[]): Move[] | undefined {
  const queue = [{ choices: first, path: [] as Move[] }];
  const seen = new Set([first[0].robotId]);
  let fallback: Move[] | undefined;
  for (const { choices, path } of queue) {
    if (reverse) choices.reverse();
    for (const move of choices) {
      const occupant = byCell.get(move.cell);
      if (!occupant) {
        const chain = [...path, move];
        // Leave the next downhill step clear if possible. Otherwise two
        // robots can immediately reverse the maneuver.
        const side = distance[chain[1].cell];
        if (side < 0 || side >= distance[chain[0].cell]) return chain;
        fallback ??= chain;
        continue;
      }
      if (path.length + 1 >= maxChain || seen.has(occupant.id)) continue;
      seen.add(occupant.id);
      const onward = exits(occupant);
      if (onward.length) queue.push({ choices: onward, path: [...path, move] });
    }
  }
  return fallback;
}

/** Orders-only preference hints. PIBT still chooses and validates the joint step. */
export class OrdersMovementYield {
  private readonly includeStandby: boolean;
  constructor(includeStandby = true) { this.includeStandby = includeStandby; }
  private world: World | null = null;
  private generation = -1;
  private readonly watches = new Map<number, Watch>();
  private interventions = 0;

  get attempts(): number { return this.interventions; }

  private sync(world: World): void {
    if (world === this.world && world.generation === this.generation) return;
    this.world = world;
    this.generation = world.generation;
    this.watches.clear();
    this.interventions = 0;
  }

  observe(world: World, request: MovementRequest, next: Int32Array, guidance?: Guidance): void {
    this.sync(world);
    const { threshold } = world.adaptiveStaging ? STAGING : NORMAL;
    if (guidance) {
      const { moves, delay, reason } = guidance;
      const accepted = moves.every(move => next[move.robotId] === move.cell);
      const status = accepted ? 'Group moved' : 'Group move incomplete';
      const cause = reason === 'stopped' ? 'waiting' : 'revisiting cells';
      world.journal.add(request.tick, 'movement.yield', status + ' after ' + delay + ' ticks ' + cause, 'info',
        { robot: moves[0].robotId, target: moves[0].cell, chain: moves.length, delay, reason, accepted,
          robots: moves.map(move => move.robotId).join(',') });
    }
    for (const robot of world.robots) {
      const { id, cell } = robot;
      if (!travelling(robot, request) || next[id] === request.goals[id]) {
        this.watches.delete(id);
        continue;
      }
      let watch = this.watches.get(id);
      if (!watch || !sameLeg(watch, robot, request)) {
        watch = { trip: robot.tripId, goal: request.goals[id], loaded: request.loaded[id], recent: [cell],
          delayed: 0, stopped: 0, retry: 0, attempts: 0 };
        this.watches.set(id, watch);
      }
      // Count revisits as well as waits. A long detour through new cells is progress.
      if (watch.recent.includes(next[id])) watch.delayed++;
      else watch.delayed = 0;
      watch.stopped = next[id] === cell ? watch.stopped + 1 : 0;
      watch.recent.push(next[id]);
      if (watch.recent.length > threshold) watch.recent.shift();
      if (watch.retry) watch.retry--;
    }
  }

  adjust(world: World, request: MovementRequest, scores: Float32Array): Guidance | undefined {
    this.sync(world);
    const { threshold, maxChain } = world.adaptiveStaging ? STAGING : NORMAL;
    const { map, robots } = world;
    const roots: Robot[] = [];
    for (const [id, w] of this.watches) {
      const robot = robots[id];
      if (!w.retry && w.delayed >= threshold && travelling(robot, request) && sameLeg(w, robot, request)) {
        roots.push(robot);
      }
    }
    if (!roots.length) return undefined;
    // Break persistent ties in dense queues without consuming the order or
    // dispatch RNG. Joint planning still checks every move, including swaps.
    if (world.flowDispatch) for (const robot of roots) {
      if (this.watches.get(robot.id)!.delayed < 4 * threshold) continue;
      for (let action = 0; action < ACTIONS; action++) {
        let value = request.tick * 821 + robot.id * 19717 + action * 74749;
        value = Math.imul(value ^ (value >>> 15), 0x125511);
        value = Math.imul(value ^ (value >>> 13), 0x7654321);
        scores[robot.id * ACTIONS + action] += (value >>> 0) / 0x100000000 * .25;
      }
    }

    const byCell = new Map(robots.map(robot => [robot.cell, robot]));
    const offsets = [0, -map.width, map.width, -1, 1];
    const passable = (id: number) => {
      const allowed = new Set([request.goals[id], robots[id].cell]);
      return (cell: number) => request.loaded[id]
        ? map.passableLoaded(cell, request.parked, allowed) : map.passableEmpty(cell, allowed);
    };
    const legal = (id: number): Move[] => {
      const neighbors = map.neighbors(robots[id].cell);
      const canEnter = passable(id);
      const result: Move[] = [];
      for (let action = 1; action < ACTIONS; action++) {
        const cell = robots[id].cell + offsets[action];
        if (neighbors.includes(cell) && canEnter(cell)) result.push({ robotId: id, cell, action });
      }
      return result;
    };

    // The most constrained member should leave the pocket first. A robot
    // with a free side step may still be blocked on every shortest path.
    const candidates = roots.map(robot => ({ robot, watch: this.watches.get(robot.id)!, exits: legal(robot.id) }))
      .sort((a, b) => a.exits.length - b.exits.length || b.watch.delayed - a.watch.delayed || a.robot.id - b.robot.id);
    for (const { robot, watch, exits } of candidates) {
      watch.retry = threshold;
      if (!exits.some(move => byCell.has(move.cell)) && watch.delayed < 2 * threshold) continue;
      const distance = map.bfs([watch.goal], passable(robot.id));
      const closer = exits.filter(move => distance[move.cell] >= 0 && distance[move.cell] < distance[robot.cell]);
      if (!closer.length) continue;
      // A policy can also oscillate between empty cells without a blocking
      // group. After two windows, prefer one unoccupied downhill edge.
      // The action is still only a preference and passes through PIBT.
      const free = closer.find(move => !byCell.has(move.cell));
      if (free) {
        if (watch.delayed < 2 * threshold) continue;
        scores[free.robotId * ACTIONS + free.action] = 2;
        watch.retry = 1;
        this.interventions++;
        return { moves: [free], delay: watch.delayed, reason: watch.stopped >= threshold ? 'stopped' : 'cycling' };
      }

      const moves = findChain(closer, distance, watch.attempts % 2 === 1, maxChain, byCell, occupant => {
        if (this.includeStandby && occupant.state === 'idle' && occupant.tripId < 0 && occupant.palletId < 0
          && occupant.relocationId === undefined && !request.pinned[occupant.id] && !occupant.pinned)
          return legal(occupant.id).filter(move => !map.isService(move.cell));
        const other = this.watches.get(occupant.id);
        if (!other?.delayed || !travelling(occupant, request) || !sameLeg(other, occupant, request)) return [];
        return legal(occupant.id);
      });
      if (moves) {
        for (const step of moves) {
          scores[step.robotId * ACTIONS + step.action] = 2;
          const watch = this.watches.get(step.robotId);
          if (watch) watch.retry = threshold;
        }
        this.interventions++;
        watch.attempts++;
        return { moves, delay: watch.delayed, reason: watch.stopped >= threshold ? 'stopped' : 'cycling' };
      }
    }
    return undefined;
  }
}

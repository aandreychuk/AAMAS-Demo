import { planDenseClearance, type DenseInput } from './dense-planning.ts';
import type { ClearingPolicy, DenseClearanceRequest, DenseClearingView, DensePlanSummary, DenseRelocationMove, Pallet, Relocation } from './types.ts';
import type { Simulator } from './world.ts';

const MAX_DRAIN_TICKS = 120;
const MAX_WAVE_STALL_TICKS = 120;
const MAX_YIELD_TICKS = 40;
const ROBOT_CANDIDATES = 4;
const SEARCH_BOUNDS = { maxStates: 300, maxDepth: 5, maxTransitions: 6000 };

const free = (location: Simulator['locations'][number]) =>
  location.palletId < 0 && location.reservedBy < 0 && location.relocationReservedBy === undefined;

function targetReached(sim: Simulator, pallet: Pallet, target: number): boolean {
  return pallet.state === 'parked' && sim.loadedPickupQuotes(target)(pallet.cell) >= 0;
}

function fresh(policy: ClearingPolicy): DenseClearingView {
  return { status: 'idle', request: null, policy, selected: null, serial: null, parallel: null, waveIndex: -1, waveCount: 0, reason: null };
}

const key = (request: DenseClearanceRequest): string =>
  request.orderId + '/' + request.stationId + '/' + request.palletId;

/** One static corridor weighted first by blockers, then by length. This is a
 * prioritization tier only: if it does not yield a plan, use the broad budget. */
function corridorBlockers(sim: Simulator, parked: Int32Array, source: number, goal: number): Set<number> {
  const size = sim.map.size;
  const cost = new Int32Array(size).fill(0x7fffffff);
  const parent = new Int32Array(size).fill(-1);
  const done = new Uint8Array(size);
  cost[source] = 0;
  for (;;) {
    let prev = -1;
    for (let cell = 0; cell < size; cell++) {
      if (!done[cell] && cost[cell] < 0x7fffffff && (prev < 0 || cost[cell] < cost[prev])) prev = cell;
    }
    if (prev < 0 || prev === goal) break;
    done[prev] = 1;
    for (const cell of sim.map.neighbors(prev)) {
      if (done[cell] || (cell !== goal && sim.map.isService(cell))) continue;
      const next = cost[prev] + 1 + Number(parked[cell] >= 0) * (size + 1);
      if (next < cost[cell]) { cost[cell] = next; parent[cell] = prev; }
    }
  }
  const result = new Set<number>();
  for (let cell = goal; cell >= 0 && cell !== source; cell = parent[cell]) {
    if (parked[cell] >= 0) result.add(parked[cell]);
  }
  return result;
}

/** No order quantities, arm, belt or station admissions belong to a storage relocation. */
export class DenseClearing {
  readonly relocations = new Map<number, Relocation>();
  view: DenseClearingView;
  private attempts = new Map<string, number>();
  private batchId = 0;
  private nextId = 0;
  private queuedAt = -1;
  private updatedAt = -1;
  private wave: DensePlanSummary['waves'] = [];
  private preparingSince = -1;
  private freedRoute = new Set<number>();
  private lastRobotMove: Int32Array | null = null;

  readonly policy: ClearingPolicy;
  constructor(policy: ClearingPolicy) { this.policy = policy; this.view = fresh(policy); }

  reset(): void {
    this.relocations.clear();
    this.attempts.clear();
    this.batchId = this.nextId = 0;
    this.queuedAt = this.updatedAt = -1;
    this.wave = [];
    this.preparingSince = -1;
    this.freedRoute.clear();
    this.lastRobotMove = null;
    this.view = fresh(this.policy);
  }

  /** Select from actual visible, active, uncovered orders, not from future trace rows. */
  discover(sim: Simulator): void {
    if (this.view.status === 'waiting' || this.wave.length || this.relocations.size) return;
    const orders = [...sim.orders.values()].filter(order => (order.state === 'assigned' || order.state === 'assembling')
      && order.createdAt <= sim.tick && order.waitReason === 'storageBlocked').sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    for (const order of orders) {
      const station = sim.stations[order.stationId];
      if (station?.orderId !== order.id) continue;
      for (const line of order.lines) {
        if (line.requested - line.packed - line.reserved <= 0) continue;
        const stock = sim.pallets.filter(pallet => pallet.product === line.product && pallet.state === 'parked'
          && pallet.tripId < 0 && pallet.relocationId === undefined && pallet.remaining > 0);
        if (!stock.length) continue;
        const quote = sim.loadedPickupQuotes(station.cell);
        const reachable = (pallet: Pallet) => quote(pallet.cell) >= 0;
        if (stock.some(reachable)) continue; // another pallet can serve this line without clearing
        for (const pallet of stock) {
          const request = { orderId: order.id, stationId: station.id, palletId: pallet.id, from: pallet.cell, to: station.cell };
          if (this.attempts.get(key(request)) === sim.storageEpoch) continue;
          this.view = { ...fresh(this.policy), status: 'waiting', request };
          this.queuedAt = sim.tick;
          sim.journal.add(sim.tick, 'dense.blocked', 'Stock exists, but a loaded robot cannot exit this pallet toward its station', 'info', request);
          return;
        }
      }
    }
  }

  /** Return true to fence new customer trips, but never interrupt a trip already committed. */
  beforeDispatch(sim: Simulator): boolean {
    if (this.wave.length) {
      if (this.relocations.size) {
        if (sim.tick - this.updatedAt >= MAX_WAVE_STALL_TICKS) {
          this.stopStalledWave(sim);
          return false;
        }
        return true;
      }
      const next = this.view.waveIndex + 1;
      if (next < this.wave.length) return this.prepareWave(sim, this.wave[next], next);
      const request = this.view.request!;
      this.wave = [];
      if (!targetReached(sim, sim.pallets[request.palletId], request.to)) {
        this.unresolved(sim, 'route-still-blocked');
      } else {
        this.view = { ...this.view, status: 'cleared', reason: null };
        sim.journal.add(sim.tick, 'dense.cleared', 'Completed physical relocations; the waiting pallet now has a loaded route', 'info', request);
      }
      return false;
    }
    if (this.view.status !== 'waiting' || this.relocations.size) return false;
    const request = this.view.request!;
    const pallet = sim.pallets[request.palletId];
    const order = sim.orders.get(request.orderId);
    if (!pallet || !order || order.assembledAt >= 0 || pallet.cell !== request.from || pallet.tripId >= 0
      || !order.lines.some(line => line.product === pallet.product && line.requested > line.packed + line.reserved)) {
      this.view = fresh(this.policy);
      return false;
    }
    if (targetReached(sim, pallet, request.to)) {
      this.view = { ...this.view, status: 'cleared', reason: null };
      sim.journal.add(sim.tick, 'dense.cleared', 'The waiting pallet now has a route from ordinary storage changes', 'info', request);
      return false;
    }

    // With one pallet per slot, draining customer work cannot create a spare.
    if (sim.pallets.length === sim.locations.length) {
      this.unresolved(sim, 'no-buffer');
      return false;
    }
    if ([...sim.trips.values()].some(trip => trip.finishedAt < 0)) {
      if (sim.tick - this.queuedAt < MAX_DRAIN_TICKS) return true;
      this.unresolved(sim, 'customer-trips-busy');
      return false;
    }
    if (!sim.locations.some(free)) {
      this.unresolved(sim, 'no-buffer');
      return false;
    }
    return this.search(sim, request);
  }

  private stopStalledWave(sim: Simulator): void {
    // Under a held pallet it is safe to cancel before lifting; once loaded, its
    // independent destination reservation must survive until physical parking.
    for (const move of this.relocations.values()) {
      if (move.stage === 'toStorage' || move.stage === 'park' || sim.robots[move.robotId].recovery) continue;
      const robot = sim.robots[move.robotId], pallet = sim.pallets[move.palletId];
      const target = sim.locationByCell.get(move.to)!;
      delete robot.relocationId; delete pallet.relocationId; delete target.relocationReservedBy;
      robot.goal = robot.cell; robot.pinned = false; robot.state = 'idle';
      this.relocations.delete(move.id);
      sim.stats.denseMovesCancelled++;
      sim.markPallet(pallet.id); sim.markRobot(robot.id); sim.markLocation(target.id);
      sim.journal.add(sim.tick, 'dense.relocation-cancelled', 'Storage relocation cancelled before lifting its pallet', 'warn',
        { relocation: move.id, batch: move.batchId, robot: robot.id, pallet: pallet.id, from: move.from, to: move.to });
    }
    this.unresolved(sim, 'movement-stalled');
  }

  private unresolved(sim: Simulator, reason: string): void {
    if (this.view.request) {
      if (this.attempts.size >= 512) this.attempts.delete(this.attempts.keys().next().value!);
      this.attempts.set(key(this.view.request), sim.storageEpoch);
    }
    this.wave = [];
    this.preparingSince = -1;
    this.view = { ...this.view, status: 'unresolved', reason };
    sim.stats.denseUnresolved++;
    sim.journal.add(sim.tick, 'dense.unresolved', 'Storage clearing not started or no longer executable: ' + reason, 'warn',
      { ...(this.view.request ?? {}), reason });
  }

  private search(sim: Simulator, request: DenseClearanceRequest): boolean {
    const distance = sim.emptyDistancesFrom(request.from);
    const robots = sim.robots.filter(robot => !robot.recovery && sim.operations.robot(robot.id) && robot.tripId < 0 && robot.palletId < 0 && distance[robot.cell] >= 0)
      .sort((a, b) => distance[a.cell] - distance[b.cell] || a.id - b.id).slice(0, ROBOT_CANDIDATES);
    if (!robots.length) { this.unresolved(sim, 'no-robot'); return false; }
    const parked = new Int32Array(sim.map.size).fill(-1);
    const unavailable = new Set<number>();
    const unmovable = new Set([request.palletId]);
    for (const location of sim.locations) {
      if (location.palletId >= 0) parked[location.cell] = location.palletId;
      if (location.reservedBy >= 0 || location.relocationReservedBy !== undefined) {
        unavailable.add(location.cell);
        if (location.palletId >= 0) unmovable.add(location.palletId);
      }
    }
    const entrance = sim.config.serviceApproaches?.get(request.to) ?? request.to;
    const corridor = corridorBlockers(sim, parked, request.from, entrance);
    const restricted = new Set(unmovable);
    for (const pallet of sim.pallets) if (!corridor.has(pallet.id)) restricted.add(pallet.id);
    const attempt = (candidates: typeof robots, maxWave: number, focus: boolean, standbyMayYield: boolean) => {
      const movers = new Set(candidates.map(robot => robot.id));
      const input: DenseInput = { map: sim.map, parked, storageCells: sim.config.storageCells, blockedPalletIds: focus ? restricted : unmovable,
        unavailableDestinations: unavailable, robots: candidates,
        fixedRobotCells: new Set(sim.robots.filter(r => !movers.has(r.id) && (!standbyMayYield || r.tripId >= 0)).map(r => r.cell)),
        request: { kind: 'pickup', palletCell: request.from, stationCell: entrance },
        ...SEARCH_BOUNDS, maxWave, grabTicks: sim.config.grabTicks, parkTicks: sim.config.parkTicks };
      return planDenseClearance(input);
    };
    const solve = (candidates: typeof robots, maxWave: number) => {
      const options: Array<[focus: boolean, allowYield: boolean]> = maxWave === 1
        ? [[true, true], [false, true]] : [[true, false], [false, false], [true, true], [false, true]];
      let explored = 0, capped = false;
      for (const [focus, allowYield] of options) {
        if (focus && !corridor.size) continue;
        const result = attempt(candidates, maxWave, focus, allowYield);
        explored += result.explored;
        capped ||= result.capped;
        if (result.status === 'found' || result.status === 'clear') return { ...result, explored, capped };
      }
      return { status: capped ? 'budget' as const : 'no-plan' as const, waves: [], ticks: 0, explored, capped };
    };
    // One actual robot for all serial waves, not a sequence of different robots.
    const serialOptions = robots.map(robot => solve([robot], 1));
    const serial = serialOptions.reduce((best, option) => {
      const a = best.status === 'found' || best.status === 'clear';
      const b = option.status === 'found' || option.status === 'clear';
      return b && (!a || option.ticks < best.ticks) ? option : !a && !b && option.status === 'budget' ? option : best;
    });
    const serialSummary = { ...serial, explored: serialOptions.reduce((sum, result) => sum + result.explored, 0),
      capped: serialOptions.some(result => result.capped) };
    const parallel = solve(robots, Math.min(3, robots.length));
    const selected: DenseClearingView['selected'] = this.policy === 'serial' ? 'serial' : this.policy === 'parallel' ? 'parallel'
      : serialSummary.status !== 'found' ? 'parallel' : parallel.status === 'found' && parallel.ticks < serialSummary.ticks ? 'parallel' : 'serial';
    const plan = selected === 'serial' ? serialSummary : parallel;
    this.view = { ...this.view, serial: serialSummary, parallel, selected, waveCount: plan.waves.length };
    sim.stats.densePlans++;
    sim.journal.add(sim.tick, 'dense.plan', 'Compared one robot with a team using bounded storage search', 'info',
      { ...request, selected, serialStatus: serialSummary.status, serialTicks: serialSummary.ticks, serialExplored: serialSummary.explored,
        parallelStatus: parallel.status, parallelTicks: parallel.ticks, parallelExplored: parallel.explored,
        maxStates: SEARCH_BOUNDS.maxStates, maxDepth: SEARCH_BOUNDS.maxDepth, maxTransitions: SEARCH_BOUNDS.maxTransitions,
        robotCandidates: robots.length, priorityBlockers: corridor.size });
    if (plan.status !== 'found' || !plan.waves.length) {
      this.unresolved(sim, plan.status === 'budget' || plan.capped ? 'search-budget' : 'no-safe-plan');
      return false;
    }
    this.batchId++;
    this.wave = plan.waves;
    const resultingStock = sim.parked.slice();
    for (const row of this.wave) {
      for (const move of row) resultingStock[move.from] = 0;
      for (const move of row) resultingStock[move.to] = 1;
    }
    const entry = sim.config.serviceApproaches?.get(request.to) ?? request.to;
    const distanceToEntry = sim.map.bfs([entry], cell => !sim.map.isService(cell) && (cell === request.from || !resultingStock[cell]));
    this.freedRoute = new Set([request.from, entry]);
    let cell = request.from;
    while (distanceToEntry[cell] > 0) {
      const next = sim.map.neighbors(cell).find(other => distanceToEntry[other] === distanceToEntry[cell] - 1);
      if (next === undefined) break;
      this.freedRoute.add(next); cell = next;
    }
    return this.prepareWave(sim, this.wave[0], 0);
  }

  /** Empty standby robots may leave the path before beginning a witnessed wave.
   * Pushing one into a dead-end destination under live MAPF can otherwise trap it
   * nose-to-nose with the pallet mover. Standby moves are normal MAPF goals. */
  private prepareWave(sim: Simulator, wave: readonly DenseRelocationMove[], index: number): boolean {
    const actors = new Set(wave.map(move => move.robotId));
    const footprint = new Set(wave.flatMap(move => [...move.approach, ...move.carry, sim.robots[move.robotId].cell]));
    const blockers = sim.robots.filter(robot => !actors.has(robot.id) && footprint.has(robot.cell));
    if (!blockers.length) {
      this.preparingSince = -1;
      if (this.startWave(sim, wave, index)) return true;
      this.unresolved(sim, 'stale-plan');
      return false;
    }
    if (this.preparingSince < 0) this.preparingSince = sim.tick;
    if (sim.tick - this.preparingSince >= MAX_YIELD_TICKS) {
      this.unresolved(sim, 'standby-yield-stalled');
      return false;
    }
    const chosen = new Set(sim.robots.map(robot => robot.cell));
    const actorCells = new Set(wave.map(move => sim.robots[move.robotId].cell));
    const goals = new Map<number, number>();
    for (const robot of blockers) {
      const distance = sim.map.bfs([robot.cell], cell => !sim.map.isService(cell) && !actorCells.has(cell));
      const cost = (cell: number) => distance[cell] + Number(this.freedRoute.has(cell)) * (sim.map.size + 1);
      let best = -1;
      for (let cell = 0; cell < distance.length; cell++) {
        if (distance[cell] < 0 || footprint.has(cell) || chosen.has(cell) || sim.map.isService(cell)) continue;
        if (best < 0 || cost(cell) < cost(best)) best = cell;
      }
      if (best < 0) { this.unresolved(sim, 'no-standby-yield'); return false; }
      chosen.add(best);
      goals.set(robot.id, best);
    }
    for (const robot of sim.robots) {
      const goal = goals.get(robot.id) ?? robot.cell;
      if (robot.goal !== goal) { robot.goal = goal; sim.markRobot(robot.id); }
    }
    if (this.view.reason !== 'yielding-idle') {
      sim.journal.add(sim.tick, 'dense.yield', 'Standby robots make room before the storage wave', 'info',
        { ...(this.view.request ?? {}), batch: this.batchId, wave: index, standby: blockers.length });
    }
    this.view = { ...this.view, status: 'waiting', reason: 'yielding-idle' };
    return true;
  }

  private startWave(sim: Simulator, wave: readonly DenseRelocationMove[], index: number): boolean {
    const robots = new Set<number>();
    const pallets = new Set<number>();
    const spots = new Set<number>();
    // Validate the whole wave first. A rejected proposal cannot strand one member.
    for (const candidate of wave) {
      const { robotId, palletId, from, to, approach, carry } = candidate;
      const robot = sim.robots[robotId], pallet = sim.pallets[palletId];
      const source = sim.locationByCell.get(from), target = sim.locationByCell.get(to);
      if (!robot || robot.recovery || robot.tripId >= 0 || robot.palletId >= 0 || robot.relocationId !== undefined || sim.emptyDistancesFrom(robot.cell)[from] < 0
        || !pallet || pallet.state !== 'parked' || pallet.cell !== from || pallet.tripId >= 0 || pallet.relocationId !== undefined
        || !source || source.palletId !== palletId || source.reservedBy >= 0 || source.relocationReservedBy !== undefined
        || !target || !free(target) || approach[approach.length - 1] !== from || carry[0] !== from || carry[carry.length - 1] !== to
        || robots.has(robotId) || pallets.has(palletId) || spots.has(to)) return false;
      robots.add(robotId); pallets.add(palletId); spots.add(to);
    }
    this.view = { ...this.view, status: 'moving', waveIndex: index, reason: null };
    this.updatedAt = sim.tick;
    this.lastRobotMove = Int32Array.from(sim.robots, robot => robot.cell);
    for (const robot of sim.robots) {
      if (!robots.has(robot.id) && robot.goal !== robot.cell) { robot.goal = robot.cell; sim.markRobot(robot.id); }
    }
    for (const move of wave) {
      const record: Relocation = { id: this.nextId++, batchId: this.batchId, robotId: move.robotId, palletId: move.palletId,
        from: move.from, to: move.to, goal: move.from, stage: 'toPallet', dwell: 0, startedAt: sim.tick };
      this.relocations.set(record.id, record);
      const robot = sim.robots[move.robotId], pallet = sim.pallets[move.palletId];
      const target = sim.locationByCell.get(move.to)!;
      target.relocationReservedBy = record.id;
      robot.relocationId = record.id;
      robot.goal = move.from;
      robot.state = 'moving';
      pallet.relocationId = record.id;
      sim.markRobot(robot.id); sim.markPallet(pallet.id); sim.markLocation(target.id);
      sim.stats.denseMovesStarted++;
      sim.journal.add(sim.tick, 'dense.relocation-start', 'Robot assigned to move an obstructing pallet', 'info',
        { relocation: record.id, batch: this.batchId, wave: index, robot: robot.id, pallet: pallet.id, from: record.from, to: record.to });
    }
    sim.stats.denseMaxConcurrent = Math.max(sim.stats.denseMaxConcurrent, this.relocations.size);
    return wave.length > 0;
  }

  beforeMovement(sim: Simulator): void {
    for (const move of this.relocations.values()) {
      if (move.stage !== 'grab' && move.stage !== 'park') continue;
      if (--move.dwell > 0) continue;
      const pallet = sim.pallets[move.palletId], robot = sim.robots[move.robotId];
      const source = sim.locationByCell.get(move.from)!, target = sim.locationByCell.get(move.to)!;
      if (pallet.relocationId !== move.id || robot.relocationId !== move.id || target.relocationReservedBy !== move.id
        || robot.tripId >= 0 || pallet.tripId >= 0 || target.palletId >= 0 || target.reservedBy >= 0) {
        throw new Error('Lost storage relocation ownership: ' + move.id);
      }
      if (move.stage === 'grab') {
        if (robot.cell !== move.from || pallet.cell !== move.from || source.palletId !== pallet.id || !sim.parked[move.from]) {
          throw new Error('Invalid relocation pickup: ' + move.id);
        }
        source.palletId = -1;
        sim.parked[move.from] = 0;
        pallet.cell = -1; pallet.carrier = robot.id; pallet.state = 'carried';
        robot.palletId = pallet.id;
        move.stage = 'toStorage'; move.goal = move.to;
        robot.goal = move.to; robot.pinned = false; robot.state = 'moving';
        sim.markLocation(source.id);
        sim.journal.add(sim.tick, 'dense.relocation-grabbed', 'Relocator lifted the obstructing pallet', 'info',
          { relocation: move.id, batch: move.batchId, robot: robot.id, pallet: pallet.id, from: move.from, to: move.to });
      } else {
        if (robot.cell !== move.to || robot.palletId !== pallet.id || pallet.carrier !== robot.id || sim.parked[move.to]) {
          throw new Error('Invalid relocation parking: ' + move.id);
        }
        target.palletId = pallet.id; delete target.relocationReservedBy; sim.parked[move.to] = 1;
        pallet.cell = move.to; pallet.carrier = -1; pallet.state = 'parked'; delete pallet.relocationId;
        robot.palletId = -1; delete robot.relocationId; robot.goal = robot.cell; robot.pinned = false; robot.state = 'idle';
        sim.markLocation(target.id);
        this.relocations.delete(move.id);
        sim.stats.denseMovesDone++;
        sim.journal.add(sim.tick, 'dense.relocation-done', 'Relocator physically parked the pallet in its new storage cell', 'info',
          { relocation: move.id, batch: move.batchId, robot: robot.id, pallet: pallet.id, from: move.from, to: move.to });
        const request = this.view.request;
        if (!this.relocations.size && this.view.reason === 'movement-stalled' && request
          && targetReached(sim, sim.pallets[request.palletId], request.to)) {
          this.view = { ...this.view, status: 'cleared', reason: null };
          sim.journal.add(sim.tick, 'dense.cleared', 'The delayed live relocation reached storage and opened the route', 'info', request);
        }
      }
      this.updatedAt = sim.tick;
      sim.markPallet(pallet.id); sim.markRobot(robot.id);
    }
  }

  afterMovement(sim: Simulator): void {
    for (const move of this.relocations.values()) {
      const robot = sim.robots[move.robotId];
      if (this.lastRobotMove && this.lastRobotMove[robot.id] !== robot.cell) {
        this.updatedAt = sim.tick;
        this.lastRobotMove[robot.id] = robot.cell;
      }
      if (robot.recovery || sim.pallets[move.palletId].state === 'stranded' || robot.cell !== move.goal) continue;
      if (move.stage === 'toPallet') { move.stage = 'grab'; move.dwell = sim.config.grabTicks; }
      else if (move.stage === 'toStorage') { move.stage = 'park'; move.dwell = sim.config.parkTicks; }
      else continue;
      robot.pinned = true;
      robot.state = 'dwell';
      sim.markRobot(robot.id);
      this.updatedAt = sim.tick;
    }
  }
}

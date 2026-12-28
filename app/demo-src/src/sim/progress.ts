import type { Cell, Robot, Trip } from './types.ts';
import type { Simulator } from './world.ts';

const TRAVEL_STAGES = new Set(['toPallet', 'toStation', 'toReload', 'toStorage']);
const EXAMPLES = 12;
export const STALL_TICKS = 100;

type Cause = 'movement-delay' | 'assignment-error';
const OPERATIONS = new Set(['grab', 'service', 'park', 'reload']);

type RouteWatch = {
  stage: Trip['stage'];
  goal: Cell;
  best: number;
  lastAdvance: number;
  reported: boolean;
};

function robotSummary(robot: Robot) {
  return { id: robot.id, cell: robot.cell, goal: robot.goal, trip: robot.tripId, pallet: robot.palletId, state: robot.state, pinned: robot.pinned };
}

/** A goal can be geometrically accessible but assigned to the wrong resource. */
function inspectRoute(sim: Simulator, trip: Trip, robot: Robot): { distance: number; issue: string | null } {
  const goal = robot.goal;
  const pallet = sim.pallets[trip.palletId];
  const loaded = robot.palletId >= 0;
  const reclaiming = pallet?.state === 'stranded' && !loaded;
  let issue = '';
  if (robot.tripId !== trip.id || pallet?.tripId !== trip.id || goal !== (reclaiming ? pallet.cell : trip.goal) || (loaded && (robot.palletId !== trip.palletId || pallet?.carrier !== robot.id))) {
    issue = 'trip, robot, pallet or goal ownership disagrees';
  } else if (reclaiming) {
    if (pallet.carrier >= 0) issue = 'stranded pallet still has a carrier';
  } else if (trip.stage === 'toPallet' && (loaded || pallet.state !== 'parked' || pallet.cell !== goal)) {
    issue = 'pickup target is not the assigned parked pallet';
  } else if (trip.stage === 'toStation' && (!loaded || (trip.bufferLocationId === undefined ? sim.stations[trip.stationId]?.cell : sim.locations[trip.bufferLocationId]?.cell) !== goal || sim.stations[trip.stationId]?.orderId !== trip.orderId)) {
    issue = 'service target is not the station of the active order';
  } else if (trip.stage === 'toReload' && (!loaded || trip.reloadCell !== goal || sim.reloadReserved[goal] !== trip.id)) {
    issue = 'reload target is not the bay owned by this trip';
  } else if (trip.stage === 'toStorage') {
    const location = sim.locations[trip.returnLocationId];
    if (!loaded || location?.cell !== goal || location.reservedBy !== trip.id || location.palletId >= 0) {
      issue = 'return target is not the empty location reserved for this trip';
    }
  }
  if (!Number.isInteger(goal) || goal < 0 || goal >= sim.map.size || sim.map.isWall(goal)) {
    return { distance: -1, issue: issue || 'goal is outside traversable geometry' };
  }
  // Other robots are deliberately ignored. Parked pallets and station
  // permissions remain real obstacles, exactly as for this movement request.
  const allowed = new Set([goal]);
  const distances = loaded ? sim.loadedDistancesFrom(robot.cell, allowed)
    : sim.map.bfs([robot.cell], cell => sim.map.passableEmpty(cell, allowed));
  const distance = distances[goal];
  return { distance, issue: issue || (distance < 0 ? 'no route even without other robots' : null) };
}

function tripResources(sim: Simulator, trip: Trip) {
  const robot = sim.robots[trip.robotId];
  const pallet = sim.pallets[trip.palletId];
  const station = sim.stations[trip.stationId];
  const order = sim.orders.get(trip.orderId);
  const location = sim.locations[trip.returnLocationId];
  const nearby = new Set(robot.cell >= 0 && robot.cell < sim.map.size ? sim.map.neighbors(robot.cell) : []);
  if (robot.goal >= 0 && robot.goal < sim.map.size) nearby.add(robot.goal);
  return {
    robot: robotSummary(robot),
    trip: { id: trip.id, stage: trip.stage, startedAt: trip.startedAt, goal: trip.goal, dwell: trip.dwell, product: trip.product, quantity: trip.quantity },
    pallet: pallet ? { id: pallet.id, state: pallet.state, cell: pallet.cell, carrier: pallet.carrier, remaining: pallet.remaining, trip: pallet.tripId } : null,
    station: station ? { id: station.id, cell: station.cell, state: station.state, robot: station.robotId, trip: station.tripId, box: station.boxId, arm: station.arm.phase } : null,
    order: order ? { id: order.id, state: order.state, wait: order.waitReason, createdAt: order.createdAt, assembledAt: order.assembledAt } : null,
    returnLocation: location ? { id: location.id, cell: location.cell, pallet: location.palletId, reservedBy: location.reservedBy } : null,
    reload: trip.reloadCell >= 0 ? { cell: trip.reloadCell, reservedBy: sim.reloadReserved[trip.reloadCell] } : null,
    blockers: sim.robots.filter(r => r.id !== robot.id && nearby.has(r.cell)).map(robotSummary),
  };
}

type TripResources = ReturnType<typeof tripResources>;
type StallExample = {
  kind: Cause;
  tick: number;
  lastUsefulTick: number;
  lastRouteAdvanceTick: number;
  distance: number;
  issue: string | null;
  resources: TripResources;
};

/** Read-only diagnostic observer (08.3); never changes a goal, priority or pose. */
export class ProgressDiagnostic {
  readonly threshold: number;
  private readonly watch = new Map<number, RouteWatch>();
  private readonly examples: StallExample[] = [];
  private useful = 0;
  private lastUsefulTick = -1;
  private busySince = -1;
  private tailReported = false;
  private movementDelays = 0;
  private assignmentErrors = 0;
  private longest = 0;

  constructor(threshold = STALL_TICKS) {
    if (!Number.isSafeInteger(threshold) || threshold < 1) throw new RangeError('Invalid progress diagnostic threshold');
    this.threshold = threshold;
  }

  reset(): void {
    this.watch.clear();
    this.examples.length = 0;
    this.useful = this.movementDelays = this.assignmentErrors = this.longest = 0;
    this.lastUsefulTick = this.busySince = -1;
    this.tailReported = false;
  }

  observe(sim: Simulator): void {
    const { stats, tick } = sim;
    // Material milestones, not incoming orders, reservations or robot shuffling.
    const useful = stats.unitsPacked + stats.reloads + stats.tripsDone + stats.ordersShipped;
    if (useful !== this.useful) {
      this.useful = useful;
      this.lastUsefulTick = tick;
      this.tailReported = false;
    }
    const busy = stats.ordersCreated > stats.ordersShipped || stats.tripsCreated > stats.tripsDone;
    if (!busy) { this.busySince = -1; this.tailReported = false; }
    else if (this.busySince < 0) this.busySince = tick;

    for (const [id] of this.watch) {
      const trip = sim.trips.get(id);
      const robot = trip && sim.robots[trip.robotId];
      if (!trip || !robot || robot.recovery || !TRAVEL_STAGES.has(trip.stage) || robot.cell === robot.goal) this.watch.delete(id);
    }
    for (const trip of sim.trips.values()) {
      if (!TRAVEL_STAGES.has(trip.stage)) continue;
      const robot = sim.robots[trip.robotId];
      if (!robot || robot.recovery || robot.cell === robot.goal) continue;
      const { cell, goal } = robot;
      const distance = Math.abs(sim.map.xOf(cell) - sim.map.xOf(goal)) + Math.abs(sim.map.yOf(cell) - sim.map.yOf(goal));
      const prior = this.watch.get(trip.id);
      if (!prior || prior.stage !== trip.stage || prior.goal !== goal || distance < prior.best) {
        this.watch.set(trip.id, { stage: trip.stage, goal, best: distance, lastAdvance: tick, reported: false });
        continue;
      }
      const elapsed = tick - prior.lastAdvance;
      this.longest = Math.max(this.longest, elapsed);
      if (elapsed < this.threshold || prior.reported) continue;
      prior.reported = true;
      const route = inspectRoute(sim, trip, robot);
      const kind = route.issue ? 'assignment-error' : 'movement-delay';
      if (route.issue) this.assignmentErrors++;
      else this.movementDelays++;
      const evidence = { kind, tick, lastUsefulTick: this.lastUsefulTick, lastRouteAdvanceTick: prior.lastAdvance, ...route, resources: tripResources(sim, trip) } as const;
      if (this.examples.length >= EXAMPLES) this.examples.shift();
      this.examples.push(evidence);
      sim.journal.add(tick, 'progress.' + kind, route.issue ?? ('No route progress for trip ' + trip.id + ', but its goal is reachable'),
        route.issue ? 'error' : 'warn',
        { trip: trip.id, robot: robot.id, station: trip.stationId, cell, goal, distance: route.distance, delayedTicks: elapsed,
          lastUsefulTick: this.lastUsefulTick, evidence: JSON.stringify(evidence) });
    }

    if (busy && !this.tailReported && tick - Math.max(this.lastUsefulTick, this.busySince) >= this.threshold) {
      this.tailReported = true;
      const { recent, ...evidence } = this.current(sim);
      sim.journal.add(tick, 'progress.no-work', 'No material progress for ' + evidence.withoutMaterialProgress + ' ticks', 'warn',
        { lastUsefulTick: this.lastUsefulTick, unassembled: evidence.unassembled, activeTrips: evidence.activeTrips, evidence: JSON.stringify(evidence) });
    }
  }

  /** Current tail even after older warnings have wrapped out of the ring journal. */
  current(sim: Simulator) {
    const active = [...sim.trips.values()].filter(trip => trip.finishedAt < 0);
    const tracked = active.map(trip => ({ trip, route: this.watch.get(trip.id) }))
      .sort((a, b) => (a.route?.lastAdvance ?? a.trip.startedAt) - (b.route?.lastAdvance ?? b.trip.startedAt) || a.trip.id - b.trip.id);
    const sample = tracked.slice(0, EXAMPLES).map(({ trip, route }) => {
      const travelling = TRAVEL_STAGES.has(trip.stage) && sim.robots[trip.robotId].goal !== sim.robots[trip.robotId].cell;
      const reach = travelling ? inspectRoute(sim, trip, sim.robots[trip.robotId]) : { distance: -1, issue: null };
      const lastRouteAdvanceTick = route?.lastAdvance ?? null;
      const withoutRouteAdvance = route ? sim.stats.ticks - 1 - route.lastAdvance : 0;
      const kind = !travelling ? OPERATIONS.has(trip.stage) ? 'operation' : 'resource-wait'
        : reach.issue ? 'assignment-error' : withoutRouteAdvance >= this.threshold ? 'movement-delay' : 'travelling';
      return { kind, lastRouteAdvanceTick, withoutRouteAdvance, ...reach, ...tripResources(sim, trip) };
    });
    const waiting = [...sim.orders.values()].filter(order => order.assembledAt < 0)
      .sort((a, b) => a.createdAt - b.createdAt || a.id - b.id).slice(0, EXAMPLES)
      .map(order => ({ id: order.id, station: order.stationId, since: order.createdAt, wait: order.waitReason,
        lines: order.lines.map(({ product, requested, packed, reserved }) => ({ product, requested, packed, reserved })) }));
    return {
      lastUsefulTick: this.lastUsefulTick,
      withoutMaterialProgress: this.busySince < 0 ? 0 : Math.max(0, sim.stats.ticks - 1 - Math.max(this.lastUsefulTick, this.busySince)),
      unassembled: sim.stats.ordersCreated - sim.stats.ordersAssembled,
      unshipped: sim.stats.ordersCreated - sim.stats.ordersShipped,
      activeTrips: active.length,
      movementDelays: this.movementDelays,
      assignmentErrors: this.assignmentErrors,
      longestWithoutAdvance: this.longest,
      sample, waiting,
      reloadOwners: [...sim.reloadCells].flatMap(cell => sim.reloadReserved[cell] < 0 ? [] : [{ cell, trip: sim.reloadReserved[cell] }]),
      recent: structuredClone(this.examples),
    };
  }
}

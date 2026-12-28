import type { Cell, MovementRequest, Order, OrderCandidate, Station, Trip } from './types.ts';
import type { Simulator } from './world.ts';

// Inspect a FIFO prefix of the eligible queue, never a future arrival.
// A 120-tick spread protects an expensive order from repeated overtaking.
const WINDOW = 24;
const FIFO_AGE = 120;

export function availableCarrier(sim: Simulator, trip: Trip): boolean {
  return trip.stage === 'toStorage' && !trip.restock && !!trip.parking && !!sim.pallets[trip.palletId]
    && !sim.reloadCells.has(trip.parking.sourceCell)
    && sim.pallets[trip.palletId].state === 'carried' && sim.pallets[trip.palletId].remaining > 0;
}

export function flowCandidates(sim: Simulator, station: Station, queue: readonly Order[]): OrderCandidate[] {
  const window = queue.slice(0, WINDOW);
  const dist = sim.loadedPickupQuotes(station.cell);
  const prices = new Map<number, number[]>();
  const lift = sim.config.grabTicks + 2 * sim.config.setupTicks;
  for (const p of sim.pallets) {
    if (!p.remaining || p.relocationId !== undefined) continue;
    const trip = sim.flowDispatch && sim.trips.get(p.tripId);
    const reuse = trip && availableCarrier(sim, trip);
    if (!reuse && (p.tripId >= 0 || p.state !== 'parked')) continue;
    const d = dist(reuse ? sim.robots[trip.robotId].cell : p.cell);
    if (d < 0) continue;
    const costs = prices.get(p.product) ?? [];
    for (let n = 1; n <= Math.min(sim.config.orderLineMaxUnits, p.remaining); n++) {
      costs[n] = Math.min(costs[n] ?? Infinity, d + (reuse ? 0 : lift));
    }
    prices.set(p.product, costs);
  }
  return window.map((order, rank) => {
    const routes = order.lines.map(l => prices.get(l.product)?.[l.requested] ?? sim.map.width + lift);
    const mean = routes.reduce((sum, n) => sum + n, 0) / routes.length;
    // Measure overtaking, so an old backlog still gets a useful choice of
    // nearby jobs. Ties retain arrival order.
    const ageGap = window[window.length - 1].createdAt - order.createdAt;
    // A short first trip starts the arm. Subsequent deliveries can overlap.
    const cost = ageGap >= FIFO_AGE ? -1 : Math.min(...routes) + mean + rank / 10;
    return { orderId: order.id, cost: Math.round(cost * 100), trips: routes.length, missingUnits: 0 };
  }).sort((a, b) => a.cost - b.cost);
}

function ticksToRelease(sim: Simulator, station: Station): number {
  const a = station.arm;
  if (a.phase === 'rest') return Infinity;
  if (a.phase === 'retract') return a.remaining;
  const picks = a.units - a.unit - (a.phase === 'setup' ? 0 : 1);
  return a.remaining + picks * sim.config.pickTicks + sim.config.setupTicks;
}

/** The station has one door. An incoming carrier that rushes into it can
 * trap the departing one inside. Use temporary floor waypoints only, keeping
 * all reservations and the final decision in the normal joint planner. */
export function guideHandoffs(sim: Simulator, request: MovementRequest): void {
  const { map, robots } = sim;
  const at = new Map(robots.map(r => [r.cell, r]));
  for (const trip of sim.trips.values()) {
    if (trip.stage !== 'toStation') continue;
    const robot = robots[trip.robotId];
    if (robot.recovery || robot.palletId !== trip.palletId) continue;
    const station = sim.stations[trip.stationId];
    const door = map.serviceApproaches.get(station.cell);
    if (door === undefined) continue;
    const outside = door + (door - station.cell);
    if (!map.neighbors(door).includes(outside) || map.isService(outside) || map.isStorage(outside)) continue;
    if (trip.bufferLocationId !== undefined) {
      // A staging lease protects the slot, but the carrier can yield.
      request.pinned[robot.id] = 0;
      if (ticksToRelease(sim, station) <= 10) {
        request.goals[robot.id] = outside;
      }
      continue;
    }
    if (at.has(station.cell) && robot.cell !== station.cell) {
      request.goals[robot.id] = outside;
      request.serviceTargets[robot.id] = -1;
      continue;
    }
    if (robot.cell !== outside) continue;
    const other = at.get(door);
    if (!other || other.goal === station.cell || other.palletId < 0 || request.pinned[other.id]) continue;
    let best: Cell | undefined;
    const distance = (cell: Cell) => Math.abs(map.xOf(cell) - map.xOf(other.goal)) + Math.abs(map.yOf(cell) - map.yOf(other.goal));
    for (const cell of map.neighbors(door)) {
      if (cell === outside || map.isService(cell) || map.isStorage(cell)) continue;
      if (best === undefined || distance(cell) < distance(best)) best = cell;
    }
    if (best !== undefined) {
      request.goals[other.id] = best;
      request.serviceTargets[other.id] = -1;
    }
  }
}

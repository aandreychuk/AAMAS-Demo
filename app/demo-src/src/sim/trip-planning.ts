import type { AssignmentCandidate, Cell, DeliveryEstimate, Order, Pallet, Station, Trip } from './types.ts';
import type { Simulator } from './world.ts';

export const unmet = (order: Order, product: Pallet['product']): number => {
  const line = order.lines.find(entry => entry.product === product);
  return line ? line.requested - line.packed - line.reserved : 0;
};

/** Add the final step to a blocked endpoint without treating it as a through-route.
 * This works in reverse for a pallet being lifted and forward for a reload bay. */
export function endpointDistance(sim: Simulator, distances: Int32Array, endpoint: Cell): number {
  let best = -1;
  for (const neighbor of sim.map.neighbors(endpoint)) {
    const distance = distances[neighbor];
    if (distance < 0) continue;
    if (best < 0 || distance + 1 < best) best = distance + 1;
  }
  return best;
}

/** Once exhausted, complete the mandatory refill-and-store cycle before reuse. */
export function revisableStorageTail(sim: Simulator, trip: Trip): boolean {
  return trip.stage === 'toStorage' && !!trip.parking && trip.parking.tick < sim.tick
    && !sim.reloadCells.has(trip.parking.sourceCell);
}

type VisitEstimate = {
  departure: number;
  units: number;
  need: number;
  parallel?: AssignmentCandidate;
  parkingCell?: Cell;
};

/** The first empty move happens on the issue tick. Even a robot already
 * under the pallet must register its arrival before it gets a grab permit. */
export function pickupArrival(sim: Simulator, route: AssignmentCandidate): number {
  return Math.max(0, route.toPallet - 1) + sim.config.grabTicks + route.toStation;
}

/**
 * Compare placement of equal quantities on the same station clock. A separate
 * pickup can start now, while this carrier still owes its earlier visits.
 * Travel times ignore traffic and assume the current parking geometry.
 */
export function continuationScore(sim: Simulator, pallet: Pallet, source: Cell, order: Order, station: Station,
  { departure, units, need, parallel, parkingCell }: VisitEstimate): DeliveryEstimate | null {
  const from = sim.loadedDistancesFrom(source, new Set());
  const directTicks = endpointDistance(sim, from, station.cell);
  if (directTicks < 0) return null;
  const to = sim.loadedDistancesFrom(station.cell, new Set());
  const detour = (cell: Cell): number => {
    // At issue the pallet's current location becomes vacant when it is lifted.
    const distance = (distances: Int32Array): number => sim.parked[cell] && pallet.cell === cell
      ? endpointDistance(sim, distances, cell) : distances[cell];
    const a = distance(from), b = distance(to);
    return a < 0 || b < 0 ? Infinity : a + b;
  };
  let best = Infinity;
  if (parkingCell !== undefined) best = detour(parkingCell);
  else if (sim.config.storagePolicy === 'original' || sim.config.denseStorage) best = detour(pallet.cell);
  else {
    for (const location of sim.locations) {
      if ((location.palletId >= 0 && location.palletId !== pallet.id) || location.reservedBy >= 0
        || location.bufferBy !== undefined || location.relocationReservedBy !== undefined) continue;
      best = Math.min(best, detour(location.cell));
    }
  }
  if (!Number.isFinite(best)) return null;
  const viaParkingTicks = best + sim.config.parkTicks + sim.config.grabTicks;
  const boxReady = station.state === 'feedingBox' ? station.countdown : 0;
  // The carrier can move on the tick when the previous arm retracts.
  const arrival = departure + directTicks - 1;
  const waitTicks = Math.max(0, boxReady - arrival);
  const { setupTicks, pickTicks, grabTicks } = sim.config;
  const comparedUnits = parallel ? need : units;
  const place = setupTicks + pickTicks * comparedUnits;
  // A partial visit needs a second setup and another pickup. At K=1 that
  // pickup cannot be issued until the first arm has retracted.
  let extra = 0;
  if (parallel && units < need) {
    extra = 2 * setupTicks + (sim.config.maxTripsPerStation === 1
      ? pickupArrival(sim, parallel) : grabTicks + parallel.toStation);
  }
  const finishTicks = arrival + waitTicks + place + extra;
  const parkingFinishTicks = Math.max(boxReady, departure + viaParkingTicks - 1) + place + extra;
  const parallelFinish = parallel ? Math.max(boxReady, pickupArrival(sim, parallel)) + place : Infinity;
  return { viaParkingTicks, directTicks, waitTicks, ageTicks: sim.tick - order.createdAt,
    departureTicks: departure, comparedUnits, finishTicks, parkingFinishTicks,
    ...(parallel && { parallelFinishTicks: parallelFinish, parallelPalletId: parallel.palletId, parallelRobotId: parallel.robotId }),
    score: Math.min(parkingFinishTicks, parallelFinish) - finishTicks };
}

export function recordRetargetRejection(sim: Simulator, trip: Trip, order: Order, station: Station,
  reason: 'protected-operation' | 'no-stock' | 'station-busy' | 'older-order' | 'unreachable' | 'no-benefit' | 'parallel' | 'split' | 'stale',
  score?: DeliveryEstimate): void {
  sim.measurements.rerouteRejected(reason);
  sim.journal.add(sim.tick, 'trip.retarget-rejected', 'Trip ' + trip.id + ' keeps its goal: ' + reason, 'info',
    { ...score, reason, trip: trip.id, robot: trip.robotId, pallet: trip.palletId, orderId: order.id, station: station.id,
      stationId: station.id, triggerOrderId: order.id, fromCell: sim.robots[trip.robotId].cell, fromGoal: trip.goal, toGoal: station.cell });
}

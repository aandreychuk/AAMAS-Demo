import { setOrderWait } from './dispatch.ts';
import type { Simulator } from './world.ts';
import type { ArmOperation, Box, Order, Pallet, Station, Trip } from './types.ts';

/** The simulator owns station and arm state; the renderer consumes its slots. */
export function restingArm(): ArmOperation {
  return { phase: 'rest', unit: -1, units: 0, remaining: 0, product: 0, hand: -1, sourceSlot: -1, targetSlot: -1 };
}

/** A matching, loaded robot must have reached this station; pin it before reaching. */
export function startVisit(sim: Simulator, stationIndex: number, trip: Trip): boolean {
  const station = sim.stations[stationIndex];
  if (!station || station.state !== 'waitingPallet' || station.robotId >= 0 || station.tripId >= 0
    || station.arm.phase !== 'rest') return false;
  if (sim.trips.get(trip.id) !== trip || trip.stage !== 'toStation' || trip.goal !== station.cell
    || trip.stationId !== station.id || trip.orderId !== station.orderId) return false;
  const robot = sim.robots[trip.robotId];
  if (!robot || robot.cell !== station.cell || robot.goal !== station.cell
    || robot.tripId !== trip.id || robot.palletId !== trip.palletId) return false;
  const pallet = sim.pallets[trip.palletId];
  const visit = trip.visits[trip.activeVisitIndex];
  const order = sim.orders.get(trip.orderId);
  const box = sim.boxes.get(station.boxId);
  const line = order?.lines.find((entry) => entry.product === trip.product);
  const units = trip.quantity;
  if (!visit || visit.state !== 'reserved' || visit.orderId !== trip.orderId || visit.stationId !== station.id
    || visit.quantity !== units || visit.remaining !== units
    || !pallet || pallet.state !== 'carried' || pallet.carrier !== robot.id || pallet.tripId !== trip.id
    || pallet.product !== trip.product || !order || order.stationId !== station.id || order.state !== 'assembling'
    || !box || box.id !== order.boxId || box.orderId !== order.id || box.stationId !== station.id || box.state !== 'filling'
    || !line || line.reserved < units || units <= 0 || units > pallet.remaining || units > line.requested - line.packed
    || box.items.length + units > sim.config.boxCapacity) {
    sim.journal.add(sim.tick, 'station.error', 'Inconsistent visit for trip ' + trip.id, 'error',
      { station: station.id, trip: trip.id, orderId: trip.orderId });
    return false;
  }

  visit.state = 'serving';
  visit.startedAt = sim.tick;
  trip.stage = 'service';
  robot.state = 'dwell';
  robot.pinned = true;
  station.state = 'transferring';
  station.robotId = robot.id;
  station.tripId = trip.id;
  station.arm = { ...restingArm(), phase: 'setup', units, remaining: sim.config.setupTicks, product: trip.product };
  if (order.waitReason === 'movement') setOrderWait(sim, order, 'service');
  sim.markRobot(robot.id);
  sim.markTrip(trip.id);
  sim.markStation(station.id);
  sim.journal.add(sim.tick, 'station.visit', `Station ${station.id} starts ${units} × ${sim.productCode(trip.product)} for order ${order.id}`, 'info',
    { station: station.id, trip: trip.id, order: order.id, orderId: order.id, box: box.id, robot: robot.id, units });
  return true;
}

/** Capture both endpoints before moving the unit. Do not infer slots from changing inventory. */
function beginUnit(arm: ArmOperation, pallet: Pallet, box: Box, duration: number): void {
  arm.phase = 'pick';
  arm.remaining = duration;
  arm.sourceSlot = pallet.remaining - 1;
  arm.targetSlot = box.items.length;
}

function unitData(station: Station, trip: Trip, box: Box) {
  const { arm } = station;
  return { station: station.id, trip: trip.id, robot: trip.robotId, order: trip.orderId, orderId: trip.orderId, box: box.id,
    pallet: trip.palletId, product: arm.product, unit: arm.unit, sourceSlot: arm.sourceSlot, targetSlot: arm.targetSlot };
}

/** Progress an open visit once per tick, with one combined pick/place duration per unit. */
export function advanceArm(sim: Simulator, stationIndex: number): void {
  const station = sim.stations[stationIndex];
  if (station.state !== 'transferring') return;
  const arm = station.arm;
  const trip = sim.trips.get(station.tripId);
  const pallet = trip && sim.pallets[trip.palletId];
  const robot = trip && sim.robots[trip.robotId];
  const order = trip && sim.orders.get(trip.orderId);
  const visit = trip?.visits[trip.activeVisitIndex];
  const box = sim.boxes.get(station.boxId);
  if (!trip || !visit || visit.state !== 'serving' || visit.stationId !== station.id
    || visit.orderId !== order?.id || !pallet || !robot || !order || !box || robot.id !== station.robotId || robot.cell !== station.cell
    || !robot.pinned || robot.tripId !== trip.id || robot.palletId !== pallet.id || trip.stage !== 'service' || arm.phase === 'rest') {
    // Don't open the station for a new box or move inventory when links are corrupt.
    sim.journal.add(sim.tick, 'arm.error', 'Station ' + station.id + ' lost its active visit', 'error',
      { station: station.id, trip: station.tripId });
    return;
  }

  arm.remaining--;
  if (arm.phase === 'setup' && arm.remaining === 0) {
    arm.unit = 0;
    beginUnit(arm, pallet, box, sim.config.pickTicks);
  } else if (arm.phase === 'pick' || arm.phase === 'place') {
    if (arm.phase === 'pick' && arm.remaining === Math.floor(sim.config.pickTicks / 2)) {
      if (arm.sourceSlot < 0 || pallet.remaining !== arm.sourceSlot + 1 || arm.hand >= 0) {
        sim.journal.add(sim.tick, 'arm.error', 'Pallet slot is not available for pickup', 'error', unitData(station, trip, box));
        return;
      }
      pallet.remaining--;
      arm.hand = arm.product;
      arm.phase = 'place';
      sim.markPallet(pallet.id);
      sim.journal.add(sim.tick, 'arm.pick', `Station ${station.id} lifts ${sim.productCode(arm.product)} unit ${arm.unit + 1}/${arm.units}`,
        'info', unitData(station, trip, box));
    }
    // With a one-tick transfer both events happen in order on the same tick.
    if (arm.phase === 'place' && arm.remaining === 0) {
      const line = order.lines.find((entry) => entry.product === arm.product);
      if (arm.hand !== arm.product || box.state !== 'filling' || arm.targetSlot !== box.items.length || !line
        || line.reserved <= 0 || visit.remaining <= 0 || line.packed >= line.requested || arm.targetSlot >= sim.config.boxCapacity) {
        sim.journal.add(sim.tick, 'arm.error', 'Box slot is not available for placement', 'error', unitData(station, trip, box));
        return;
      }
      const data = unitData(station, trip, box);
      box.items.push(arm.product);
      line.packed++;
      line.reserved--;
      visit.remaining--;
      sim.markTrip(trip.id);
      arm.hand = -1;
      arm.unit++;
      sim.stats.unitsPacked++;
      sim.markBox(box.id);
      sim.markOrder(order.id);
      sim.journal.add(sim.tick, 'arm.place', `Station ${station.id} places ${sim.productCode(arm.product)} into box ${box.id}`, 'info',
        { ...data, packed: box.items.length });
      if (arm.unit === arm.units) {
        // Assembly ends at the final placement, not retraction or a belt window.
        if (order.lines.every((entry) => entry.packed === entry.requested)) closeBox(sim, station, order, box);
        arm.phase = 'retract';
        arm.remaining = sim.config.setupTicks;
      } else {
        beginUnit(arm, pallet, box, sim.config.pickTicks);
      }
    }
  } else if (arm.phase === 'retract' && arm.remaining === 0) {
    sim.measurements.visit(arm.units);
    sim.journal.add(sim.tick, 'station.visit-end', `Station ${station.id} finished trip ${trip.id}`, 'info',
      { station: station.id, trip: trip.id, orderId: order.id, box: box.id, robot: robot.id });
    continueAfterService(sim, stationIndex, trip);
    if (order.assembledAt >= 0) {
      station.state = 'waitingWindow';
      setOrderWait(sim, order, 'beltWindow');
    } else {
      station.state = 'waitingPallet';
      station.idleSince = sim.tick;
    }
  }
  sim.markStation(station.id);
}

/**
 * The robot leaves the station with its pallet for the next promised visit, or
 * reload/storage if the job is done. Only temporary reload contention is retried; storage is guaranteed
 * by the admission rules for a valid layout.
 */
export function continueAfterService(sim: Simulator, stationIndex: number, trip: Trip): void {
  const station = sim.stations[stationIndex];
  const pallet = sim.pallets[trip.palletId];
  const robot = sim.robots[trip.robotId];
  station.robotId = -1;
  station.tripId = -1;
  station.arm = restingArm();
  if (sim.finishVisit(trip)) return;
  sim.markTrip(trip.id);
  sim.markRobot(robot.id);
  if (sim.supply) {
    // Never hold a packing station while waiting for external inventory.
    const refill = sim.supply.onReturn(pallet);
    if (refill && tryReload(sim, trip)) {
      sim.supply.buffer.claim(refill.product, refill.units);
      trip.refillProduct = refill.product;
      trip.refillUnits = refill.units;
      return;
    }
  }
  if (pallet.remaining === 0 && !sim.supply) {
    trip.stage = 'waitingReload';
    if (!tryReload(sim, trip)) {
      sim.journal.add(sim.tick, 'trip.stall', 'Waiting for a free reload bay', 'warn', { trip: trip.id });
    }
  } else {
    sim.assignReturnLocation(trip);
    trip.stage = 'toStorage';
    trip.goal = sim.locations[trip.returnLocationId].cell;
    robot.goal = trip.goal;
    robot.state = 'moving';
    robot.pinned = false;
  }
}

/** Waiting for a bay is not service: K is already free and the order may have shipped. */
function tryReload(sim: Simulator, trip: Trip): boolean {
  const robot = sim.robots[trip.robotId];
  const reload = sim.claimReloadCell(robot.cell, trip.id);
  if (reload < 0) return false;
  trip.stage = 'toReload';
  trip.reloadCell = reload;
  trip.goal = reload;
  sim.pallets[trip.palletId].state = 'reloading';
  robot.goal = reload;
  robot.state = 'moving';
  robot.pinned = false;
  sim.markPallet(trip.palletId);
  sim.markRobot(trip.robotId);
  sim.markTrip(trip.id);
  return true;
}

function closeBox(sim: Simulator, station: Station, order: Order, box: Box): void {
  if (order.assembledAt >= 0 || box.state !== 'filling') return;
  box.state = 'full';
  box.closedAt = sim.tick;
  order.state = 'assembled';
  order.assembledAt = sim.tick;
  sim.stats.ordersAssembled++;
  sim.measurements.assembly(sim.tick - order.createdAt);
  station.ordersDone++;
  sim.markBox(box.id);
  sim.markOrder(order.id);
  sim.journal.add(sim.tick, 'box.closed', `Box ${box.id} closed for order ${order.id} after ${sim.tick - order.createdAt} ticks`, 'info',
    { box: box.id, order: order.id, orderId: order.id, station: station.id, items: box.items.length });
}

/** Progress stations by one tick: box feed, belt window, release, box change. */
export function advanceStations(sim: Simulator): void {
  for (let index = 0; index < sim.stations.length; index++) {
    const station = sim.stations[index];
    switch (station.state) {
      case 'idle':
      case 'waitingPallet':
        break;
      case 'feedingBox': {
        station.countdown--;
        if (station.countdown <= 0) {
          const box = sim.boxes.get(station.boxId)!;
          const order = sim.orders.get(station.orderId)!;
          box.state = 'filling';
          order.state = 'assembling';
          order.revision++;
          sim.markBox(box.id);
          sim.markOrder(order.id);
          sim.journal.add(sim.tick, 'station.box-fed', `Station ${station.id} received box ${box.id} for order ${order.id}`, 'info',
            { station: station.id, box: box.id, order: order.id });
          station.state = 'waitingPallet';
          station.idleSince = sim.tick;
          serveRobotAt(sim, index);
        }
        sim.markStation(station.id);
        break;
      }
      case 'transferring':
        advanceArm(sim, index);
        break;
      case 'waitingWindow':
      case 'releasing':
        break; // Shared handoff is processed after all station states for the tick.
      case 'changingBox':
        station.countdown--;
        if (station.countdown <= 0) {
          station.state = 'idle';
          station.orderId = -1;
          station.idleSince = sim.tick;
          sim.journal.add(sim.tick, 'station.ready', `Station ${station.id} is ready for the next order`, 'info', { station: station.id });
        }
        sim.markStation(station.id);
        break;
    }
  }
}

/**
 * Prepare each closed box off the main line, then admit only on a real position
 * passing this tick. Sort all eligible stations together so station iteration
 * order cannot monopolize an empty slot.
 */
export function transferReadyBoxes(sim: Simulator): void {
  if (!sim.belt.running) return;
  const ready: Array<{ z: number; box: Box }> = [];
  for (const station of sim.stations) {
    if (station.state !== 'waitingWindow' && station.state !== 'releasing') continue;
    const box = sim.boxes.get(station.boxId)!;
    if (station.state === 'waitingWindow') {
      if (box.state !== 'full' || station.robotId >= 0) throw new Error('Station ' + station.id + ' cannot release its box');
      station.state = 'releasing';
      station.countdown = sim.config.boxReleaseTicks;
      box.state = 'releasing';
      sim.markBox(box.id);
      sim.markStation(station.id);
      sim.journal.add(sim.tick, 'box.release-start', 'Box ' + box.id + ' starts moving onto the belt', 'info',
        { box: box.id, station: station.id, orderId: box.orderId });
    } else if (station.countdown > 0) {
      station.countdown--;
      sim.markStation(station.id);
    }
    if (station.countdown <= 0) ready.push({ z: sim.map.yOf(station.cell), box });
  }
  const loaded = sim.belt.loadReady(ready, sim.tick);
  sim.stats.stationWaitingWindowTicks += ready.length - loaded.length;
  for (const box of loaded) {
    const station = sim.stations[box.stationId];
    const order = sim.orders.get(box.orderId)!;
    order.state = 'onBelt';
    order.waitReason = 'none';
    station.boxId = -1;
    station.state = 'changingBox';
    station.countdown = sim.config.boxChangeTicks;
    sim.markBox(box.id);
    sim.markOrder(order.id);
    sim.markStation(station.id);
    sim.journal.add(sim.tick, 'box.released', 'Box ' + box.id + ' for order ' + order.id + ' is on the belt', 'info',
      { box: box.id, station: station.id, slot: box.beltSlot, order: order.id, orderId: order.id, waited: sim.tick - box.closedAt });
  }
}

/** A station waiting for a pallet starts serving a robot that already stands on its cell. */
function serveRobotAt(sim: Simulator, stationIndex: number): boolean {
  const station = sim.stations[stationIndex];
  if (station.state !== 'waitingPallet') return false;
  for (const robot of sim.robots) {
    if (robot.cell !== station.cell || robot.tripId < 0 || robot.palletId < 0) continue;
    const trip = sim.trips.get(robot.tripId)!;
    if (trip.stage === 'toStation' && trip.goal === station.cell && trip.orderId === station.orderId) {
      return startVisit(sim, stationIndex, trip);
    }
  }
  return false;
}

/** After movement: stations in `waitingPallet` check for an arrived robot. */
export function serveWaitingStations(sim: Simulator): void {
  for (let index = 0; index < sim.stations.length; index++) {
    if (sim.stations[index].state === 'waitingPallet') serveRobotAt(sim, index);
  }
}

/** A free bay can be claimed by just one of the waiting trips. */
export function retryStalledTrips(sim: Simulator): void {
  for (const trip of sim.trips.values()) if (trip.stage === 'waitingReload' && sim.robots[trip.robotId].palletId === trip.palletId) tryReload(sim, trip);
}

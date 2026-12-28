import { blocksStationEntry, holdsAdmission, stationTripsInFlight } from './dispatch.ts';
import type { Simulator } from './world.ts';

/** Accounting stays active even if verbose debug checks and the trace are off. */
export function checkInventory(sim: Simulator): string[] {
  const totals = sim.inventoryByProduct();
  const problems = sim.supply?.buffer.check(totals.map(t => t.reloaded)) ?? [];
  for (const [product, row] of totals.entries()) {
    const expected = row.initial + row.reloaded;
    const present = row.onPallets + row.inHands + row.inBoxes + row.shipped;
    if (expected !== present) {
      problems.push('inventory ' + sim.productCode(product) + ': ' + expected + ' != ' + present + ' ' + JSON.stringify(row));
    }
  }
  if (totals.reduce((sum, row) => sum + row.shipped, 0) !== sim.stats.unitsShipped) {
    problems.push('shipped counts differ from per-product totals');
  }

  const packed = totals.reduce((sum, row) => sum + row.shipped + row.inBoxes, 0);
  if (packed !== sim.stats.unitsPacked) problems.push('packed counts differ from per-product totals');
  return problems;
}

/** Additional debug checks (01.7, 12.1, 12.2). */
export function checkInvariants(sim: Simulator): string[] {
  const problems = checkInventory(sim);
  const occupied = new Map<number, number>();
  const carriers = new Set<number>();
  const dropped = new Set<number>();
  for (const pallet of sim.pallets) {
    if (pallet.remaining < 0 || pallet.remaining > sim.config.palletCapacity) {
      problems.push(`pallet ${pallet.id} has invalid remaining ${pallet.remaining}`);
    }
    if (pallet.state === 'stranded') {
      const task = pallet.relocationId === undefined ? sim.trips.get(pallet.tripId) : sim.relocations.get(pallet.relocationId);
      const r = task && sim.robots[task.robotId];
      if (!r || r.palletId >= 0 || (!r.recovery && r.goal !== pallet.cell) || pallet.carrier >= 0
        || pallet.cell < 0 || pallet.cell >= sim.map.size || sim.parked[pallet.cell] || dropped.has(pallet.cell))
        problems.push('invalid stranded pallet ' + pallet.id);
      dropped.add(pallet.cell);
    } else if (pallet.state === 'parked') {
      if (pallet.carrier !== -1) problems.push('parked pallet ' + pallet.id + ' still has a carrier');
      if (pallet.cell < 0) problems.push(`pallet ${pallet.id} is ${pallet.state} without a cell`);
      else if (occupied.has(pallet.cell)) problems.push(`cell ${pallet.cell} holds pallets ${occupied.get(pallet.cell)} and ${pallet.id}`);
      else occupied.set(pallet.cell, pallet.id);
      if (sim.parked[pallet.cell] !== 1) problems.push(`pallet ${pallet.id} at cell ${pallet.cell} is not registered as an obstacle`);
    } else {
      if (pallet.cell !== -1) problems.push('carried pallet ' + pallet.id + ' still has a storage cell');
      if (pallet.carrier < 0) problems.push(`pallet ${pallet.id} is ${pallet.state} without a carrier`);
      else if (carriers.has(pallet.carrier)) problems.push(`robot ${pallet.carrier} carries two pallets`);
      else carriers.add(pallet.carrier);
      const robot = sim.robots[pallet.carrier];
      if (robot?.palletId !== pallet.id) problems.push(`robot ${pallet.carrier} does not reference carried pallet ${pallet.id}`);
    }
  }

  for (let cell = 0; cell < sim.parked.length; cell++) {
    if (sim.parked[cell] !== Number(occupied.has(cell))) problems.push('incorrect obstacle at cell ' + cell);
  }
  for (const location of sim.locations) {
    if (location.bufferBy !== undefined && (location.palletId >= 0 || location.reservedBy >= 0 || sim.trips.get(location.bufferBy)?.bufferLocationId !== location.id)) problems.push("invalid staging lease at " + location.id);
    if (location.palletId !== (occupied.get(location.cell) ?? -1)) problems.push('incorrect occupant at location ' + location.id);
    if (location.palletId >= 0) {
      const pallet = sim.pallets[location.palletId];
      if (!pallet || pallet.cell !== location.cell) problems.push(`location ${location.id} references pallet ${location.palletId} that is not there`);
      if (location.reservedBy >= 0 || location.relocationReservedBy !== undefined) problems.push(`location ${location.id} is both occupied and reserved`);
    } else if (location.reservedBy >= 0) {
      if (location.relocationReservedBy !== undefined) problems.push('slot has both customer and relocation reservations ' + location.id);
      const trip = sim.trips.get(location.reservedBy);
      if (!trip || trip.stage === 'done' || trip.returnLocationId !== location.id) {
        problems.push(`location ${location.id} is reserved by stale trip ${location.reservedBy}`);
      }
    } else if (location.relocationReservedBy !== undefined && sim.relocations.get(location.relocationReservedBy)?.to !== location.cell) {
      problems.push('dangling relocation destination at location ' + location.id);
    }
  }

  for (const move of sim.relocations.values()) {
    const robot = sim.robots[move.robotId], pallet = sim.pallets[move.palletId];
    const target = sim.locationByCell.get(move.to), source = sim.locationByCell.get(move.from);
    const carrying = move.stage === 'toStorage' || move.stage === 'park';
    const goal = carrying ? move.to : move.from;
    if (!robot || !pallet || robot.relocationId !== move.id || pallet.relocationId !== move.id
      || robot.tripId >= 0 || pallet.tripId >= 0 || (!robot.recovery && pallet.state !== 'stranded' && robot.goal !== goal) || move.goal !== goal
      || target?.relocationReservedBy !== move.id || target.palletId >= 0 || target.reservedBy >= 0
      || (carrying ? pallet.state !== 'stranded' && (pallet.state !== 'carried' || pallet.carrier !== robot.id || robot.palletId !== pallet.id || pallet.cell >= 0)
        : pallet.state !== 'parked' || pallet.cell !== move.from || robot.palletId >= 0 || source?.palletId !== pallet.id)) {
      problems.push('inconsistent relocation ownership or physical stage: ' + move.id);
    }
  }
  for (const pallet of sim.pallets) if (pallet.relocationId !== undefined && sim.relocations.get(pallet.relocationId)?.palletId !== pallet.id) {
    problems.push('stale relocation on pallet ' + pallet.id);
  }
  for (const robot of sim.robots) if (robot.relocationId !== undefined && sim.relocations.get(robot.relocationId)?.robotId !== robot.id) {
    problems.push('stale relocation on robot ' + robot.id);
  }
  if (sim.stats.denseMovesStarted - sim.stats.denseMovesDone - sim.stats.denseMovesCancelled !== sim.relocations.size) problems.push('relocation counters differ from live work');

  // A reserved unit remains promised while it is in the arm. It is
  // subtracted only on placement, even if the robot is still retracting.
  const promised = new Map<number, Map<number, number>>();
  const stationEntry = new Set<number>();
  let openTrips = 0;
  const stagedStations = new Map<number, number>();
  for (const trip of sim.trips.values()) {
    if (trip.stage === 'done') {
      if (trip.reloadCell >= 0) problems.push(`finished trip ${trip.id} still holds reload bay ${trip.reloadCell}`);
      if (trip.activeVisitIndex !== -1 || (!trip.restock && !trip.visits.length) || trip.visits.some(v => v.state !== 'done' || v.remaining !== 0)) {
        problems.push('finished trip still has unfinished commitments ' + trip.id);
      }
      continue;
    }
    openTrips++;
    if (trip.bufferLocationId !== undefined) {
      const buffer = sim.locations[trip.bufferLocationId];
      const count = (stagedStations.get(trip.stationId) ?? 0) + 1;
      if (!sim.config.stageNextPallet || sim.config.denseStorage || count > sim.stagingDepth
        || buffer?.bufferBy !== trip.id || trip.activeVisitIndex !== trip.visits.length - 1 || (!sim.flowDispatch && trip.visits.length !== 1)
        || !['toPallet', 'holding', 'grab', 'toStation'].includes(trip.stage)
        || (trip.stage === 'toStation' && trip.goal !== buffer.cell)) problems.push('invalid staged visit ' + trip.id);
      stagedStations.set(trip.stationId, count);
    }
    if (!trip.restock && trip.bufferLocationId === undefined && blocksStationEntry(trip.stage)) {
      if (stationEntry.has(trip.stationId)) problems.push('multiple station entry permits for station ' + trip.stationId);
      stationEntry.add(trip.stationId);
    }
    const robot = sim.robots[trip.robotId];
    const pallet = sim.pallets[trip.palletId];
    if (!robot || !pallet) { problems.push(`trip ${trip.id} references missing entities`); continue; }
    if (robot.tripId !== trip.id) problems.push(`robot ${robot.id} does not reference trip ${trip.id}`);
    if (pallet.tripId !== trip.id) problems.push(`pallet ${pallet.id} does not reference trip ${trip.id}`);
    const active = trip.visits[trip.activeVisitIndex];
    const last = trip.visits[trip.visits.length - 1];
    const station = active && sim.stations[active.stationId];
    const alias = active ?? last;
    if (trip.restock) {
      if (!sim.supply || alias || trip.stationId !== -1 || trip.orderId !== -1 || trip.activeVisitIndex !== -1
        || trip.stage === 'service' || trip.stage === 'toStation' || trip.stage === 'waitingReload')
        problems.push('Invalid replenishment trip ' + trip.id);
    } else if (!alias || holdsAdmission(trip.stage) !== !!active
      || trip.stationId !== alias.stationId || trip.orderId !== alias.orderId || trip.quantity !== alias.quantity) {
      problems.push('active visit projection disagrees for trip ' + trip.id);
    }
    let outstanding = 0;
    for (const [index, visit] of trip.visits.entries()) {
      if (visit.id !== index || !Number.isInteger(visit.quantity) || visit.quantity <= 0
        || !Number.isInteger(visit.remaining) || visit.remaining < 0 || visit.remaining > visit.quantity) {
        problems.push('invalid quantity or ID for visit ' + index + ' of trip ' + trip.id);
      }
      if (visit.state === 'done') {
        if (visit.remaining !== 0 || visit.startedAt < visit.plannedAt || visit.finishedAt < visit.startedAt
          || (active && index >= trip.activeVisitIndex)) problems.push('invalid completed visit for trip ' + trip.id);
        continue;
      }
      if (!active || index < trip.activeVisitIndex || visit.finishedAt >= 0) problems.push('unowned pending visit for trip ' + trip.id);
      if (visit.state === 'serving') {
        const placed = Math.max(0, station?.arm.unit ?? 0);
        if (visit !== active || trip.stage !== 'service' || station?.tripId !== trip.id
          || visit.startedAt < visit.plannedAt || placed > visit.quantity || visit.remaining !== visit.quantity - placed) {
          problems.push('inconsistent service progress for trip ' + trip.id);
        }
      } else {
        if (visit.remaining !== visit.quantity || visit.startedAt >= 0 || (visit === active && trip.stage === 'service')) {
          problems.push('invalid pending quantity for trip ' + trip.id);
        }
        // Future visits carry a reserved exclusive approach, independent of K.
        if (visit !== active) {
          if (stationEntry.has(visit.stationId)) problems.push('multiple station entry permits for station ' + visit.stationId);
          stationEntry.add(visit.stationId);
        }
      }
      const order = sim.orders.get(visit.orderId);
      const target = sim.stations[visit.stationId];
      if (!order || !target || order.stationId !== visit.stationId || target.orderId !== visit.orderId
        || pallet.product !== trip.product || !order.lines.some(line => line.product === trip.product)) {
        problems.push('trip ' + trip.id + ' visit does not match an active order line and station');
      } else {
        const lines = promised.get(order.id) ?? new Map<number, number>();
        lines.set(trip.product, (lines.get(trip.product) ?? 0) + visit.remaining);
        promised.set(order.id, lines);
      }
      outstanding += visit.remaining;
    }
    const inHand = Number(trip.stage === 'service' && (station?.arm.hand ?? -1) >= 0);
    if (outstanding > pallet.remaining + inHand) problems.push('stock over-reserved for pallet ' + pallet.id);
    const reserved = trip.returnLocationId >= 0;
    const needsReservation = sim.config.storagePolicy === 'original' || sim.config.denseStorage
      ? pallet.carrier >= 0 || pallet.state === 'stranded' : trip.stage === 'toStorage' || trip.stage === 'park';
    if (reserved !== needsReservation || (reserved && sim.locations[trip.returnLocationId]?.reservedBy !== trip.id)) {
      problems.push('missing or premature storage reservation for trip ' + trip.id);
    }
    if (trip.reloadCell >= 0 && sim.reloadReserved[trip.reloadCell] !== trip.id) {
      problems.push('reload reservation mismatch for trip ' + trip.id);
    }
  }

  if (openTrips !== sim.stats.tripsCreated - sim.stats.tripsDone) problems.push('trip counters differ from live trips');
  if (sim.supply) {
    const { held } = sim.supply.buffer.report();
    for (const trip of sim.trips.values()) {
      if (trip.refillProduct === undefined) {
        if (trip.refillUnits !== undefined || trip.reloadCell >= 0) problems.push('Missing stock claim on trip ' + trip.id);
        continue;
      }
      const p = sim.pallets[trip.palletId];
      if (trip.reloadCell < 0 || trip.stage === 'done' || !p || (p.remaining > 0 && p.product !== trip.refillProduct)
        || trip.refillUnits === undefined || !Number.isSafeInteger(trip.refillUnits)
        || trip.refillUnits > sim.config.palletCapacity - p.remaining || trip.refillUnits <= 0)
        problems.push('Unexpected stock claim on trip ' + trip.id);
      held[trip.refillProduct] -= trip.refillUnits ?? 0;
    }
    if (held.some(n => n !== 0)) problems.push('Unmatched inbound stock claims');
  }

  let unshipped = 0;
  let unassembled = 0;
  for (const order of sim.orders.values()) {
    if (order.state !== 'shipped') unshipped++;
    if (order.assembledAt < 0) unassembled++;
    let reservedTotal = 0;
    for (const line of order.lines) {
      if (line.packed < 0 || line.reserved < 0) problems.push(`order ${order.id} has negative line counters`);
      if (line.packed > line.requested) problems.push(`order ${order.id} packed ${line.packed} > requested ${line.requested}`);
      if (line.packed + line.reserved > line.requested) problems.push(`order ${order.id} over-reserved: ${line.packed}+${line.reserved} > ${line.requested}`);
      if (line.reserved !== (promised.get(order.id)?.get(line.product) ?? 0)) {
        problems.push('unmatched reservation for order ' + order.id + ' product ' + line.product);
      }
      reservedTotal += line.reserved;
    }
    if (reservedTotal === 0 && order.state === 'assembling') {
      // Every line is either packed or cannot be served; the station must not wait forever silently.
      const unserved = order.lines.some((line) => line.packed < line.requested);
      if (unserved && order.waitReason === 'none') problems.push(`order ${order.id} is assembling without reservations and without a wait reason`);
    }
    if (order.stationId >= 0 && order.boxId < 0) problems.push('assigned order ' + order.id + ' has no box');
    if (order.boxId >= 0) {
      const box = sim.boxes.get(order.boxId);
      const packed = order.lines.reduce((sum, line) => sum + line.packed, 0);
      if (!box || box.orderId !== order.id || box.items.length !== packed
        || order.lines.some((line) => box.items.filter((product) => product === line.product).length !== line.packed)) {
        problems.push('box content differs from packed lines of order ' + order.id);
      }
    }
  }
  if (unshipped !== sim.stats.ordersCreated - sim.stats.ordersShipped) problems.push('shipment counters differ from live orders');
  if (unassembled !== sim.stats.ordersCreated - sim.stats.ordersAssembled) problems.push('assembly counters differ from live orders');

  for (const box of sim.boxes.values()) {
    const owner = sim.orders.get(box.orderId);
    if (!owner || owner.boxId !== box.id || owner.stationId !== box.stationId) {
      problems.push('orphan or duplicate box ' + box.id + ' for order ' + box.orderId);
    }
    if (box.items.length > sim.config.boxCapacity) problems.push(`box ${box.id} holds ${box.items.length} units`);
    if (box.state === 'shipped') {
      if (box.beltSlot >= 0) problems.push(`shipped box ${box.id} still references belt slot ${box.beltSlot}`);
    }
    if (box.state === 'onBelt' && (box.beltSlot < 0 || sim.belt.slotBox[box.beltSlot] !== box.id)) {
      problems.push(`box ${box.id} claims belt slot ${box.beltSlot} that does not reference it`);
    }
    if (box.state === 'filling' || box.state === 'full' || box.state === 'releasing') {
      const station = sim.stations[box.stationId];
      if (!station || station.boxId !== box.id) problems.push(`box ${box.id} is at station ${box.stationId} that does not reference it`);
    }
  }
  const beltPositions: number[] = [];
  for (let slot = 0; slot < sim.belt.slotCount; slot++) {
    const boxId = sim.belt.slotBox[slot];
    if (boxId >= 0) {
      const box = sim.boxes.get(boxId);
      if (!box || box.state !== 'onBelt' || box.beltSlot !== slot) {
        problems.push('incorrect belt slot ' + slot + ' for box ' + boxId);
        continue;
      }
      if (!box.items.length || box.closedAt < 0 || box.releasedAt < box.closedAt) problems.push('unsealed or empty box ' + boxId + ' on belt');
      if (Math.abs(box.beltZ - sim.belt.zAt(slot)) > 1e-8 || box.beltZ < sim.belt.startZ - 1e-8 || box.beltZ > sim.belt.endZ + 1e-8) {
        problems.push('incorrect belt position ' + box.beltZ + ' for box ' + boxId);
      }
      // Directed conveyors enforce exclusive occupancy by tile. Different columns can share z.
      if (sim.config.floor?.shipping !== 'custom') beltPositions.push(box.beltZ);
    }
  }
  beltPositions.sort((a, b) => a - b);
  for (let i = 1; i < beltPositions.length; i++) {
    if (beltPositions[i] - beltPositions[i - 1] + 1e-8 < sim.belt.pitch) problems.push('overlapping boxes on the belt');
  }

  const robotCells = new Map<number, number>();
  for (const robot of sim.robots) {
    if (robot.cell < 0 || robot.cell >= sim.map.size) problems.push(`robot ${robot.id} has invalid cell ${robot.cell}`);
    else if (robotCells.has(robot.cell)) problems.push(`robots ${robotCells.get(robot.cell)} and ${robot.id} share cell ${robot.cell}`);
    else robotCells.set(robot.cell, robot.id);
    if (robot.palletId >= 0 && dropped.has(robot.cell)) problems.push('loaded robot on a dropped pallet ' + robot.id);
    if (sim.recovery.state && robot.cell === sim.recovery.cell && !robot.recovery) problems.push('working robot overlaps tow ' + robot.id);
    if (robot.recovery === 'towed' && (robot.cell !== sim.recovery.cell || sim.recovery.target !== robot.id))
      problems.push('towed robot missing from recovery unit ' + robot.id);
    if (robot.recovery && (!robot.pinned || robot.palletId >= 0)) problems.push('mobile or loaded failed robot ' + robot.id);
    if (robot.palletId >= 0 && sim.pallets[robot.palletId]?.carrier !== robot.id) problems.push(`robot ${robot.id} references pallet ${robot.palletId} it does not carry`);
  }

  for (const cell of sim.reloadCells) {
    const id = sim.reloadReserved[cell];
    if (id >= 0 && sim.trips.get(id)?.reloadCell !== cell) problems.push('stale reload reservation at ' + cell);
  }
  const stationRobots = new Set<number>();
  for (const station of sim.stations) {
    if (stationTripsInFlight(sim, station.id) > sim.config.maxTripsPerStation) {
      problems.push('station ' + station.id + ' exceeds admission limit K');
    }
    if (station.robotId >= 0) {
      if (stationRobots.has(station.robotId)) problems.push(`robot ${station.robotId} is served by two stations`);
      stationRobots.add(station.robotId);
      if (sim.robots[station.robotId]?.cell !== station.cell) problems.push(`station ${station.id} serves robot ${station.robotId} that is not on its cell`);
    }
    const { arm } = station;
    if (station.state === 'transferring') {
      const trip = sim.trips.get(station.tripId);
      const pallet = trip && sim.pallets[trip.palletId];
      const robot = sim.robots[station.robotId];
      const box = sim.boxes.get(station.boxId);
      if (!trip || !pallet || !robot || !box || trip.stage !== 'service' || trip.robotId !== robot.id
        || !robot.pinned || robot.goal !== station.cell || arm.phase === 'rest' || arm.units !== trip.quantity) {
        problems.push('inconsistent active visit at station ' + station.id);
      } else if (arm.phase === 'pick' || arm.phase === 'place') {
        const picked = arm.phase === 'place';
        if (arm.sourceSlot < 0 || arm.sourceSlot !== pallet.remaining - Number(!picked)
          || arm.targetSlot !== box.items.length || arm.hand !== (picked ? trip.product : -1)) {
          problems.push('inconsistent transfer slots at station ' + station.id);
        }
      } else if (arm.hand >= 0) {
        problems.push('station ' + station.id + ' holds an item outside transfer');
      }
    } else if (station.tripId >= 0 || station.robotId >= 0 || arm.phase !== 'rest' || arm.hand >= 0
      || arm.sourceSlot !== -1 || arm.targetSlot !== -1) {
      problems.push('station ' + station.id + ' retained visit state after retraction');
    }
  }
  return problems;
}

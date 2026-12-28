import { availableCarrier, flowCandidates } from './flow.ts';
import type { Simulator } from './world.ts';
import type { AssignmentCandidate, AssignmentDecision, Cell, Order, OrderCandidate, OrderLine, Pallet, Robot, Station, Trip, TripProposal, TripStage, VisitProposal, WaitReason } from './types.ts';
import { estimateCoverage, greedyMatch, hungarianMatch } from './matching.ts';
import { pickInt } from './rng.ts';
import { continuationScore, endpointDistance, pickupArrival, recordRetargetRejection, revisableStorageTail, unmet } from './trip-planning.ts';
export { endpointDistance } from './trip-planning.ts';

/** Same-tick ties use order creation ID, never the iteration order of an object store. */
function fifo(a: Order, b: Order): number {
  return a.createdAt - b.createdAt || a.id - b.id;
}

export function dispatch(sim: Simulator): void {
  assignOrders(sim);
  if (sim.config.denseStorage && sim.denseClearing.beforeDispatch(sim)) return;
  const pool = pickupPool(sim);
  if (sim.flowDispatch) matchReturns(sim, pool);
  else if (sim.config.tripPolicy === 'adaptive') reviseStorageTails(sim, pool);
  assignTrips(sim, pool);
  if (sim.supply) sim.dispatchRestocks();
  clearApproaches(sim);
  if (sim.config.denseStorage) sim.denseClearing.discover(sim);
}

/** Score all queued orders for this station without acquiring stock. */
function orderCandidates(sim: Simulator, station: Station, queued: readonly Order[]): OrderCandidate[] {
  const quote = sim.loadedPickupQuotes(station.cell);
  const stock = new Map<number, Array<{ units: number; cost: number }>>();
  for (const pallet of sim.pallets) {
    if (pallet.state !== 'parked' || pallet.tripId >= 0 || pallet.relocationId !== undefined || pallet.remaining <= 0) continue;
    const cost = quote(pallet.cell);
    if (cost < 0) continue;
    const list = stock.get(pallet.product) ?? [];
    list.push({ units: pallet.remaining, cost });
    stock.set(pallet.product, list);
  }
  return queued.map(order => {
    const score = { orderId: order.id, cost: 0, missingUnits: 0, trips: 0 };
    for (const line of order.lines) {
      const row = estimateCoverage(line.requested, stock.get(line.product) ?? []);
      score.cost += row.cost;
      score.missingUnits += row.missingUnits;
      score.trips += row.trips;
    }
    return score;
  });
}

// Count units promised to open boxes, including visits still being planned.
// Goods in the buffer cannot be picked until a robot has filled a pallet.
function freeStock(sim: Simulator): number[] {
  const free = Array<number>(sim.config.productCount).fill(0);
  for (const p of sim.pallets) free[p.product] += p.remaining;
  for (const station of sim.stations) {
    const order = sim.orders.get(station.orderId);
    if (!order) continue;
    if (station.arm.hand >= 0) free[station.arm.hand]++;
    for (const line of order.lines) free[line.product] -= line.requested - line.packed;
  }
  return free;
}

/** Lock one order to each station; stock is still reserved per visit, not per box. */
function assignOrders(sim: Simulator): void {
  const idle = sim.stations.filter(station =>
    (station.state === 'idle' || (sim.flowDispatch && station.state === 'changingBox')) && sim.operations.station(station.id))
    .sort((a, b) => a.idleSince - b.idleSince || a.id - b.id);
  if (!idle.length) return;
  let queued = [...sim.orders.values()].filter(order => order.state === 'queued' && order.createdAt <= sim.tick).sort(fifo);
  const free = sim.supply && queued.length ? freeStock(sim) : undefined;
  for (const station of idle) {
    if (free && queued.length) {
      const eligible = queued.filter(order => {
        const ready = order.lines.every(line => free[line.product] >= line.requested);
        if (!ready) setOrderWait(sim, order, 'noStock');
        return ready;
      });
      // On a tiny custom layout, the last units may have to be picked before
      // a pallet can switch products. Allow one such box, never a row of them.
      if (!eligible.length && free.every(n => n >= 0) && sim.pallets.every(p => p.remaining > 0)) {
        const drain = queued.find(order => order.lines.some(line => free[line.product] > 0 && free[line.product] <= line.requested));
        if (drain) eligible.push(drain);
      }
      queued = eligible;
    }
    if (!queued.length) break;
    const strategy = sim.config.orderStrategy;
    const flow = strategy === 'flow' ? flowCandidates(sim, station, queued) : undefined;
    const evaluated = flow?.length ?? queued.length;
    const candidates = strategy === 'fifo'
      ? queued.slice(0, 5).map(order => ({ orderId: order.id, cost: null, missingUnits: 0, trips: 0 }))
      // The input is FIFO; a stable sort preserves that order for equal scores.
      : flow?.slice(0, 5) ?? orderCandidates(sim, station, queued).sort((a, b) => a.missingUnits - b.missingUnits || a.cost! - b.cost!).slice(0, 5);
    const chosen = candidates[0];
    const [order] = queued.splice(queued.findIndex(entry => entry.id === chosen.orderId), 1);
    if (free) for (const line of order.lines) free[line.product] -= line.requested;
    const boxId = sim.createBox(order.id, station.id);
    order.state = 'assigned';
    order.waitReason = 'none';
    order.stationId = station.id;
    order.boxId = boxId;
    order.assignedAt = sim.tick;
    order.selection = { strategy, evaluated, candidates, selected: chosen };
    // A box already on the belt frees the order slot. Keep every remaining
    // change tick before the new feed, but dispatch the carrier now.
    const change = station.state === 'changingBox' ? station.countdown : 0;
    station.state = 'feedingBox';
    station.orderId = order.id;
    station.boxId = boxId;
    station.countdown = change + sim.config.boxFeedTicks;
    sim.stats.ordersAssigned++;
    sim.markOrder(order.id);
    sim.markStation(station.id);
    sim.journal.add(sim.tick, 'order.assigned', `Order ${order.id} → station ${station.id}, box ${boxId}`, 'info',
      { order: order.id, orderId: order.id, station: station.id, box: boxId, strategy, cost: chosen.cost ?? -1, missingUnits: chosen.missingUnits });
  }
  // An order that is now feasible may still be waiting for a free station.
  if (free) for (const order of queued) {
    if (order.waitReason === 'noStock' && order.lines.every(line => free[line.product] >= line.requested)) {
      setOrderWait(sim, order, 'noStation');
    }
  }
}

export function setOrderWait(sim: Simulator, order: Order, reason: WaitReason): void {
  if (order.waitReason === reason) return;
  order.waitReason = reason;
  sim.markOrder(order.id);
  if (reason !== 'none') {
    sim.journal.add(sim.tick, 'order.wait', `Order ${order.id} waits: ${reason}`, reason === 'invalid' ? 'error' : 'info',
      { order: order.id, orderId: order.id, station: order.stationId, reason });
  }
}

type PalletQuote = AssignmentCandidate & { pallet: Pallet; witness: Robot };
type TripRow = Omit<TripProposal, 'robot'> & {
  selected: PalletQuote;
  separate?: AssignmentDecision['separate'];
  palletQuotes: PalletQuote[];
  candidates: AssignmentCandidate[];
  evaluated: number;
};
const lineCost = (quote: AssignmentCandidate) => quote.cost + (quote.extraTicks ?? 0);
const comparePallets = (a: AssignmentCandidate, b: AssignmentCandidate): number =>
  lineCost(a) - lineCost(b) || a.cost - b.cost || a.palletId - b.palletId || a.robotId - b.robotId;
const compareRobots = (a: AssignmentCandidate, b: AssignmentCandidate): number =>
  a.toPallet - b.toPallet || a.robotId - b.robotId;

function candidate(pallet: Pallet, robot: Robot, toPallet: number, toStation: number): AssignmentCandidate {
  return { palletId: pallet.id, robotId: robot.id, toPallet, toStation, cost: toPallet + toStation };
}

/** Price the rest of the line without reserving a future pallet. Handling
 * per item is common to all choices. Each extra visit adds another grab,
 * loaded/empty movement, setup and retraction. */
function priceRemainder(sim: Simulator, need: number, quotes: PalletQuote[]): void {
  const overhead = sim.config.grabTicks + 2 * sim.config.setupTicks;
  // Keep at most 'need' cheapest distinct pallets of each useful size.
  // Even after excluding the first pickup the tail needs at most need - 1.
  const counts = new Map<number, number>();
  const stock = quotes.some(q => q.pallet.remaining < need)
    ? [...quotes].sort(comparePallets).flatMap(q => {
      const units = Math.min(q.pallet.remaining, need);
      const count = counts.get(units) ?? 0;
      if (count >= need) return [];
      counts.set(units, count + 1);
      return [{ id: q.palletId, units, cost: q.cost + overhead }];
    }) : [];
  for (const quote of quotes) {
    quote.remaining = quote.pallet.remaining;
    const short = need - quote.remaining;
    quote.extraTicks = short > 0 ? estimateCoverage(short, stock.filter(item => item.id !== quote.palletId)).cost : 0;
    if (sim.supply && short < 0) {
      // Keeping an extra partly used pallet ties up replenishment capacity.
      const handling = sim.config.grabTicks + sim.config.parkTicks;
      quote.extraTicks += Math.ceil(-short * handling / sim.config.palletCapacity);
    }
  }
}

function activeOrders(sim: Simulator): Array<{ station: Station; order: Order }> {
  const active: { station: Station; order: Order }[] = [];
  for (const station of sim.stations) {
    if (station.state !== 'waitingPallet' && station.state !== 'transferring' && station.state !== 'feedingBox') continue;
    const order = sim.orders.get(station.orderId);
    if (order && order.assembledAt < 0 && order.createdAt <= sim.tick) active.push({ station, order });
  }
  return active.sort((a, b) => fifo(a.order, b.order));
}

interface ExtraClaims {
  need(order: Order, product: Pallet['product']): number;
  count(station: number): number;
  add(order: Order, product: Pallet['product'], station: number, quantity: number): void;
}

function plannedContinuations(sim: Simulator, row: TripRow, active: ReturnType<typeof activeOrders>, claims: ExtraClaims, pool: PickupPool): VisitProposal[] {
  const followups: VisitProposal[] = [];
  const { pallet, quantity, selected } = row;
  let left = pallet.remaining - quantity;
  let source = sim.stations[row.stationId].cell;
  // Include preparation, all item transfers and retraction for each earlier stop.
  const serviceTicks = (units: number) => 2 * sim.config.setupTicks + units * sim.config.pickTicks;
  // A queued pickup behind another promise has no known departure time.
  if (claims.count(row.stationId) > 1) return [];
  const first = sim.stations[row.stationId];
  let departure = Math.max(pickupArrival(sim, selected), first.state === 'feedingBox' ? first.countdown : 0) + serviceTicks(quantity);
  while (left > 0) {
    let found = false;
    // FIFO among positive opportunities. One positive quantity per visit bounds
    // both work and route length by the pallet's actual stock, not station count.
    for (const { station, order } of active) {
      const need = claims.need(order, pallet.product);
      const units = Math.min(left, need);
      if (units <= 0 || claims.count(station.id) > 0 || !canContinueAt(sim, station)) continue;
      const parallel = pool.independent(pallet.product, need, station);
      if (!parallel && units < need && pool.wouldSplit(pallet.product, need, station)) continue;
      const score = continuationScore(sim, pallet, source, order, station, { departure, units, need, parallel });
      if (score?.parallelFinishTicks !== undefined && score.parallelFinishTicks <= score.finishTicks) {
        row.separate ??= { ...score, orderId: order.id, stationId: station.id };
      }
      if (!score || score.score <= 0) continue;
      const decision = { ...score, tick: sim.tick, reason: 'chain-at-issue' as const, orderId: order.id, stationId: station.id,
        visitId: followups.length + 1, fromGoal: source, toGoal: station.cell };
      followups.push({ order, stationId: station.id, quantity: units, decision });
      claims.add(order, pallet.product, station.id, units);
      left -= units;
      source = station.cell;
      departure += score.directTicks - 1 + score.waitTicks + serviceTicks(units);
      found = true;
      break;
    }
    if (!found) break;
  }
  return followups;
}

// Reuse a nearby return even for a later line. Compare with the best new
// pickup across the whole box. Never split a line just to save a parking leg.
function matchReturns(sim: Simulator, pool: PickupPool): void {
  const returns = new Set([...sim.trips.values()].filter(t => availableCarrier(sim, t)));
  for (const { station, order } of activeOrders(sim)) {
    if (!returns.size) break;
    if (sim.stagedFor(station.id) || !order.lines.some(line => unmet(order, line.product) > 0)) continue;
    // The detour must fit roughly one average arm visit. A fresh
    // pickup has an additional empty approach and lift.
    const dist = pool.toStation(station);
    let best: Trip | undefined;
    let cost = Infinity;
    for (const trip of returns) {
      const need = unmet(order, trip.product);
      const left = sim.pallets[trip.palletId].remaining - need;
      if (need <= 0 || left < 0) continue;
      const d = dist(sim.robots[trip.robotId].cell);
      if (d < 0 || d > 15 || d + left / 10 >= cost) continue;
      best = trip;
      cost = d + left / 10;
    }
    if (!best) continue;
    const direct = canContinueAt(sim, station);
    const buffer = direct ? undefined : sim.stagingBuffer(station, new Set());
    if (!direct && !buffer) continue;
    if (cost > 6 && order.lines.some(line => {
      const need = unmet(order, line.product);
      return need > 0 && (pool.independent(line.product, need, station)?.cost ?? Infinity) + 1 < cost;
    })) continue;
    const quantity = unmet(order, best.product);
    const score = continuationScore(sim, sim.pallets[best.palletId], sim.robots[best.robotId].cell, order, station,
      { departure: 0, units: quantity, need: quantity, parkingCell: best.goal });
    if (!score || score.score <= 0) continue;
    const decision = { ...score, tick: sim.tick, reason: 'reuse-carried-pallet' as const, orderId: order.id,
      stationId: station.id, visitId: best.visits.length, fromGoal: best.goal, toGoal: station.cell };
    if (sim.redirectReturningTrip(best, { order, stationId: station.id, quantity, decision }, buffer)) returns.delete(best);
  }
}

function reviseStorageTails(sim: Simulator, pool: PickupPool): void {
  const active = activeOrders(sim);
  const incoming = active.filter(({ order }) => order.assignedAt === sim.tick);
  if (!incoming.length) return;
  for (const trip of sim.trips.values()) {
    const pallet = sim.pallets[trip.palletId];
    if (trip.finishedAt >= 0 || pallet.carrier !== trip.robotId) continue;
    for (const { station, order } of incoming) {
      if (unmet(order, pallet.product) <= 0) continue;
      if (!revisableStorageTail(sim, trip)) {
        recordRetargetRejection(sim, trip, order, station, 'protected-operation');
        break;
      }
      if (!pallet.remaining) {
        recordRetargetRejection(sim, trip, order, station, 'no-stock');
        break;
      }
      if (!canContinueAt(sim, station)) {
        recordRetargetRejection(sim, trip, order, station, 'station-busy');
        continue;
      }
      if (active.some(row => fifo(row.order, order) < 0 && unmet(row.order, pallet.product) > 0 && canContinueAt(sim, row.station))) {
        recordRetargetRejection(sim, trip, order, station, 'older-order');
        continue;
      }
      const robot = sim.robots[trip.robotId];
      const need = unmet(order, pallet.product);
      const quantity = Math.min(pallet.remaining, need);
      const parallel = pool.independent(pallet.product, need, station);
      if (!parallel && quantity < need && pool.wouldSplit(pallet.product, need, station)) {
        recordRetargetRejection(sim, trip, order, station, 'split');
        continue;
      }
      const score = continuationScore(sim, pallet, robot.cell, order, station,
        { departure: 0, units: quantity, need, parallel, parkingCell: trip.goal });
      if (!score || score.score <= 0) {
        const reason = !score ? 'unreachable' : score.parallelFinishTicks !== undefined && score.parallelFinishTicks <= score.finishTicks
          ? 'parallel' : 'no-benefit';
        recordRetargetRejection(sim, trip, order, station, reason, score ?? undefined);
        continue;
      }
      const decision = { ...score, tick: sim.tick, reason: 'reuse-carried-pallet' as const, orderId: order.id,
        stationId: station.id, visitId: trip.visits.length, fromGoal: trip.goal, toGoal: station.cell };
      if (sim.redirectReturningTrip(trip, { order, stationId: station.id, quantity, decision })) break;
      recordRetargetRejection(sim, trip, order, station, 'stale', score);
    }
  }
}

type PickupPool = ReturnType<typeof pickupPool>;

/** One dispatch snapshot. Evaluating another delivery never claims stock,
 * consumes a robot, draws from the RNG or looks at future orders. */
function pickupPool(sim: Simulator) {
  const idle = sim.robots.filter(r => sim.operations.robot(r.id) && r.tripId < 0 && r.palletId < 0
    && !r.pinned && r.relocationId === undefined && r.state === 'idle').sort((a, b) => a.id - b.id);
  const witnessPool = new Set(idle);
  const takenPallets = new Set<number>();
  const robotDistance = new Map<number, Int32Array>();
  const stationDistance = new Map<number, (pallet: Cell) => number>();
  const toPallet = (robot: Robot, pallet: Pallet): number => {
    let distances = robotDistance.get(robot.id);
    if (!distances) {
      distances = sim.emptyDistancesFrom(robot.cell);
      robotDistance.set(robot.id, distances);
    }
    const distance = distances[pallet.cell];
    return distance >= 0 ? distance : Infinity;
  };
  const toStation = (station: Station) => {
    let quote = stationDistance.get(station.id);
    if (!quote) {
      quote = sim.loadedPickupQuotes(station.cell);
      stationDistance.set(station.id, quote);
    }
    return quote;
  };
  const eligible = (pallet: Pallet, product: Pallet['product']) => pallet.product === product && pallet.state === 'parked'
    && pallet.tripId < 0 && pallet.relocationId === undefined && !takenPallets.has(pallet.id) && pallet.remaining > 0;
  const quote = (pallet: Pallet, loaded: number): PalletQuote | undefined => {
    let nearest: Robot | undefined;
    let minimum = Infinity;
    for (const robot of witnessPool) {
      const distance = toPallet(robot, pallet);
      if (distance < minimum) { minimum = distance; nearest = robot; }
    }
    if (nearest) return { ...candidate(pallet, nearest, minimum, loaded), pallet, witness: nearest };
  };
  const independent = (product: Pallet['product'], need: number, station: Station) => {
    if (!witnessPool.size) return;
    let best: PalletQuote | undefined;
    let earliest = Infinity;
    for (const pallet of sim.pallets) {
      if (!eligible(pallet, product) || pallet.remaining < need) continue;
      const loaded = toStation(station)(pallet.cell);
      if (loaded < 0) continue;
      const option = quote(pallet, loaded);
      if (!option) continue;
      const arrival = pickupArrival(sim, option);
      if (arrival < earliest || (arrival === earliest && best && comparePallets(option, best) < 0)) {
        best = option;
        earliest = arrival;
      }
    }
    return best;
  };
  // With only one admission, a partial visit also blocks the next pickup.
  // Preserve the admission if a single accessible pallet can finish the line
  // when a robot becomes free. Never assume a release time for a busy robot.
  const wouldSplit = (product: Pallet['product'], need: number, station: Station) =>
    sim.config.maxTripsPerStation === 1 && sim.pallets.some(p => eligible(p, product)
      && p.remaining >= need && toStation(station)(p.cell) >= 0);
  return { idle, witnessPool, takenPallets, toPallet, toStation, eligible, quote, independent, wouldSplit };
}

/** Get a free arm started quickly. Once it has a delivery, the remaining
 * lines can travel in parallel with service. Keep the original order on ties. */
function pickupOrder(sim: Simulator, order: Order, station: Station, pool: PickupPool, available: number) {
  if ((!available && !sim.flowDispatch) || !sim.adaptiveStaging || sim.config.palletStrategy !== 'greedy' || !pool.witnessPool.size) return order.lines;
  const pending = order.lines.filter(line => line.requested > line.packed + line.reserved);
  if (pending.length < 2) return pending;
  const distance = pool.toStation(station);
  const nearest = new Map(pending.map(line => [line.product, sim.map.size + 1]));
  for (const pallet of sim.pallets) {
    const best = nearest.get(pallet.product);
    if (best === undefined || !pool.eligible(pallet, pallet.product)
      || (sim.flowDispatch && pallet.remaining < unmet(order, pallet.product))) continue;
    const d = distance(pallet.cell);
    if (d >= 0 && d < best) nearest.set(pallet.product, d);
  }
  // Longer visits leave more time for the following robot to arrive.
  const credit = sim.flowDispatch ? (available ? 1 : sim.config.setupTicks) : 0;
  const score = (line: OrderLine) => nearest.get(line.product)! - credit * unmet(order, line.product);
  return pending.sort((a, b) => score(a) - score(b));
}

/** Freeze requirements and one feasible greedy robot per row before matching.
 * These local claims never modify the simulator's live reservations. */
export function planTripBatch(sim: Simulator, pool = pickupPool(sim)) {
  const active = activeOrders(sim);
  const { idle, witnessPool, takenPallets, toPallet } = pool;
  const rows: TripRow[] = [];
  const waiting = new Map<Order, WaitReason>();

  const chain = sim.config.tripPolicy !== 'single';
  const currentCounts = new Map<number, number>();
  const extraClaims = new Map<OrderLine, number>();
  const claims: ExtraClaims = {
    count: (station) => currentCounts.get(station) ?? stationTripsInFlight(sim, station),
    need: (order, product) => {
      const line = order.lines.find(row => row.product === product);
      return line ? line.requested - line.packed - line.reserved - (extraClaims.get(line) ?? 0) : 0;
    },
    add: (order, product, station, quantity) => {
      const line = order.lines.find(row => row.product === product)!;
      extraClaims.set(line, (extraClaims.get(line) ?? 0) + quantity);
      currentCounts.set(station, claims.count(station) + 1);
    },
  };
  const buffers = new Set<number>();
  for (const { station, order } of active) {
    let available = sim.config.maxTripsPerStation - (chain ? claims.count(station.id) : stationTripsInFlight(sim, station.id));
    const staged = sim.config.stageNextPallet && sim.stagedFor(station.id);
    if (staged) available = 0;
    // Preserve a pool for newly opened boxes under high utilization.
    const second = sim.flowDispatch && station.state === 'transferring'
      && witnessPool.size > Math.ceil(sim.operations.settings.robots * .06);
    const buffer = (!staged || second) && available === 0 && witnessPool.size > 0 && sim.config.stageNextPallet && order.lines.some(line =>
      (chain ? claims.need(order, line.product) : line.requested - line.packed - line.reserved) > 0)
      ? sim.stagingBuffer(station, buffers) : undefined;
    // In adaptive staging the buffer is a fallback if the arm is still busy.
    // Rank by the delivery route because the buffer detour is optional.
    const toBuffer = buffer && !sim.adaptiveStaging ? sim.loadedDistancesFrom(buffer.cell, new Set()) : undefined;
    let reason: WaitReason | undefined;
    let toStationQuote: ((pallet: Cell) => number) | undefined;
    const lines = available || buffer ? pickupOrder(sim, order, station, pool, available) : order.lines;
    for (const line of lines) {
      let need = chain ? claims.need(order, line.product) : line.requested - line.packed - line.reserved;
      while (need > 0) {
        const staging = available <= 0 && buffer !== undefined && !buffers.has(buffer.id);
        if (available <= 0 && !staging) {
          reason ??= 'stationBusy';
          break;
        }
        let hasStock = false;
        let hasAccessibleStock = false;
        const quotes: PalletQuote[] = [];
        for (const pallet of sim.pallets) {
          if (!pool.eligible(pallet, line.product)) continue;
          hasStock = true;
          if (!witnessPool.size && !sim.config.denseStorage) break;
          const loaded = staging && toBuffer ? endpointDistance(sim, toBuffer, pallet.cell)
            : (toStationQuote ??= pool.toStation(station))(pallet.cell);
          if (loaded < 0) continue;
          hasAccessibleStock = true;
          if (!witnessPool.size) break;
          const quote = pool.quote(pallet, loaded);
          if (quote) quotes.push(quote);
        }
        if (!quotes.length) {
          if (sim.config.denseStorage && hasStock && !hasAccessibleStock) reason = 'storageBlocked';
          else if (hasStock && witnessPool.size) reason = 'invalid';
          else reason ??= hasStock ? 'noRobot' : 'noStock';
          break;
        }

        if (!staging || sim.adaptiveStaging) priceRemainder(sim, need, quotes);
        if (sim.flowDispatch && quotes.some(q => q.pallet.remaining >= need)) {
          // Penalize a second station handoff when one pallet can fill the line.
          for (const q of quotes) if (q.pallet.remaining < need) {
            q.extraTicks = (q.extraTicks ?? 0) + 20;
          }
        }
        // Pallet choices see exactly the same eligibility filter. Dispatch RNG
        // is used only by the optional uniform Random policy.
        const selected = sim.config.palletStrategy === 'random'
          ? quotes[pickInt(sim.dispatchRandom, quotes.length)] : quotes.reduce((best, row) => comparePallets(row, best) < 0 ? row : best);
        const candidates = idle.map(robot => candidate(selected.pallet, robot, toPallet(robot, selected.pallet), selected.toStation))
          .filter(row => Number.isFinite(row.toPallet)).sort(compareRobots);
        const quantity = Math.min(need, selected.pallet.remaining);
        const row: TripRow = { order, product: line.product, quantity, pallet: selected.pallet, stationId: station.id, selected,
          palletQuotes: quotes, candidates, evaluated: candidates.length, ...(staging && { bufferLocationId: buffer.id }) };
        takenPallets.add(selected.pallet.id);
        witnessPool.delete(selected.witness);
        if (staging) {
          buffers.add(buffer.id);
          rows.push(row);
        } else if (chain) {
          claims.add(order, line.product, station.id, quantity);
          const followups = plannedContinuations(sim, row, active, claims, pool);
          rows.push({ ...row, followups });
        } else {
          rows.push(row);
        }
        available--;
        need -= quantity;
      }
    }
    waiting.set(order, reason ?? (station.state === 'transferring' ? 'service' : 'movement'));
  }
  return { rows, idle, waiting, matrix: rows.map(row => idle.map(robot => toPallet(robot, row.pallet))) };
}

/** Keep the actual choice visible even if a global optimum picked outside the top five. */
function shortlist<T extends AssignmentCandidate>(quotes: readonly T[], chosen: AssignmentCandidate, compare: (a: T, b: T) => number): AssignmentCandidate[] {
  const rows: AssignmentCandidate[] = [...quotes].sort(compare).slice(0, 5);
  if (!rows.some(row => row.palletId === chosen.palletId && row.robotId === chosen.robotId)) {
    if (rows.length === 5) rows.pop();
    rows.push(chosen);
  }
  return rows.map(({ palletId, robotId, toPallet, toStation, cost, remaining, extraTicks }) =>
    ({ palletId, robotId, toPallet, toStation, cost, ...(remaining !== undefined && { remaining, extraTicks }) }));
}

function assignTrips(sim: Simulator, pool: PickupPool): void {
  const { rows, idle, waiting, matrix } = planTripBatch(sim, pool);
  if (rows.length) {
    const matcher = sim.config.dispatchStrategy;
    const matches = matcher === 'hungarian' ? hungarianMatch(matrix) : greedyMatch(matrix);
    if (matches.length !== rows.length) throw new Error('Fixed dispatch batch lost its feasible witness');
    const proposed = matches.map(({ row, column }) => ({
      order: rows[row].order, product: rows[row].product, quantity: rows[row].quantity,
      pallet: rows[row].pallet, stationId: rows[row].stationId, robot: idle[column], followups: rows[row].followups, bufferLocationId: rows[row].bufferLocationId,
    }));
    const committed = sim.createTrips(proposed);
    if (!committed) {
      // The preflight rejects the *whole* batch before any resource is changed.
      for (const row of rows) waiting.set(row.order, 'invalid');
    } else {
      for (const [i, trip] of committed.entries()) {
        const { row: index, cost: emptyDistance } = matches[i];
        const row = rows[index];
        const chosen = candidate(row.pallet, proposed[i].robot, emptyDistance, row.selected.toStation);
        const { palletId, robotId, toPallet: empty, toStation: loaded, cost } = chosen;
        const { palletId: quotePallet, robotId: quoteRobot, toPallet: quoteEmpty, toStation: quoteLoaded, cost: quoteCost } = row.selected;
        trip.assignment = {
          evaluated: row.evaluated, candidates: shortlist(row.candidates, chosen, compareRobots), selected: chosen,
          matcher, palletStrategy: sim.config.palletStrategy, batchSize: rows.length, objective: 'empty',
          ...(row.separate && { separate: row.separate }),
          palletEvaluated: row.palletQuotes.length, palletCandidates: shortlist(row.palletQuotes, row.selected, comparePallets),
          selectedPallet: { palletId: quotePallet, robotId: quoteRobot, toPallet: quoteEmpty, toStation: quoteLoaded, cost: quoteCost,
            ...(row.selected.remaining !== undefined && { remaining: row.selected.remaining, extraTicks: row.selected.extraTicks }) },
        };
        sim.journal.add(sim.tick, 'trip.created',
          `Trip ${trip.id}: robot ${robotId} → pallet ${palletId} (${sim.productCode(row.product)} × ${row.quantity}) → station ${row.stationId} for order ${row.order.id}; cost ${cost} = ${empty} + ${loaded}`,
          'info', { trip: trip.id, robot: robotId, pallet: palletId, order: row.order.id, orderId: row.order.id, station: row.stationId,
            quantity: row.quantity, matcher, palletStrategy: sim.config.palletStrategy, batchSize: rows.length, cost, toPallet: empty, toStation: loaded });
        for (const visit of trip.visits) {
          if (!visit.decision) continue;
          sim.journal.add(sim.tick, 'trip.plan',
            `Trip ${trip.id} adds station ${visit.stationId} for order ${visit.orderId} without returning its pallet`,
            'info', { ...visit.decision, trip: trip.id, robot: trip.robotId, pallet: trip.palletId, station: visit.stationId, quantity: visit.quantity });
        }
      }
    }
  }
  for (const [order, reason] of waiting) setOrderWait(sim, order, reason);
}

/** A robot waiting for a reload bay still blocks physical entry, but not K. */
export function blocksStationEntry(stage: TripStage): boolean {
  return stage === 'grab' || stage === 'toStation' || stage === 'service' || stage === 'waitingReload';
}

const ADMITTED: ReadonlySet<TripStage> = new Set(['toPallet', 'holding', 'grab', 'toStation', 'service']);

export function holdsAdmission(stage: TripStage): boolean {
  return ADMITTED.has(stage);
}

export function stationTripsInFlight(sim: Simulator, stationId: number): number {
  let count = 0;
  for (const trip of sim.trips.values()) {
    if (trip.bufferLocationId !== undefined) continue;
    for (const visit of trip.visits) {
      if (visit.stationId === stationId && visit.state !== 'done') count++;
    }
  }
  return count;
}

/**
 * A carried pallet cannot join the old waiting area under a parked pallet.
 * Prefer an empty appointment: no competing K promise, no owner of the approach
 * (including a waiting-to-reload robot outside K), nobody still on the service cell.
 */
export function canContinueAt(sim: Simulator, station: Station): boolean {
  if ((sim.config.stageNextPallet && sim.stagedFor(station.id)) || (station.state !== 'feedingBox' && station.state !== 'waitingPallet')
    || station.robotId >= 0 || stationTripsInFlight(sim, station.id) > 0) return false;
  for (const robot of sim.robots) if (robot.cell === station.cell) return false;
  for (const trip of sim.trips.values()) {
    if (trip.stationId === station.id && blocksStationEntry(trip.stage)) return false;
  }
  return true;
}

/** Relocate unassigned robots only when blocking service access. Parking an
 * empty robot beneath an existing pallet is legal. Idle goals are advisory:
 * they never reserve stock, pin a robot or override the next dispatch. */
function clearApproaches(sim: Simulator): void {
  const { map } = sim;
  const unsafe = (cell: Cell): boolean => map.isService(cell) || map.neighbors(cell).some((n) => map.isService(n));
  let taken: Set<Cell> | undefined;
  for (const robot of sim.robots) {
    if (robot.recovery || robot.tripId >= 0 || robot.palletId >= 0 || robot.relocationId !== undefined) continue;
    let goal = robot.cell;
    if (unsafe(robot.cell)) {
      if (!taken) {
        taken = new Set(sim.robots.map((r) => r.cell));
        for (const r of sim.robots) if (r.tripId >= 0) taken.add(r.goal);
        for (const location of sim.locations) if (location.reservedBy >= 0) taken.add(location.cell);
      }
      const distance = sim.emptyDistancesFrom(robot.cell);
      let best = Infinity;
      for (let cell = 0; cell < distance.length; cell++) {
        const d = distance[cell];
        if (d < 0 || d > best || taken.has(cell) || unsafe(cell)) continue;
        if (d < best || sim.parked[cell] > sim.parked[goal]) {
          goal = cell;
          best = d;
        }
      }
      taken.add(goal);
    }
    if (robot.goal !== goal) {
      robot.goal = goal;
      sim.markRobot(robot.id);
      if (goal !== robot.cell) sim.journal.add(sim.tick, 'robot.clear', `Robot ${robot.id} clears service access`,
        'info', { robot: robot.id, cell: robot.cell, goal });
    }
  }
}

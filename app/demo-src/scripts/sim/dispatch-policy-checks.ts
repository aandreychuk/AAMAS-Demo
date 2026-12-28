/** Actual production WASM PIBT with deterministic BFS scores, no model inference. */
import assert from 'node:assert/strict';
import { Simulator } from '../../src/sim/world.ts';
import { stationTripsInFlight } from '../../src/sim/dispatch.ts';
import type { SimConfig, TimedOrder, TripPolicy, TripProposal } from '../../src/sim/types.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const cells = [113, 93, 137, 225, 269, 357, 401, 489, 533, 621];
const arrival = (tick: number, quantity: number): TimedOrder =>
  ({ tick, lines: [{ code: 'A', quantity }] });
const early = [arrival(0, 2), arrival(0, 1)];
const late = [arrival(0, 2), arrival(44, 1)];

function world(inputTrace: TimedOrder[], tripPolicy: TripPolicy, options: Partial<SimConfig> = {}, stock = 12): Simulator {
  const initialPallets = cells.slice(0, 8).map((cell, product) => ({ cell, product, remaining: product === 0 ? stock : 12 }));
  return new Simulator({ ...releaseConfig(3, { seed: 1, fillRatio: 0.8, maxTripsPerStation: 1, pickTicks: 3,
    storagePolicy: 'original', initialPallets, inputTrace }), storageCells: cells, tripPolicy, ...options }, { debug: true });
}

function advance(sim: Simulator, horizon: number, mover = new ReleaseMover(), observe?: (sim: Simulator) => void): void {
  while (sim.tick < horizon) {
    sim.beforeMovement();
    observe?.(sim);
    sim.afterMovement(mover.step(sim));
    assert.equal(sim.journal.firstError, null, JSON.stringify(sim.journal.firstError));
  }
}

function evidence(sim: Simulator) {
  const events = sim.journal.ordered();
  const of = (kind: string) => events.filter(event => event.kind === kind);
  return {
    lifts: of('trip.grabbed').length,
    parking: of('trip.done').length,
    retargets: of('trip.retarget'),
    rejected: of('trip.retarget-rejected'),
    arrivals: of('station.visit').map(event => [event.data?.station, event.data?.trip]),
    exits: of('box.shipped').map(event => event.tick),
  };
}

for (const policy of ['single', 'planned', 'adaptive'] as const) {
  const a = world(early, policy);
  advance(a, 180);
  const x = evidence(a);
  assert.deepEqual(x.exits, policy === 'single' ? [60, 102] : [60, 68]);
  assert.equal(x.parking, policy === 'single' ? 2 : 1);
  assert.equal(x.lifts, x.parking);
  assert.equal(x.retargets.length, 0);
  assert.deepEqual(a.exportInputTrace().map(({ tick, lines }) => ({ tick, lines })), early);
  const b = world(late, policy);
  advance(b, 180);
  const y = evidence(b);
  assert.deepEqual(y.exits, policy === 'adaptive' ? [60, 73] : [60, 102]);
  assert.equal(y.lifts, policy === 'adaptive' ? 1 : 2);
  assert.equal(y.retargets.length, policy === 'adaptive' ? 1 : 0);
  if (policy === 'adaptive') {
    const event = y.retargets[0];
    assert.deepEqual([event.tick, event.data?.fromCell, event.data?.fromGoal, event.data?.toGoal, event.data?.triggerOrderId],
      [44, 126, 113, 129, 1]);
    assert.deepEqual(b.trips.get(0)?.visits.map(v => [v.orderId, v.stationId, v.quantity, v.state, v.remaining]),
      [[0, 0, 2, 'done', 0], [1, 1, 1, 'done', 0]]);
  }
  console.log(policy, 'early/later box exit ticks:', x.exits, y.exits);
}

// Two A pallets, initially one robot under each. The remaining seven
// pallets provide the other product types required by the real warehouse.
function alternatives(tripPolicy: TripPolicy, settings: {
  first?: number; second?: number; firstStock?: number; secondStock?: number;
  robots?: number; orders?: TimedOrder[]; matcher?: SimConfig['dispatchStrategy']; boxFeedTicks?: number;
} = {}) {
  const { first = 38, second = 126, firstStock = 12, secondStock = 12, robots = 2,
    orders = [arrival(0, 4), arrival(0, 4)], matcher = 'greedy', boxFeedTicks = 3 } = settings;
  const initialPallets = [first, second, 93, 137, 225, 269, 357, 401, 489].map((cell, i) => ({
    cell, product: Math.max(0, i - 1), remaining: i === 0 ? firstStock : i === 1 ? secondStock : 12,
  }));
  const sim = new Simulator({ ...releaseConfig(robots, { seed: 7, tripPolicy, initialPallets, boxFeedTicks,
    inputTrace: orders, dispatchStrategy: matcher }), robotStarts: [first, second].slice(0, robots) }, { debug: true });
  advance(sim, 150);
  return sim;
}

for (const policy of ['planned', 'adaptive'] as const) {
  for (const matcher of ['greedy', 'hungarian'] as const) {
    const sim = alternatives(policy, { matcher });
    assert.deepEqual(evidence(sim).exits, [48, 50]); // previously 50 and 75
    assert.equal(evidence(sim).lifts, 2);
    const separate = sim.trips.get(0)!.assignment!.separate!;
    assert.deepEqual([separate.finishTicks, separate.parallelFinishTicks, separate.score], [54, 27, -27]);
    assert.deepEqual([separate.parallelRobotId, separate.parallelPalletId], [1, 1]);
    assert.equal(sim.orders.get(1)!.assembledAt, separate.parallelFinishTicks);
  }
  const alone = alternatives(policy, { robots: 1 });
  assert.equal(evidence(alone).lifts, 1, 'a busy robot cannot be the second driver');
  assert.equal(alone.trips.get(0)!.planDecision!.parallelRobotId, undefined);
  assert.deepEqual(evidence(alone).exits, [50, 75]);
  const distant = alternatives(policy, { second: 621 });
  const decision = distant.trips.get(0)!.planDecision!;
  assert.equal(decision.finishTicks, distant.orders.get(1)!.assembledAt);
  assert.equal(decision.score, Math.min(decision.parallelFinishTicks!, decision.parkingFinishTicks) - decision.finishTicks);
  assert.equal(evidence(distant).lifts, 1, 'a slow alternative should not block a useful chain');
  assert.equal(evidence(alternatives(policy, { second: 621, firstStock: 5 })).lifts, 2, 'one remaining unit cannot cover four');
  assert.equal(evidence(alternatives(policy, { secondStock: 1 })).lifts, 1, 'a partial pallet is not a full alternative');
  const singleSlot = alternatives(policy, { robots: 1, firstStock: 5 });
  assert.deepEqual(evidence(singleSlot).arrivals, [[0, 0], [1, 1]], 'keep the only admission for a complete visit');
  assert.equal(singleSlot.trips.get(1)!.quantity, 4);
  const fragmented = alternatives(policy, { robots: 1, firstStock: 5, secondStock: 3 });
  assert.equal(fragmented.trips.get(0)!.visits[1].quantity, 1, 'allow partial service when no single pallet suffices');
  advance(fragmented, 300); // the only robot must replenish and park before the second pickup
  assert.equal(evidence(fragmented).exits.length, 2);
  assert.equal(evidence(alternatives(policy, { second: 621, boxFeedTicks: 60 })).lifts, 2, 'first box readiness delays later stops');
  const third = alternatives(policy, { orders: [arrival(0, 4), arrival(0, 4), arrival(0, 4)] });
  assert.deepEqual(third.trips.get(1)!.visits.map(v => v.orderId), [1, 2]);
  assert.equal(third.trips.get(1)!.planDecision!.parallelPalletId, undefined, 'exclude prior batch claims');
}
for (const tick of [38, 39, 40]) {
  const sim = alternatives('adaptive', { first: 34, secondStock: 3, orders: [arrival(0, 4), arrival(tick, 3)] });
  const result = evidence(sim);
  if (tick === 38) {
    assert.equal(result.retargets[0].data?.score, 1);
    assert.equal(result.lifts, 1);
  } else {
    assert.equal(result.rejected[0].data?.reason, 'parallel');
    assert.equal(result.rejected[0].data?.score, 39 - tick);
    assert.equal(result.lifts, 2);
  }
}
const split = alternatives('adaptive', { robots: 1, firstStock: 5, first: 34, orders: [arrival(0, 4), arrival(38, 3)] });
assert.equal(evidence(split).rejected[0].data?.reason, 'split');
assert.equal(split.trips.get(1)!.quantity, 3);
const full = alternatives('single', { firstStock: 1, second: 125, orders: [arrival(0, 4)] });
assert.deepEqual(evidence(full).exits, [51]);
assert.equal(evidence(full).lifts, 1);
assert.equal(full.trips.get(0)!.palletId, 1);
assert.ok(full.trips.get(0)!.assignment!.palletCandidates![1].extraTicks! > 0);

// Compare identical prefixes even when the future live behind the replay differs.
const only = world([late[0]], 'adaptive');
const more = world(late, 'adaptive');
advance(only, 44);
advance(more, 44);
assert.deepEqual(only.snapshot(), more.snapshot());
assert.deepEqual(only.journal.ordered(), more.journal.ordered());

// Four preplanned stops fit one pallet. A newly issued request at already-full
// K must not appear under the pallet; this also checks K>1 alongside the exclusive approach.
for (const policy of ['planned', 'adaptive'] as const) {
  const four = world([arrival(0, 2), arrival(0, 1), arrival(0, 2), arrival(0, 1)], policy);
  advance(four, 180, new ReleaseMover(), sim => {
    if (sim.tick === 0) {
      assert.equal(sim.trips.get(0)?.visits.length, 4);
      assert.deepEqual([0, 1, 2, 3].map(station => stationTripsInFlight(sim, station)), [1, 1, 1, 1]);
    }
  });
  assert.deepEqual(evidence(four).arrivals, [[0, 0], [1, 0], [2, 0], [3, 0]]);
  assert.equal(evidence(four).exits.length, 4);
  assert.equal(evidence(four).lifts, 1);
  assert.equal(evidence(four).parking, 1);
  assert.equal(four.pallets[0].remaining, 6);
}
const twoK = world([arrival(0, 2), { tick: 0, lines: [{ code: 'A', quantity: 1 }, { code: 'B', quantity: 1 }] }],
  'planned', { maxTripsPerStation: 2 });
advance(twoK, 180, new ReleaseMover(), sim => {
  if (sim.tick === 0) assert.equal(stationTripsInFlight(sim, 1), 2);
});
assert.deepEqual(evidence(twoK).arrivals, [[0, 0], [1, 0], [1, 1]]);
assert.equal(evidence(twoK).exits.length, 2);

for (const storagePolicy of ['original', 'nearest', 'popularity'] as const) {
  const sim = world([...late, arrival(58, 1)], 'adaptive', { storagePolicy });
  const first = sim.snapshot(); // copied visits must not reflect future in-place state changes
  let beforeRevision: ReturnType<Simulator['snapshot']>['trips'][number] | undefined;
  const redirect = sim.redirectReturningTrip.bind(sim);
  sim.redirectReturningTrip = (trip, visit) => {
    const before = sim.snapshot();
    assert.equal(redirect(trip, { ...visit, quantity: visit.quantity + 100 }), false);
    assert.deepEqual(sim.snapshot(), before, 'failed redirect changed a resource');
    return redirect(trip, visit);
  };
  advance(sim, 200, new ReleaseMover(), state => {
    if (state.tick === 43) beforeRevision = state.snapshot().trips[0];
    if (state.tick === 44) {
      const current = state.trips.get(0)!;
      const home = state.locations[state.pallets[0].homeLocationId];
      assert.equal(state.movementRequest().goals[current.robotId], 129);
      assert.equal(current.returnLocationId, storagePolicy === 'original' ? home.id : -1);
      assert.equal(home.reservedBy, storagePolicy === 'original' ? current.id : -1);
      assert.equal(state.orders.get(1)?.lines[0].reserved, 1);
      assert.equal(stationTripsInFlight(state, 1), 1);
      assert.equal(beforeRevision?.visits.length, 1);
    }
  });
  const result = evidence(sim);
  assert.deepEqual(result.retargets.map(record => record.tick), [44, 58]);
  assert.deepEqual(result.exits, [60, 73, 88]);
  assert.deepEqual(sim.trips.get(0)?.visits.map(v => v.stationId), [0, 1, 2]);
  assert.equal(result.lifts, 1);
  assert.equal(result.parking, 1);
  assert.ok(sim.locations.every(loc => loc.reservedBy === -1));
  assert.equal(first.trips.length, 0);
  sim.reset();
  assert.equal(sim.snapshot().trips.length, 0);
  assert.ok(sim.locations.every(loc => loc.reservedBy === -1));
  advance(sim, 200);
  assert.deepEqual(evidence(sim).exits, result.exits);
}

// A blocked or unattractive route is a valid outcome, not a simulator failure.
const controls = [
  { second: 57, stock: 12, options: {}, exit: 102, reason: 'protected-operation' },
  { second: 44, stock: 2, options: {}, exit: 152, reason: 'protected-operation' },
  { second: 88, stock: 2, options: {}, exit: 152, reason: 'protected-operation' },
  { second: 55, stock: 12, options: { boxFeedTicks: 40 }, exit: 121, reason: 'no-benefit' },
] as const;
for (const { second, stock, options, exit, reason } of controls) {
  const sim = world([late[0], arrival(second, 1)], 'adaptive', options, stock);
  advance(sim, 180);
  const results = evidence(sim);
  assert.equal(results.retargets.length, 0);
  assert.equal(results.rejected[0].data?.reason, reason);
  assert.equal(results.exits[1], exit);
  assert.equal(results.lifts, 2);
}

// The complete proposal has to fail before any state is committed, even if a
// bad station/quantity is deep in its suffix.
const probe = world(early, 'planned');
let observed: readonly TripProposal[] = [];
const commit = probe.createTrips.bind(probe);
probe.createTrips = proposals => { observed = proposals; return null; };
probe.beforeMovement();
assert.equal(observed[0].followups?.length, 1);
const [row] = observed;
const [followup] = row.followups!;
const before = probe.snapshot();
assert.equal(commit([{ ...row, followups: [{ ...followup, quantity: 100 }] }]), null);
assert.deepEqual(probe.snapshot(), before);
assert.equal(commit(observed)?.[0].id, 0);
console.log('PASS dispatch policies: parallel pickups, split lines, 4-stop plans, revisions, atomic K/stock, restart & prefix isolation');

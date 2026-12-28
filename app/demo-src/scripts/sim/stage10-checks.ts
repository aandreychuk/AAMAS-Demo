import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { estimateCoverage, greedyMatch, hungarianMatch, type CostMatrix, type Match } from '../../src/sim/matching.ts';
import { mulberry32, pickInt } from '../../src/sim/rng.ts';
import { planTripBatch } from '../../src/sim/dispatch.ts';
import { Simulator } from '../../src/sim/world.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { SimConfig, SimCommand, TimedOrder, TripProposal } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

type Harness = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  bigConfig: (robots: number, settings?: SimSettings) => SimConfig;
  small: (options?: { stations?: number; k?: number; unitsA?: number; policy?: 'original' | 'nearest' }) => SimConfig;
  order: (spec: string) => SimCommand;
};

const sum = (matches: readonly Match[]) => matches.reduce((result, m) => result + m.cost, 0);
function exhaustive(costs: CostMatrix, row = 0, used = 0): { count: number; cost: number } {
  if (row === costs.length) return { count: 0, cost: 0 };
  let best = exhaustive(costs, row + 1, used);
  for (const [j, cost] of costs[row].entries()) {
    if (!Number.isFinite(cost) || (used & (1 << j))) continue;
    const tail = exhaustive(costs, row + 1, used | (1 << j));
    const option = { count: 1 + tail.count, cost: cost + tail.cost };
    if (option.count > best.count || (option.count === best.count && option.cost < best.cost)) best = option;
  }
  return best;
}

function matrix(): void {
  const example = [[1, 3], [2, 6]];
  assert.equal(sum(greedyMatch(example)), 7);
  assert.equal(sum(hungarianMatch(example)), 5);
  assert.deepEqual(hungarianMatch([[Infinity, 4], [Infinity, Infinity], [1, Infinity]]),
    [{ row: 0, column: 1, cost: 4 }, { row: 2, column: 0, cost: 1 }]);
  assert.deepEqual(hungarianMatch([[0], [8], [Infinity]]), [{ row: 0, column: 0, cost: 0 }]);
  assert.deepEqual(hungarianMatch([[Infinity, Infinity], [Infinity, Infinity]]), []);
  assert.deepEqual(hungarianMatch([[], []]), []);
  assert.throws(() => hungarianMatch([[0], [0, 1]]), /rectangular/);
  assert.throws(() => hungarianMatch([[NaN]]), /non-negative/);

  const random = mulberry32(751);
  let checked = 0;
  for (let rows = 1; rows <= 5; rows++) for (let columns = 1; columns <= 5; columns++) {
    for (let attempt = 0; attempt < 36; attempt++) {
      const fixture = Array.from({ length: rows }, () =>
        Array.from({ length: columns }, () => random() < 0.32 ? Infinity : pickInt(random, 12)));
      const actual = hungarianMatch(fixture);
      assert.equal(new Set(actual.map(m => m.row)).size, actual.length);
      assert.equal(new Set(actual.map(m => m.column)).size, actual.length);
      assert.ok(actual.every(m => Number.isFinite(m.cost) && fixture[m.row][m.column] === m.cost));
      assert.deepEqual({ count: actual.length, cost: sum(actual) }, exhaustive(fixture), JSON.stringify(fixture));
      assert.deepEqual(hungarianMatch(fixture), actual, 'unstable tie');
      checked++;
    }
  }
  assert.deepEqual(estimateCoverage(4, [{ units: 2, cost: 1 }, { units: 2, cost: 1 }, { units: 4, cost: 9 }]),
    { missingUnits: 0, cost: 2, trips: 2 });
  assert.deepEqual(estimateCoverage(4, [{ units: 2, cost: 1 }, { units: 1, cost: 1 }]),
    { missingUnits: 1, cost: 2, trips: 2 }, 'a pallet must not be used twice');
  assert.deepEqual(estimateCoverage(4, [{ units: 1, cost: 3 }, { units: 4, cost: 4 }]),
    { missingUnits: 0, cost: 4, trips: 1 });
  console.log('  matching exhaustive ' + checked + ' matrices; example greedy=7, Hungarian=5');
}

function orderAndPallet({ ScriptedWarehouse: Warehouse, small, order }: Harness): void {
  const config = small({ unitsA: 1 });
  const aFirst = [order('B1'), order('H1')];
  for (const strategy of ['fifo', 'distance'] as const) {
    const wh = new Warehouse({ ...config, orderStrategy: strategy });
    wh.step(aFirst);
    const picked = wh.sim.orders.get(wh.sim.stations[0].orderId)!;
    assert.equal(picked.id, strategy === 'fifo' ? 0 : 1);
    assert.equal(picked.selection?.evaluated, 2);
    assert.equal(picked.selection?.strategy, strategy);
    assert.deepEqual(picked.selection?.candidates[0], picked.selection?.selected);
    if (strategy === 'fifo') assert.equal(picked.selection?.selected.cost, null);
    else assert.ok(picked.selection!.candidates[0].cost! < picked.selection!.candidates[1].cost!);
  }
  for (const strategy of ['fifo', 'distance'] as const) {
    const wh = new Warehouse({ ...config, orderStrategy: strategy });
    wh.step([order('C1')]); // Occupy the station before the two competing orders arrive.
    wh.step(aFirst);
    assert.deepEqual([wh.sim.orders.get(1)?.stationId, wh.sim.orders.get(2)?.stationId], [-1, -1]);
    wh.run(sim => sim.stats.ordersAssigned === 2, 200);
    assert.equal(wh.sim.stats.ordersAssigned, 2);
    assert.equal(wh.sim.stations[0].orderId, strategy === 'fifo' ? 1 : 2);
    wh.run(sim => sim.stats.ordersShipped === 3, 250);
    assert.equal(wh.sim.stats.ordersShipped, 3);
  }
  const short = new Warehouse({ ...config, orderStrategy: 'distance' });
  short.step([order('A4'), order('H1'), order('H1')]);
  const chosen = short.sim.orders.get(1)!.selection;
  assert.equal(short.sim.stations[0].orderId, 1, 'coverage before cost, FIFO on ties');
  assert.deepEqual(chosen?.candidates.map(row => [row.orderId, row.missingUnits]), [[1, 0], [2, 0], [0, 3]]);

  const pick = (palletStrategy: SimConfig['palletStrategy'], seed: number) => {
    const sim = new Simulator({ ...config, palletStrategy, seed });
    sim.beforeMovement([order('H1')]);
    return [...sim.trips.values()][0].assignment!;
  };
  const expected = pick('greedy', 7);
  assert.equal(expected.palletEvaluated, 2);
  assert.deepEqual(expected.selectedPallet, expected.palletCandidates![0]);
  const chosenPallets = new Set<number>();
  for (let seed = 0; seed < 24; seed++) {
    const actual = pick('random', seed);
    assert.deepEqual(actual.palletCandidates, expected.palletCandidates);
    assert.deepEqual(actual, pick('random', seed), 'Random is not seeded reproducibly');
    chosenPallets.add(actual.selectedPallet!.palletId);
  }
  assert.equal(chosenPallets.size, 2, 'Random did not sample both eligible pallets');
}

function atomic({ ScriptedWarehouse: Warehouse, small, order }: Harness): void {
  const scarce = new Warehouse({ ...small({ stations: 2 }), robotStarts: small().robotStarts.slice(0, 1), dispatchStrategy: 'hungarian' });
  scarce.step([order('A1 B1'), order('C1')]);
  assert.equal(scarce.sim.trips.size, 1);
  assert.equal(scarce.sim.orders.get(1)?.lines[0].reserved, 0);
  assert.equal(scarce.sim.orders.get(1)?.waitReason, 'noRobot');
  assert.equal(scarce.sim.pallets.filter(pallet => pallet.tripId >= 0).length, 1);
  assert.throws(() => new Simulator({ ...small(), dispatchStrategy: 'unknown' as SimConfig['dispatchStrategy'] }), /strategy/);

  const sim = new Simulator(small({ k: 2 }));
  for (const robot of sim.robots) { robot.state = 'dwell'; robot.pinned = true; }
  sim.beforeMovement([order('A1 B1 C1')]); // Assign the order, with no possible trip in this tick.
  sim.afterMovement(null); // The unassigned idle robots are now ready for the preflight test.
  const subject = sim.orders.get(0)!;
  const plans: TripProposal[] = [0, 1, 2].map((product, index) => ({
    order: subject, product, quantity: 1, pallet: sim.pallets.find(row => row.product === product)!,
    robot: sim.robots[index], stationId: subject.stationId,
  }));
  const before = sim.snapshot();
  assert.equal(sim.createTrips([{ ...plans[0] }, { ...plans[1], robot: plans[0].robot }]), null, 'one robot assigned twice');
  assert.equal(sim.createTrips([{ ...plans[0] }, { ...plans[0], robot: plans[1].robot }]), null, 'one pallet assigned twice');
  assert.equal(sim.createTrips(plans), null, 'a whole batch exceeding K must be rejected');
  assert.equal(sim.createTrips([plans[0], { ...plans[1], pallet: { ...plans[1].pallet } }]), null, 'detached pallet');
  assert.deepEqual(sim.snapshot(), before, 'failed preflight partially committed');
  assert.deepEqual(sim.createTrips(plans.slice(0, 2))?.map(trip => trip.id), [0, 1], 'failed batch consumed IDs');
  const base = small({ k: 2 });
  const split = new Warehouse({ ...base, dispatchStrategy: 'hungarian',
    initialPallets: base.initialPallets!.map(pallet => ({ ...pallet, remaining: pallet.product === 7 ? 2 : pallet.remaining })) });
  split.step([order('H4')]);
  const visits = [...split.sim.trips.values()];
  assert.deepEqual(visits.map(trip => trip.quantity), [2, 2]);
  assert.equal(new Set(visits.map(trip => trip.palletId)).size, 2);
  assert.equal(split.sim.orders.get(0)?.lines[0].reserved, 4);
}

function fixedMotion({ ScriptedWarehouse: Warehouse, small, order }: Harness) {
  const outcomes = [];
  const config = { ...small({ stations: 2 }), robotStarts: [6 * 12 + 7, 7 * 12 + 9] };
  const shared = (dispatchStrategy: SimConfig['dispatchStrategy']) => {
    const sim = new Simulator({ ...config, dispatchStrategy });
    for (const robot of sim.robots) { robot.state = 'dwell'; robot.pinned = true; }
    sim.beforeMovement([order('A1'), order('B1')]); // Establish the two station/order pairs only.
    sim.afterMovement(null);
    const plan = planTripBatch(sim);
    return { matrix: plan.matrix, rows: plan.rows.map(row => ({ order: row.order.id, station: row.stationId,
      pallet: row.pallet.id, quantity: row.quantity, candidates: row.candidates })) };
  };
  const batch = shared('greedy');
  assert.deepEqual(shared('hungarian'), batch, 'the matcher changed a fixed row or its pair costs');
  assert.equal(batch.rows.length, 2);
  for (const dispatchStrategy of ['greedy', 'hungarian'] as const) {
    const wh = new Warehouse({ ...config, dispatchStrategy });
    const { sim } = wh;
    let observedEmptyToPallet = 0;
    let observedLoadedToStation = 0;
    const move = (commands: SimCommand[] = []) => {
      const cells = sim.robots.map(robot => robot.cell);
      wh.step(commands);
      for (const robot of sim.robots) {
        if (robot.cell === cells[robot.id]) continue;
        const stage = sim.trips.get(robot.tripId)?.stage;
        if (stage === 'toPallet' || stage === 'holding') observedEmptyToPallet++;
        if (stage === 'toStation' || stage === 'service') observedLoadedToStation++;
      }
    };
    move([order('A1'), order('B1')]);
    const pairs = [...sim.trips.values()].map(trip => ({ order: trip.orderId, station: trip.stationId, pallet: trip.palletId,
      robot: trip.robotId, empty: trip.assignment!.selected!.toPallet, loaded: trip.assignment!.selected!.toStation }));
    assert.equal(pairs.length, 2);
    assert.ok([...sim.trips.values()].every(trip => trip.assignment?.batchSize === 2 && trip.assignment.matcher === dispatchStrategy));
    for (const trip of sim.trips.values()) {
      assert.ok(trip.assignment!.candidates.some(row => row.robotId === trip.robotId && row.palletId === trip.palletId));
    }
    for (let i = 0; i < 250 && sim.stats.ordersShipped < 2; i++) move();
    assert.equal(sim.stats.ordersShipped, 2);
    outcomes.push({ dispatchStrategy, pairs, empty: pairs.reduce((s, p) => s + p.empty, 0), loaded: pairs.reduce((s, p) => s + p.loaded, 0),
      observedEmptyToPallet, observedLoadedToStation, ticks: sim.tick });
  }
  const [greedy, matched] = outcomes;
  assert.deepEqual(greedy.pairs.map(({ order, station, pallet }) => [order, station, pallet]),
    matched.pairs.map(({ order, station, pallet }) => [order, station, pallet]), 'matching changed fixed rows');
  assert.notDeepEqual(greedy.pairs.map(p => p.robot), matched.pairs.map(p => p.robot));
  assert.ok(matched.empty < greedy.empty, 'fixture should improve planned empty cost');
  assert.equal(greedy.loaded, matched.loaded, 'robot matching must not change fixed loaded paths');
  assert.ok(greedy.observedEmptyToPallet >= greedy.empty && matched.observedEmptyToPallet >= matched.empty);
  assert.ok(greedy.observedLoadedToStation >= greedy.loaded && matched.observedLoadedToStation >= matched.loaded);
  console.log('  fixed-wasm ' + JSON.stringify({ ...batch, outcomes }));
  return { ...batch, outcomes };
}

function sameInput({ ScriptedWarehouse: Warehouse, bigConfig }: Harness) {
  const horizon = 360;
  const tail = 300;
  let trace: TimedOrder[] | undefined;
  const outcomes = [];
  const variants = [{}, { orderStrategy: 'distance' }, { palletStrategy: 'random' }, { dispatchStrategy: 'hungarian' }] as const;
  const run = (variant: SimSettings, inputTrace?: readonly TimedOrder[]) => {
    const wh = new Warehouse(bigConfig(24, { orderRate: 120, maxTripsPerStation: 2, ...variant, inputTrace }));
    const { sim } = wh;
    wh.run(() => false, horizon);
    const arrivals = sim.exportInputTrace();
    const atHorizon = { assembled: sim.stats.ordersAssembled, shipped: sim.stats.ordersShipped };
    if (inputTrace === undefined) sim.setDemand({ ...sim.demandState(), orderRate: 0 });
    wh.run(() => false, tail);
    const stats = sim.measurements.report().total;
    const tailCounts = { assembled: stats.assembled, shipped: stats.shipped, unassembled: sim.stats.ordersCreated - stats.assembled,
      trips: sim.stats.tripsCreated, completeTrips: sim.stats.tripsDone, emptyCells: stats.emptyCells, actualLoadedCells: stats.cells - stats.emptyCells };
    assert.deepEqual(sim.exportInputTrace(), arrivals);
    assert.equal(sim.journal.errorCount, 0);
    assert.ok(stats.shipped > 0);
    return { trace: arrivals, counts: { atHorizon, afterTail: tailCounts, movementDelays: sim.progress.current(sim).movementDelays } };
  };
  for (const variant of variants) {
    const first = run(variant, trace);
    if (trace) assert.deepEqual(first.trace, trace);
    else trace = first.trace;
    // Show deterministic real execution as well as deterministic matrix choices.
    assert.deepEqual(run(variant, trace), first);
    outcomes.push({ ...variant, ...first.counts });
  }
  const inputHash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
  console.log('  strategy-wasm ' + JSON.stringify({ horizon, tail, seed: 7, orders: trace!.length, inputHash, variants: outcomes }));
  return { horizon, tail, seed: 7, inputHash, trace, variants: outcomes };
}

export function stage10Checks(harness: Harness): void {
  matrix();
  orderAndPallet(harness);
  atomic(harness);
  const fixed = fixedMotion(harness);
  const run = sameInput(harness);
  const path = process.env.DEMO_STAGE10_REPORT;
  if (path) writeFileSync(path, JSON.stringify({ fixed, run }, null, 2) + '\n');
}

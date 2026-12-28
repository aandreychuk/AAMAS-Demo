/** S13: compare a fixed 8×8 batch on the real warehouse with exact enumeration. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { PRODUCTS } from '../../src/sim/catalog.ts';
import { planTripBatch } from '../../src/sim/dispatch.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import type { TimedOrder } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

function exact(matrix: readonly (readonly number[])[]): { cost: number; checked: number } {
  let cost = Infinity, checked = 0;
  const visit = (row: number, used: number, sum: number): void => {
    if (row === matrix.length) { checked++; cost = Math.min(sum, cost); return; }
    for (let col = 0; col < matrix[row].length; col++) {
      if (!(used & 1 << col) && Number.isFinite(matrix[row][col])) visit(row + 1, used | 1 << col, sum + matrix[row][col]);
    }
  };
  visit(0, 0, 0);
  return { cost, checked };
}

const robots = 8, horizon = 600, seed = 7;
const trace: TimedOrder[] = PRODUCTS.map(({ code }) => ({ tick: 0, source: 'scheduled', lines: [{ code, quantity: 1 }] }));
const base = releaseConfig(robots, { seed, maxTripsPerStation: 1, inputTrace: trace });
type Selected = { order: number; station: number; pallet: number; robot: number; empty: number; loaded: number };
const cases: { dispatchStrategy: string; selected: Selected[]; ticks: number; plannedEmpty: number; plannedLoaded: number;
  emptyToPallet: number; loadedToStation: number; shipped: number; assignmentErrors: number }[] = [];
let fixed: { matrix: number[][]; rows: [number, number, number][] } | undefined;
let optimum: ReturnType<typeof exact> | undefined;
for (const dispatchStrategy of ['greedy', 'hungarian'] as const) {
  const config = { ...base, dispatchStrategy };
  const draft = new Simulator(config, { debug: true });
  for (const robot of draft.robots) { robot.state = 'dwell'; robot.pinned = true; }
  draft.beforeMovement(); // Establish station/order pairs while no executor is available.
  draft.afterMovement(null);
  const batch = planTripBatch(draft);
  assert.equal(batch.matrix.length, robots);
  assert.ok(batch.matrix.every((row) => row.length === robots));
  const matrix = batch.matrix.map((row) => [...row]);
  const rows = batch.rows.map((row): [number, number, number] => [row.order.id, row.stationId, row.pallet.id]);
  if (fixed) assert.deepEqual({ matrix, rows }, fixed, 'assignment changed fixed task set or costs');
  else { fixed = { matrix, rows }; optimum = exact(matrix); }
  assert.equal(optimum!.checked, 40320);

  const sim = new Simulator(config, { debug: true });
  const wasm = new ReleaseMover();
  let selected: Selected[] = [];
  let emptyToPallet = 0, loadedToStation = 0;
  for (let tick = 0; tick < horizon; tick++) {
    sim.beforeMovement();
    if (tick === 0) {
      selected = [...sim.trips.values()].map((trip) => ({
        order: trip.orderId, station: trip.stationId, pallet: trip.palletId, robot: trip.robotId,
        empty: trip.assignment!.selected!.toPallet, loaded: trip.assignment!.selected!.toStation,
      }));
      assert.deepEqual(selected.map((row) => [row.order, row.station, row.pallet]), fixed.rows);
      assert.equal(new Set(selected.map((row) => row.robot)).size, robots);
    }
    const cells = sim.robots.map((robot) => robot.cell);
    const segments = sim.robots.map((robot) => sim.trips.get(robot.tripId)?.stage);
    sim.afterMovement(wasm.step(sim));
    for (const robot of sim.robots) if (robot.cell !== cells[robot.id]) {
      if (segments[robot.id] === 'toPallet') emptyToPallet++;
      if (segments[robot.id] === 'toStation') loadedToStation++;
    }
    assert.equal(sim.journal.firstError, null);
    if (sim.stats.ordersShipped === robots && sim.stats.tripsDone === robots) break;
  }
  assert.deepEqual(checkInvariants(sim), []);
  const plannedEmpty = selected.reduce((sum, p) => sum + p.empty, 0);
  const plannedLoaded = selected.reduce((sum, p) => sum + p.loaded, 0);
  if (dispatchStrategy === 'hungarian') assert.equal(plannedEmpty, optimum!.cost, 'Hungarian is not the fixed-batch optimum');
  assert.ok(plannedEmpty >= optimum!.cost);
  assert.equal(sim.stats.ordersShipped, robots, 'S13 incomplete shipment, not treated as an optimal execution');
  assert.ok(emptyToPallet >= plannedEmpty && loadedToStation >= plannedLoaded);
  cases.push({ dispatchStrategy, selected, ticks: sim.tick, plannedEmpty, plannedLoaded, emptyToPallet, loadedToStation,
    shipped: sim.stats.ordersShipped, assignmentErrors: sim.progress.current(sim).assignmentErrors });
}
assert.equal(cases[0].plannedLoaded, cases[1].plannedLoaded);
const data = { test: 'S13 8×8', seed, robots, horizon, trace, optimum, fixed, cases };
console.log(JSON.stringify(data));
console.log('PASS S13');
if (process.env.DEMO_MATCHING_JSON) writeFileSync(process.env.DEMO_MATCHING_JSON, JSON.stringify(data, null, 2) + '\n');

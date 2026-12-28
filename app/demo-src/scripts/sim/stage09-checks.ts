import assert from 'node:assert/strict';
import { DEFAULT_PICK_TICKS, MAX_PICK_TICKS, MIN_PICK_TICKS } from '../../src/sim/scenario.ts';
import { decodePreset, presetSettings, seededStock } from '../../src/sim/presets.ts';
import { RunMeasurements, REPORT_WINDOW, TickTimings } from '../../src/sim/statistics.ts';
import type { SimConfig, SimStats } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

function checkMeasurements(): void {
  const meter = new RunMeasurements();
  const perf = new TickTimings();
  const stats = { ordersAssembled: 0, ordersShipped: 0, robotMoveTicks: 0, robotLoadedMoveTicks: 0 } as SimStats;
  assert.equal(meter.report().total.meanAssemblyTicks, null);
  assert.equal(meter.report().pending.oldest, null);
  for (let tick = 1; tick <= 150; tick++) {
    meter.assembly(tick);
    meter.visit(3);
    stats.ordersAssembled++;
    stats.ordersShipped += Number(tick % 5 === 0);
    stats.robotMoveTicks += 2;
    stats.robotLoadedMoveTicks++;
    meter.endTick(stats, 1, 2, { count: 2, sum: 20, oldest: 14 });
    perf.add(tick, 2 * tick, 3 * tick);
  }
  const { total, window, pending } = meter.report();
  assert.equal(window.ticks, REPORT_WINDOW);
  assert.equal(window.assembled, 100);
  assert.equal(window.shipped, 20);
  assert.equal(window.emptyCells, 100);
  assert.equal(window.cells, 200);
  assert.equal(window.visitUnits, 300);
  assert.equal(window.armTicks / window.possibleArmTicks, 0.5);
  assert.equal(window.meanAssemblyTicks, 100.5);
  assert.equal(window.p95AssemblyTicks, 145);
  assert.equal(total.assembled, 150);
  assert.equal(total.shipped, 30);
  assert.equal(total.meanAssemblyTicks, 75.5);
  assert.equal(total.p95AssemblyTicks, 143);
  assert.deepEqual(pending, { count: 2, meanAge: 10, oldest: 14 });
  assert.equal(perf.report().window.dispatch, 100.5);
  assert.equal(perf.report().total.tick, 226.5);
  meter.reset(); perf.clear();
  assert.equal(meter.report().total.ticks, 0);
  assert.equal(meter.report().window.p95AssemblyTicks, null);
  assert.equal(perf.report().total.samples, 0);
}

function checkPresets(): void {
  const storage = Array.from({ length: 10 }, (_, i) => 101 + i);
  const preset = decodePreset({
    schema: 'demo-aamas/preset-v1', width: 44, height: 33, agents: 100,
    storage, stock: seededStock(storage, 19, 0.85),
    run: { seed: 19, storagePolicy: 'nearest', maxTripsPerStation: 3, fillRatio: 0.85 },
    demand: { demandPreset: 'weighted', orderRate: 60, demandWeights: [2, 1, 1, 1, 1, 1, 1, 1], demandSwitchTick: 500 },
  });
  assert.deepEqual(decodePreset(JSON.parse(JSON.stringify(preset))), preset);
  assert.deepEqual(presetSettings(preset).initialPallets, preset.stock);
  assert.equal(presetSettings({ ...preset, stock: null }).initialPallets, undefined);
  assert.equal(presetSettings(preset).inputTrace, undefined);
  assert.equal(preset.run.pickTicks, DEFAULT_PICK_TICKS);
  for (const pickTicks of [MIN_PICK_TICKS, MAX_PICK_TICKS]) {
    const custom = decodePreset({ ...preset, run: { ...preset.run, pickTicks } });
    assert.equal(presetSettings(custom).pickTicks, pickTicks);
    assert.deepEqual(decodePreset(JSON.parse(JSON.stringify(custom))), custom);
  }
  for (const pickTicks of [0, MIN_PICK_TICKS - 1, MIN_PICK_TICKS + 0.1, MAX_PICK_TICKS + 1, null]) {
    assert.throws(() => decodePreset({ ...preset, run: { ...preset.run, pickTicks } }), /Packing time/);
  }
  const older = decodePreset({ ...preset, strategies: { order: 'fifo', assignment: 'greedy' } });
  assert.deepEqual(older.strategies, { order: 'fifo', pallet: 'greedy', assignment: 'greedy' });
  assert.equal(older.run.popularityWindowTicks, 300);
  for (const order of ['fifo', 'distance']) for (const pallet of ['greedy', 'random']) {
    for (const assignment of ['greedy', 'hungarian']) for (const storagePolicy of ['original', 'nearest', 'popularity']) {
      const current = decodePreset({ ...preset, strategies: { order, pallet, assignment },
        run: { ...preset.run, storagePolicy, popularityWindowTicks: 57 } });
      assert.deepEqual(decodePreset(JSON.parse(JSON.stringify(current))), current);
      const settings = presetSettings(current);
      assert.equal(settings.orderStrategy, order);
      assert.equal(settings.palletStrategy, pallet);
      assert.equal(settings.dispatchStrategy, assignment);
      assert.equal(settings.storagePolicy, storagePolicy);
      assert.equal(settings.popularityWindowTicks, 57);
    }
  }
  for (const invalid of [
    { ...preset, strategies: { ...preset.strategies, order: 'unsupported' } },
    { ...preset, run: { ...preset.run, popularityWindowTicks: 0 } },
    { ...preset, run: { ...preset.run, popularityWindowTicks: 10_001 } },
    { ...preset, schema: 'v0' }, { ...preset, height: 44 }, { ...preset, storage: [Infinity] }, { ...preset, agents: -1 },
    { ...preset, stock: [{ cell: 103, product: 8, remaining: 12 }] }, { ...preset, stock: [{ cell: 103, product: 3, remaining: 0 }] },
    { ...preset, run: { ...preset.run, maxTripsPerStation: 4 } }, { ...preset, run: { ...preset.run, seed: 4.5 } },
    { ...preset, demand: { ...preset.demand, demandWeights: [1, 2] } }, { ...preset, demand: { ...preset.demand, orderRate: -1 } },
  ]) assert.throws(() => decodePreset(invalid));
}

export function stage09Checks(
  Warehouse: typeof ScriptedWarehouse,
  small: (options?: { stations?: number; policy?: 'original' | 'nearest'; unitsA?: number; k?: number }) => SimConfig,
): void {
  checkMeasurements();
  checkPresets();
  const wh = new Warehouse(small({ policy: 'nearest', stations: 2, k: 3 }));
  const { sim } = wh;
  wh.step([{ type: 'order-with-code', lines: [{ code: 'A', quantity: 1 }, { code: 'B', quantity: 2 }] }]);
  assert.equal(sim.measurements.report().pending.count, 1);
  assert.equal(sim.measurements.report().total.meanAssemblyTicks, null);
  wh.run(world => world.stats.ordersShipped === 1 && world.stats.tripsDone >= 2, 180);
  assert.equal(sim.stats.ordersShipped, 1);
  assert.equal(sim.stats.tripsDone, 2);
  const report = sim.measurements.report();
  const order = sim.orders.get(0)!;
  assert.equal(report.pending.count, 0);
  assert.equal(report.total.assembled, 1);
  assert.equal(report.total.meanAssemblyTicks, order.assembledAt - order.createdAt);
  assert.equal(report.total.p95AssemblyTicks, order.assembledAt - order.createdAt);
  assert.equal(report.total.emptyCells, sim.stats.robotMoveTicks - sim.stats.robotLoadedMoveTicks);
  assert.equal(report.total.shipped, 1);
  assert.equal(report.total.visitUnits / report.total.visits, 1.5);
  assert.ok(report.total.armTicks > 0);
  for (const trip of sim.trips.values()) {
    const { selected, candidates, evaluated } = trip.assignment!;
    assert.ok(evaluated >= candidates.length && candidates.length > 0 && candidates.length <= 5);
    // Robots may be unavailable because another row in the same batch used them.
    if (trip.assignment!.objective !== 'empty') assert.deepEqual(selected, candidates[0]);
    assert.equal(selected!.robotId, trip.robotId);
    assert.equal(selected!.palletId, trip.palletId);
    assert.equal(selected!.cost, selected!.toPallet + selected!.toStation);
    assert.ok(candidates.every((candidate, i) => i === 0 || candidate.cost >= candidates[i - 1].cost));
    const parking = sim.parkingChoices.get(trip.id)!;
    assert.equal(parking.selected, trip.returnLocationId);
    assert.equal(parking.choices.find(({ locationId }) => locationId === parking.selected)!.cost, Math.min(...parking.choices.map(row => row.cost)));
  }
  const closed = sim.journal.summary().find(row => row.kind === 'box.closed')!;
  assert.equal(closed.tick, order.assembledAt);
  assert.ok(sim.journal.summary().find(row => row.kind === 'box.shipped'));
  sim.reset();
  assert.equal(sim.measurements.report().total.assembled, 0);
  assert.equal(sim.parkingChoices.size, 0);
  assert.equal(sim.journal.summary().length, 0);
}

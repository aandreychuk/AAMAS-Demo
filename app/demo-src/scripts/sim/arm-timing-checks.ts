import assert from 'node:assert/strict';
import { DEFAULT_PICK_TICKS, MAX_PICK_TICKS, MIN_PICK_TICKS, validatePickTicks } from '../../src/sim/scenario.ts';
import { Simulator } from '../../src/sim/world.ts';
import { checkInventory } from '../../src/sim/invariants.ts';
import type { SimConfig, TimedOrder } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

type Rig = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  small: () => SimConfig;
};

const inputTrace: TimedOrder[] = [{ tick: 2, lines: [{ code: 'A', quantity: 4 }] }];

export function armTimingChecks({ ScriptedWarehouse: Warehouse, small }: Rig): void {
  const config = small();
  assert.equal(config.pickTicks, DEFAULT_PICK_TICKS, 'historical default changed');
  const current = new Simulator(config);
  for (const value of [0, 1, MIN_PICK_TICKS - 0.1, MAX_PICK_TICKS + 1, NaN, Infinity, '2', null, undefined]) {
    assert.throws(() => validatePickTicks(value), /pickTicks/);
    const before = current.snapshot();
    assert.throws(() => new Simulator({ ...config, pickTicks: value as number }), /pickTicks/);
    assert.deepEqual(current.snapshot(), before, 'failed timing validation modified the current simulator');
  }
  assert.equal(validatePickTicks(MAX_PICK_TICKS), MAX_PICK_TICKS);
  assert.equal(new Simulator({ ...config, pickTicks: MAX_PICK_TICKS }).snapshot().config.pickTicks, MAX_PICK_TICKS);

  for (const duration of [DEFAULT_PICK_TICKS, 3, MIN_PICK_TICKS]) {
    const wh = new Warehouse({ ...config, inputTrace, pickTicks: duration });
    const { sim } = wh;
    const { config: snapshot } = sim.snapshot();
    assert.equal(snapshot.pickTicks, duration);
    assert.equal(snapshot.timings.pickTicks, duration);
    assert.equal(snapshot.timings.setupTicks, config.setupTicks);
    let held = 0;
    for (let t = 0; t < 200 && sim.stats.ordersShipped === 0; t++) {
      wh.step();
      const station = sim.stations[0];
      if (station.arm.hand >= 0) {
        const box = sim.boxes.get(station.boxId)!;
        const trip = sim.trips.get(station.tripId)!;
        const pallet = sim.pallets[trip.palletId];
        const robot = sim.robots[trip.robotId];
        assert.equal(station.arm.phase, 'place');
        assert.equal(station.arm.hand, 0);
        assert.equal(pallet.remaining, station.arm.sourceSlot);
        assert.equal(box.items.length, station.arm.targetSlot);
        assert.equal(robot.cell, station.cell);
        assert.ok(robot.pinned);
        assert.deepEqual(checkInventory(sim), [], 'unit must be counted exactly once while held');
        held++;
      }
    }
    assert.equal(held, 4 * Math.floor(duration / 2), 'fastest setting must still publish the held unit');
    assert.equal(sim.stats.ordersShipped, 1);
    assert.equal(sim.stats.unitsShipped, 4);
    assert.deepEqual(sim.exportInputTrace().map(({ tick, lines }) => ({ tick, lines })), inputTrace);
    const events = sim.journal.ordered();
    const [visit, end, closed, released, shipped] = ['station.visit', 'station.visit-end', 'box.closed', 'box.released', 'box.shipped']
      .map(kind => {
        const records = events.filter(row => row.kind === kind);
        assert.equal(records.length, 1, kind);
        return records[0];
      });
    const placements = events.filter(event => event.kind === 'arm.place');
    assert.deepEqual(placements.map(event => event.tick - visit.tick), [1, 2, 3, 4].map(units => config.setupTicks + units * duration));
    assert.equal(closed.tick, placements[3].tick);
    assert.equal(end.tick - closed.tick, config.setupTicks);
    assert.ok(closed.tick < released.tick && released.tick < shipped.tick);
    assert.equal(sim.journal.errorCount, 0);
    sim.reset();
    assert.equal(sim.snapshot().config.pickTicks, duration, 'reset reverted the configured duration');
    assert.equal(sim.stats.ordersShipped, 0);
    assert.deepEqual(sim.exportInputTrace(), []);
  }
}

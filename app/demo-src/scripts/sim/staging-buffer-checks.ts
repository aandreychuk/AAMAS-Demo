/** Same order and initial warehouse; production WASM PIBT + BFS, no neural inference. */
import assert from 'node:assert/strict';
import { Simulator } from '../../src/sim/world.ts';
import { ParkingPlanner, stagingCapacity } from '../../src/sim/parking.ts';
import { stationTripsInFlight } from '../../src/sim/dispatch.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const cells = [113,93,137,225,269,357,401,489,126,170,38,37];
const fixture = (stageNextPallet: boolean) => new Simulator({
  ...releaseConfig(3, { inputTrace: [{ tick: 0, lines: [{ code: 'A', quantity: 4 }, { code: 'B', quantity: 1 }] }], stageNextPallet }),
  robotStarts: [113,93,1096], storageCells: cells,
  initialPallets: cells.slice(0,8).map((cell, product) => ({ cell, product, remaining: 12 })),
}, { debug: true });

// Passing spaces remain legal last resorts, including on a very full map.
{
  const sim = new Simulator(releaseConfig(100));
  const { config, locations, pallets } = sim;
  assert.equal(stagingCapacity(0), 0);
  assert.equal(stagingCapacity(1), 1);
  assert.ok(stagingCapacity(locations.length - pallets.length) > 4);
  const planner = new ParkingPlanner(sim.map, locations, pallets, config.stationCells, config.serviceApproaches,
    config.productCount, 300, false, undefined, true);
  const free = locations.map(slot => ({ ...slot, palletId: -1 }));
  const distances = new Int32Array(sim.map.size).fill(1);
  const choose = () => planner.select(free, distances, 0, undefined);
  const gap = choose().choices.find(c => c.passingSpace)!;
  assert.ok(gap);
  distances[free[gap.locationId].cell] = 0;
  assert.notEqual(choose().selected!.locationId, gap.locationId);
  distances.fill(-1);
  distances[free[gap.locationId].cell] = 4;
  assert.equal(choose().selected?.locationId, gap.locationId);
  free[gap.locationId].bufferBy = 1;
  assert.equal(choose().selected, undefined);
}

const exits = [];
for (const enabled of [false,true]) {
  const sim = fixture(enabled), mover = new ReleaseMover();
  let overlap = 0;
  for (let i = 0; i < 200; i++) {
    sim.beforeMovement();
    assert.ok(stationTripsInFlight(sim, 0) <= 1);
    const pending = sim.stagedFor(0);
    if (pending?.stage === 'toStation' && sim.stations[0].robotId >= 0) {
      const robot = sim.robots[pending.robotId];
      assert.equal(robot.palletId, pending.palletId);
      assert.equal(sim.locations[pending.bufferLocationId!].bufferBy, pending.id);
      assert.notEqual(robot.goal, sim.stations[0].cell);
      overlap++;
    }
    sim.afterMovement(mover.step(sim));
    assert.equal(sim.journal.firstError, null, JSON.stringify(sim.journal.firstErrorContext));
  }
  assert.equal(sim.stats.ordersShipped, 1);
  assert.equal(sim.locations.some(slot => slot.bufferBy !== undefined), false);
  assert.ok(enabled ? overlap > 0 : overlap === 0);
  const events = sim.journal.ordered();
  assert.equal(events.filter(e => e.kind === 'trip.staging-start').length, Number(enabled));
  assert.equal(events.filter(e => e.kind === 'trip.staging-release').length, Number(enabled));
  exits.push(events.find(e => e.kind === 'box.shipped')!.tick);
}
assert.deepEqual(exits, [111,90]);
// In adaptive mode the nearer line travels first even if it was listed
// second. The next delivery may start while the first pallet is in transit.
const adaptive = new Simulator({
  ...fixture(true).config, tripPolicy: 'adaptive', storagePolicy: 'nearest',
  inputTrace: [{ tick: 0, lines: [{ code: 'B', quantity: 1 }, { code: 'A', quantity: 4 }] }],
}, { debug: true });
const driver = new ReleaseMover();
let early = false;
for (let tick = 0; tick < 200; tick++) {
  adaptive.beforeMovement();
  const station = adaptive.stations[0], buffer = adaptive.stagedFor(0);
  if (buffer && station.state === 'waitingPallet') {
    const primary = [...adaptive.trips.values()].find(t => t.stage === 'toStation' && t.id !== buffer.id);
    if (primary) {
      assert.equal(primary.product, 0);
      assert.equal(buffer.product, 1);
      assert.equal(buffer.orderId, primary.orderId);
      assert.notEqual(buffer.goal, station.cell);
      early = true;
    }
  }
  assert.ok(stationTripsInFlight(adaptive, 0) <= 1);
  adaptive.afterMovement(driver.step(adaptive));
  assert.equal(adaptive.journal.firstError, null, JSON.stringify(adaptive.journal.firstError));
}
assert.ok(early, 'staging should overlap the inbound trip, before arm service');
assert.equal(adaptive.stats.ordersShipped, 1);
assert.equal(adaptive.stats.unitsShipped, 5);
assert.ok(adaptive.locations.every(slot => slot.bufferBy === undefined));

const staged = fixture(true), mover = new ReleaseMover();
for (let i = 0; i < 40 && !staged.stagedFor(0); i++) {
  staged.beforeMovement(); staged.afterMovement(mover.step(staged));
}
assert.ok(staged.stagedFor(0));
staged.reset();
assert.equal(staged.stagedFor(0), undefined);
assert.ok(staged.locations.every(slot => slot.bufferBy === undefined));
console.log('PASS reserved off-approach staging: loaded overlap, one service admission, exits 111→90, reset clears lease');

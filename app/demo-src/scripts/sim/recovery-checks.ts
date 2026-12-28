import assert from 'node:assert/strict';
import { makeDispatchDemo } from '../../src/sim/dispatch-demo.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { LIFT_TICKS, Tow } from '../../src/sim/recovery.ts';
import type { TripStage } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

function fixture(robots: number, refill: boolean) {
  const { preset, inputTrace } = makeDispatchDemo('known', 'planned', 'original');
  const initialPallets = preset.stock.map(p => p.product === 0 && refill ? { ...p, remaining: 3 } : p);
  const config = releaseConfig(robots, { ...preset.run, initialPallets, inputTrace });
  return new Simulator({ ...config, storageCells: preset.storage }, { debug: true });
}

function tick(sim: Simulator, mover: ReleaseMover) {
  const tow = sim.recovery;
  const before = tow.cell;
  const positions = sim.robots.map(r => r.cell);
  sim.beforeMovement();
  sim.afterMovement(mover.step(sim));
  assert.ok(!sim.journal.firstError, JSON.stringify(sim.journal.firstError));
  assert.ok(before === tow.cell || sim.map.neighbors(before).includes(tow.cell));
  for (const r of sim.robots) {
    if (r.cell === tow.cell) assert.ok(r.recovery, 'tow overlapped a working robot');
    if (before !== tow.cell && r.cell === before) assert.notEqual(positions[r.id], tow.cell, 'swap with tow');
  }
}

function interruptedTrip(stage: TripStage, robots = 3) {
  const refill = stage === 'toReload' || stage === 'reload';
  const sim = fixture(robots, refill);
  const mover = new ReleaseMover();
  let failed = -1, at = -1, elapsed = 0, lift = 0;
  let transferred = false, stranded = false, repaired = false;
  for (let i = 0; i < 400; i++) {
    const trip = sim.trips.get(0);
    if (trip?.stage === stage && failed < 0 && (++elapsed >= 4 || !['toStation', 'toReload', 'toStorage'].includes(stage))) {
      failed = trip.robotId;
      at = sim.robots[failed].cell;
      assert.ok(sim.recovery.request(sim, failed));
      assert.equal(sim.recovery.request(sim, failed), false);
    }
    tick(sim, mover);
    if (failed < 0 || !trip) continue;
    const robot = sim.robots[failed];
    const pallet = sim.pallets[trip.palletId];
    if (robot.recovery === 'waiting') assert.equal(robot.cell, at);
    if (sim.recovery.state === Tow.lifting) {
      assert.equal(sim.recovery.cell, at);
      lift++;
    }
    if (robot.recovery === 'towed') {
      assert.equal(robot.cell, sim.recovery.cell);
      assert.equal(lift, LIFT_TICKS);
    }
    if (robot.recovery === 'repair') {
      assert.equal(robot.cell, sim.config.repairCell);
      repaired = true;
    }
    if (robot.replacementId !== undefined) {
      assert.equal(robot.tripId, -1);
      assert.equal(robot.replacementId, trip.robotId);
      assert.equal(trip.reassignedFrom, failed);
      transferred = true;
    }
    if (pallet.state === 'stranded') {
      assert.equal(pallet.cell, at);
      assert.equal(pallet.carrier, -1);
      assert.equal(sim.movementRequest().parked[at], 1);
      stranded = true;
    }
    if (repaired && !sim.recovery.active && sim.stats.tripsDone && sim.stats.ordersShipped === 2) break;
  }
  assert.ok(repaired && !sim.recovery.active && !sim.robots[failed].recovery, stage);
  assert.equal(transferred, robots > 1 && stage !== 'park', stage);
  assert.equal(stranded, !['toPallet', 'holding', 'park'].includes(stage), stage);
  assert.equal(sim.stats.tripsCreated, 1);
  assert.equal(sim.stats.tripsDone, 1);
  assert.equal(sim.stats.ordersShipped, 2);
  assert.equal(sim.stats.unitsPacked, 3);
  assert.equal(sim.stats.unitsShipped, 3);
  assert.equal(sim.stats.reloads, Number(refill));
  assert.deepEqual(checkInvariants(sim), []);
}

function manualAndQueue() {
  const base = releaseConfig(3, { orderRate: 0, demandPreset: 'manual' });
  const sim = new Simulator({ ...base, robotStarts: [728, 730, 732] }, { debug: true });
  const mover = new ReleaseMover();
  mover.drive.select(0);
  mover.drive.steer(0, 4);
  mover.drive.steer(0, 0);
  tick(sim, mover);
  assert.equal(sim.robots[0].cell, 729, 'short keypress was lost');
  tick(sim, mover);
  assert.equal(sim.robots[0].cell, 729, 'manual mode drifted without input');
  assert.ok(sim.recovery.request(sim, 0));
  assert.ok(sim.recovery.request(sim, 2));
  tick(sim, mover);
  assert.equal(mover.drive.agent, -1);
  assert.equal(sim.recovery.queue.length, 1);
  const { tokens, chat } = mover.prepare(sim);
  assert.equal(tokens[256 + 59], 41, 'failed robot is not an obstacle');
  assert.ok(!chat.subarray(13, 26).includes(0), 'failed robot still communicates');
  for (let i = 0; i < 400 && sim.recovery.active; i++) tick(sim, mover);
  assert.equal(sim.recovery.cell, sim.config.towDepot);
  assert.ok(!sim.recovery.active && sim.robots.every(r => !r.recovery));
  assert.deepEqual(checkInvariants(sim), []);
}

export function recoveryChecks() {
  for (const stage of ['toPallet', 'holding', 'grab', 'toStation', 'service', 'toStorage', 'park', 'toReload', 'reload'] as const)
    interruptedTrip(stage);
  interruptedTrip('toStation', 1);
  manualAndQueue();
  // Clear the single entry to the depot or repair bay before picking up a distant robot.
  const base = releaseConfig(2, { orderRate: 0 });
  for (const bay of [base.towDepot, base.repairCell]) {
    const sim = new Simulator({ ...base, robotStarts: [729, base.serviceApproaches!.get(bay)!] }, { debug: true });
    const mover = new ReleaseMover();
    for (const r of sim.robots) sim.recovery.request(sim, r.id);
    for (let i = 0; i < 200 && sim.recovery.active; i++) tick(sim, mover);
    assert.ok(!sim.recovery.active, 'blocked doorway at ' + bay);
  }
  const sim = new Simulator({ ...base, robotStarts: [729, base.serviceApproaches!.get(base.repairCell)!] }, { debug: true });
  const mover = new ReleaseMover();
  mover.drive.select(1);
  sim.recovery.request(sim, 0);
  for (let i = 0; i < 100 && sim.recovery.state !== Tow.carrying; i++) tick(sim, mover);
  assert.equal(sim.recovery.state, Tow.carrying);
  sim.recovery.request(sim, 1);
  for (let i = 0; i < 300 && sim.recovery.active; i++) tick(sim, mover);
  assert.ok(!sim.recovery.active, 'entrance blocked during transport');
}

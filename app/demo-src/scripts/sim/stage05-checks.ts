import assert from 'node:assert/strict';
import type { ScriptedWarehouse } from './run.ts';
import { stationTripsInFlight } from '../../src/sim/dispatch.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { startVisit } from '../../src/sim/stations.ts';
import { MIN_PICK_TICKS } from '../../src/sim/scenario.ts';
import type { ArmOperation, JournalEvent, SimCommand, SimConfig, StationState } from '../../src/sim/types.ts';

type Fixtures = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  small: (options?: { unitsA?: number; k?: number }) => SimConfig;
  order: (spec: string) => SimCommand;
};

function one(events: readonly JournalEvent[], kind: string, match: (event: JournalEvent) => boolean = () => true): JournalEvent {
  const relevant = events.filter((event) => event.kind === kind && match(event));
  assert.equal(relevant.length, 1, kind + ' count');
  return relevant[0];
}

/** Timing and physical transfer checks with real WASM movement, not a mock arm or conveyor. */
export function stage05Checks({ ScriptedWarehouse, small, order }: Fixtures): void {
  const config = small({ unitsA: 3, k: 1 });
  assert.deepEqual(
    [config.grabTicks, config.parkTicks, config.setupTicks, config.pickTicks, config.reloadDwellTicks],
    [2, 2, 2, 5, 5],
    'plan defaults in ticks',
  );
  for (const timing of ['grabTicks', 'parkTicks', 'setupTicks', 'pickTicks', 'reloadDwellTicks'] as const) {
    assert.throws(() => new ScriptedWarehouse({ ...config, [timing]: 0 }), new RegExp(timing));
  }

  const wh = new ScriptedWarehouse(config);
  const { sim } = wh;
  const [station] = sim.stations;
  sim.belt.running = false;
  assert.ok(wh.step([order('A3 B2 C1'), order('D1')]).every((result) => result.ok));
  const first = sim.orders.get(0)!;
  const next = sim.orders.get(1)!;
  const box = sim.boxes.get(first.boxId)!;
  assert.deepEqual([station.state, box.state], ['feedingBox', 'feeding']);
  const observed = new Set<StationState>([station.state]);
  let slotsBeforeLift: [number, number] | undefined;
  let savedArm: ArmOperation | undefined;
  let observedFive = false;
  let testedStaleVisit = false;
  let checkedCorruption = false;
  let sawRetract = false;
  while ((sim.stats.tripsDone < 3 || sim.stats.ordersAssembled < 1) && sim.tick < 300) {
    if (station.state === 'waitingPallet' && !testedStaleVisit) {
      const inbound = [...sim.trips.values()].find((trip) => trip.stage === 'toStation');
      if (inbound) {
        assert.notEqual(sim.robots[inbound.robotId].cell, station.cell);
        assert.equal(startVisit(sim, station.id, inbound), false, 'must arrive before service');
        assert.equal(startVisit(sim, station.id, { ...inbound, goal: station.cell }), false, 'detached trip cannot start an arm');
        testedStaleVisit = true;
      }
    }
    const previous = box.items.length;
    wh.step();
    observed.add(station.state);
    assert.ok(box.items.length === previous || box.items.length === previous + 1);
    assert.equal(next.state, 'queued', 'cannot change box before transfer to belt');
    assert.equal(sim.belt.beltTick, 0);
    const arm = station.arm;
    if (station.state === 'transferring') {
      const robot = sim.robots[station.robotId];
      const trip = sim.trips.get(station.tripId)!;
      const pallet = sim.pallets[trip.palletId];
      assert.equal(robot.cell, station.cell);
      assert.equal(robot.goal, station.cell);
      assert.equal(sim.movementRequest().pinned[robot.id], 1, 'arm needs a stationary robot');
      assert.equal(stationTripsInFlight(sim, station.id), 1, 'retraction still holds K');
      if (arm.phase === 'pick') {
        slotsBeforeLift = [arm.sourceSlot, arm.targetSlot];
        assert.equal(pallet.remaining - 1, arm.sourceSlot);
        assert.equal(box.items.length, arm.targetSlot);
        assert.equal(arm.hand, -1);
      } else if (arm.phase === 'place') {
        assert.deepEqual([arm.sourceSlot, arm.targetSlot], slotsBeforeLift, 'transfer targets changed after lifting');
        assert.equal(pallet.remaining, arm.sourceSlot);
        assert.equal(box.items.length, arm.targetSlot);
        assert.equal(arm.hand, trip.product);
        assert.equal(sim.inventoryByProduct()[trip.product].inHands, 1);
        if (!savedArm) {
          const wireState = sim.collectDelta().stations.find((item) => item.id === station.id)!;
          assert.deepEqual(wireState.arm, arm);
          savedArm = wireState.arm;
        }
        if (!checkedCorruption) {
          arm.targetSlot++;
          assert.ok(checkInvariants(sim).some((problem) => problem.includes('inconsistent transfer slots')));
          arm.targetSlot--;
          checkedCorruption = true;
        }
      } else if (arm.phase === 'retract' && box.items.length === 6) {
        assert.equal(first.state, 'assembled');
        assert.equal(box.state, 'full');
        assert.equal(arm.hand, -1);
        sawRetract = true;
      }
    }

    if (box.items.length === 5) {
      assert.equal(box.state, 'filling', 'box closed before sixth unit');
      assert.equal(first.state, 'assembling');
      assert.equal(first.assembledAt, -1);
      assert.equal(sim.stats.ordersAssembled, 0);
      observedFive = true;
    } else if (box.items.length === 6 && previous === 5) {
      assert.equal(first.assembledAt, sim.tick - 1, 'assembly not on final placement tick');
      assert.equal(box.closedAt, first.assembledAt);
      assert.equal(box.state, 'full');
      assert.equal(box.releasedAt, -1);
      assert.equal(sim.stats.ordersAssembled, 1);
    }
  }

  assert.ok(observedFive && testedStaleVisit && checkedCorruption && sawRetract);
  assert.deepEqual(box.items, [0, 0, 0, 1, 1, 2]);
  assert.equal(savedArm?.targetSlot, 0, 'old delta must keep its own slot');
  assert.equal(savedArm?.sourceSlot, 2);
  assert.equal(savedArm?.phase, 'place');
  assert.equal(sim.stats.tripsDone, 3, 'robots must return their pallets even with a halted belt');
  assert.equal(sim.stats.reloads, 1);
  assert.equal(sim.stats.ordersAssembled, 1);
  assert.equal(sim.stats.ordersShipped, 0);
  assert.equal(box.releasedAt, -1);
  assert.equal(station.state, 'waitingWindow');
  assert.equal(station.arm.phase, 'rest');
  assert.equal(station.arm.sourceSlot, -1);
  assert.equal(station.arm.targetSlot, -1);
  assert.equal(stationTripsInFlight(sim, station.id), 0);
  assert.equal(station.robotId, -1);
  assert.equal(sim.belt.slotBox.some((id) => id >= 0), false);
  assert.equal(next.assignedAt, -1);

  const events = sim.journal.ordered();
  const picks = events.filter((event) => event.kind === 'arm.pick');
  const placements = events.filter((event) => event.kind === 'arm.place');
  assert.equal(picks.length, 6);
  assert.equal(placements.length, 6);
  assert.deepEqual(picks.map((event) => event.data?.sourceSlot), [2, 1, 0, 11, 10, 11]);
  assert.deepEqual(picks.map((event) => event.data?.targetSlot), [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(placements.map((event) => {
    const { packed, ...links } = event.data!;
    assert.equal(packed, Number(event.data!.targetSlot) + 1);
    return links;
  }), picks.map((event) => event.data));

  const visits = events.filter((event) => event.kind === 'station.visit');
  assert.equal(visits.length, 3);
  assert.deepEqual(visits.map((visit) => visit.data?.units), [3, 2, 1]);
  const visitDurations = visits.map((visit) => {
    const trip = (event: JournalEvent) => event.data?.trip === visit.data?.trip;
    const end = one(events, 'station.visit-end', trip);
    const unitTicks = placements.filter(trip).map((placement) => placement.tick - visit.tick);
    const pickTicks = picks.filter(trip).map((pick) => pick.tick - visit.tick);
    assert.deepEqual(unitTicks, unitTicks.map((_, i) => 2 + 5 * (i + 1)));
    assert.deepEqual(pickTicks, pickTicks.map((_, i) => 2 + 5 * i + 3));
    assert.equal(end.tick - visit.tick, 2 + 5 * Number(visit.data?.units) + 2);
    assert.equal(one(events, 'trip.grabbed', trip).tick - one(events, 'trip.permit', trip).tick, 2);
    assert.equal(one(events, 'trip.done', trip).tick - one(events, 'trip.arrived-storage', trip).tick, 2);
    return end.tick - visit.tick;
  });
  assert.equal(one(events, 'trip.reloaded').tick - one(events, 'trip.arrived-reload').tick, 5);
  const close = one(events, 'box.closed');
  assert.equal(close.tick, placements[5].tick);
  assert.ok(close.seq > placements[5].seq, 'place then mark assembly');
  const beltResumes = sim.tick;

  assert.equal(next.stationId, -1);
  sim.belt.running = true;
  while (sim.stats.ordersShipped < 2 && sim.tick < 500) {
    wh.step();
    observed.add(station.state);
    if (box.releasedAt < 0) assert.equal(next.assignedAt, -1);
  }
  assert.equal(sim.stats.ordersShipped, 2);
  assert.equal(sim.stats.unitsShipped, 7);
  assert.equal(sim.stats.ordersAssembled, 2);
  assert.ok(box.releasedAt >= beltResumes);
  assert.ok(next.assignedAt >= box.releasedAt + 1);
  for (const state of ['feedingBox', 'waitingPallet', 'transferring', 'waitingWindow', 'releasing', 'changingBox'] as const) {
    assert.ok(observed.has(state), 'missing station phase ' + state);
  }
  assert.equal(one(sim.journal.ordered(), 'box.closed', (event) => event.data?.orderId === first.id).tick, first.assembledAt);
  assert.equal(one(sim.journal.ordered(), 'box.released', (event) => event.data?.orderId === first.id).tick, box.releasedAt);
  assert.equal(one(sim.journal.ordered(), 'box.shipped', (event) => event.data?.orderId === first.id).tick, first.shippedAt);
  assert.ok(first.assembledAt < box.releasedAt && box.releasedAt < first.shippedAt);
  assert.deepEqual(checkInvariants(sim), []);

  // A single item closes a non-full carton even at the fastest visible transfer.
  for (const duration of [config.pickTicks, MIN_PICK_TICKS]) {
    const fast = new ScriptedWarehouse({ ...config, pickTicks: duration });
    fast.step([order('A1')]);
    fast.run((world) => world.stats.ordersShipped === 1, 180);
    const trace = fast.sim.journal.ordered();
    const [visit, lift, drop, close, end] = ['station.visit', 'arm.pick', 'arm.place', 'box.closed', 'station.visit-end']
      .map((kind) => one(trace, kind));
    assert.equal(drop.tick - visit.tick, config.setupTicks + duration);
    assert.equal(drop.tick - lift.tick, Math.floor(duration / 2));
    assert.ok(lift.seq < drop.seq && drop.seq < close.seq);
    assert.equal(drop.tick, close.tick);
    assert.equal(end.tick - close.tick, config.setupTicks);
    assert.equal(fast.sim.stats.unitsShipped, 1);
    assert.equal(fast.sim.stats.ordersAssembled, 1);
  }

  console.log('  stage05 ' + JSON.stringify({
    visitDurations, assembledAt: first.assembledAt, releasedAt: box.releasedAt, shippedAt: first.shippedAt, nextAssignedAt: next.assignedAt,
    packed: box.items.length, errors: sim.journal.errorCount,
  }));
}

import assert from 'node:assert/strict';
import type { ScriptedWarehouse } from './run.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { stationTripsInFlight } from '../../src/sim/dispatch.ts';
import type { JournalEvent, SimCommand, SimConfig } from '../../src/sim/types.ts';

type Fixtures = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  small: (options?: { stations?: number; unitsA?: number; policy?: 'original' | 'nearest'; k?: number }) => SimConfig;
  order: (spec: string) => SimCommand;
};

/** All movement, including empty travel and clearing an approach, goes through the WASM shield. */
export function stage04Checks({ ScriptedWarehouse, small, order }: Fixtures): void {
  const at = (x: number, y: number) => y * 12 + x;

  // Empty robots may go under a resting pallet. A loaded robot leaving A has
  // both Manhattan-reducing steps blocked and must detour two additional steps.
  const layout = small();
  const storageCells = [...layout.storageCells];
  for (const [i, cell] of [[4, at(9, 6)], [5, at(8, 5)]]) {
    const old = layout.initialPallets![i].cell;
    storageCells[storageCells.indexOf(old)] = cell;
  }
  const initialPallets = layout.initialPallets!.map((p, i) => ({
    ...p, cell: i === 4 ? at(9, 6) : i === 5 ? at(8, 5) : p.cell,
  }));
  for (const [robotStarts, expected] of [
    [[at(8, 6)], 0],
    [[at(10, 6)], 2],
    [[at(7, 6), at(8, 7)], 1],
  ] as const) {
    const wh = new ScriptedWarehouse({ ...layout, storageCells, initialPallets, robotStarts });
    wh.step([order('A1')]);
    const created = wh.sim.journal.ordered().find((e) => e.kind === 'trip.created')!.data!;
    assert.equal(created.robot, 0, 'equal cost chooses lower robot ID');
    assert.equal(created.cost, expected + 8, 'empty plus loaded path, not Manhattan');
    assert.equal(created.toPallet, expected);
    assert.equal(created.toStation, 8);
    wh.run((sim) => sim.stats.ordersShipped === 1 && sim.stats.tripsDone === 1, 150);
    assert.equal(wh.sim.stats.ordersShipped, 1);
    assert.equal(wh.sim.stats.tripsDone, 1);
  }

  // Free robots on pick/reload approaches get distinct legal goals, not a
  // forced displacement or a trip reservation. A stationary wait logs once.
  const idle = new ScriptedWarehouse({ ...layout, robotStarts: [at(9, 2), at(10, 1), at(2, 4)] });
  const starts = idle.sim.robots.map((r) => r.cell);
  idle.sim.beforeMovement();
  const goals = idle.sim.movementRequest().goals;
  assert.equal(new Set(goals).size, starts.length);
  assert.deepEqual(idle.sim.robots.map((r) => r.cell), starts);
  const approach = (cell: number) => idle.sim.map.isService(cell) ||
    idle.sim.map.neighbors(cell).some((c) => idle.sim.map.isService(c));
  assert.ok(goals.every((goal) => !approach(goal)), 'idle goal on service approach');
  idle.sim.afterMovement(null);
  idle.run(() => false, 10);
  assert.equal(idle.sim.stats.tripsCreated, 0);
  assert.ok(idle.sim.stats.robotMoveTicks >= starts.length);
  assert.equal(idle.sim.stats.robotLoadedMoveTicks, 0);
  assert.ok(idle.sim.robots.every((r) => !approach(r.cell) && !r.pinned && r.tripId < 0));
  const idleLogs = idle.sim.journal.ordered().filter((e) => e.kind === 'robot.wait' && e.data?.reason === 'work');
  assert.equal(idleLogs.length, starts.length);

  const single = new ScriptedWarehouse({ ...small({ stations: 2 }), robotStarts: [at(3, 4)] });
  single.delay(0, 3);
  single.step([order('A1 B1'), order('C1')]);
  assert.equal(single.sim.orders.get(0)!.waitReason, 'stationBusy');
  assert.equal(single.sim.orders.get(1)!.waitReason, 'noRobot');
  assert.equal(single.sim.orders.get(1)!.lines[0].reserved, 0);
  assert.equal(single.sim.pallets[2].tripId, -1);
  single.run((sim) => sim.stats.ordersShipped === 2, 400);
  assert.equal(single.sim.stats.ordersShipped, 2);
  assert.ok(single.sim.journal.ordered().some((e) => e.kind === 'trip.wait' && e.data?.reason === 'movement'));

  const corrupt = new ScriptedWarehouse(small());
  corrupt.step([order('A2')]);
  const subject = corrupt.sim.orders.get(0)!;
  // Both of these used to fit the numeric line/box bounds and silently pass.
  subject.lines[0].reserved--;
  assert.ok(checkInvariants(corrupt.sim).some((message) => message.includes('unmatched reservation')));
  subject.lines[0].reserved++;
  corrupt.sim.boxes.set(42, { ...corrupt.sim.boxes.get(subject.boxId)!, id: 42 });
  assert.ok(checkInvariants(corrupt.sim).some((message) => message.includes('duplicate box')));

  for (const policy of ['nearest', 'original'] as const) {
    // The third order starts waiting before the first pallet comes back.
    // Lower station ID must not jump the older claimant on the other station.
    const wh = new ScriptedWarehouse({ ...small({ stations: 2, unitsA: 2, policy }), reloadDwellTicks: 30 });
    const { sim } = wh;
    wh.step([order('A2'), order('A1'), order('A1')]);
    assert.deepEqual([...sim.orders.values()].map((o) => [o.stationId, o.boxId]), [[0, 0], [1, 1], [-1, -1]]);
    assert.equal(sim.orders.get(1)!.waitReason, 'noStock');
    assert.equal(sim.orders.get(2)!.waitReason, 'noStation');
    assert.equal(sim.stats.tripsCreated, 1);
    const blocked = sim.orders.get(1)!;
    const free = sim.robots.find((r) => r.tripId < 0)!;
    const snapshot = sim.snapshot();
    assert.equal(sim.createTrip(blocked, 0, 1, { ...sim.pallets[0], tripId: -1 }, free, 1), null);
    assert.deepEqual(sim.snapshot(), snapshot, 'stale proposal changed live reservations');

    let sawReload = false;
    let sawFreeK = false;
    while ((sim.stats.ordersShipped < 3 || sim.stats.tripsDone < 3) && sim.tick < 350) {
      const active = [...sim.trips.values()].filter((t) => t.stage !== 'done');
      assert.ok(active.length <= 1, 'two stations claimed the single A pallet');
      for (const station of sim.stations) assert.ok(stationTripsInFlight(sim, station.id) <= 1);
      const trip = active[0];
      if (trip) {
        assert.equal(sim.pallets[0].tripId, trip.id);
        assert.equal(sim.robots[trip.robotId].tripId, trip.id, 'robot released before parking');
        if (['waitingReload', 'toReload', 'reload'].includes(trip.stage)) {
          assert.equal(stationTripsInFlight(sim, trip.stationId), 0);
          if (policy === 'nearest') assert.equal(trip.returnLocationId, -1);
          sawFreeK = true;
        }
        if (trip.id === 0 && trip.stage === 'toStorage') {
          assert.equal(sim.pallets[0].remaining, 12);
          assert.ok(trip.returnLocationId >= 0);
          sawReload = true;
        }
      }
      wh.step();
    }
    assert.ok(sawReload && sawFreeK);
    assert.equal(sim.stats.ordersShipped, 3);
    assert.equal(sim.stats.tripsDone, 3);
    assert.equal(sim.stats.reloads, 1);
    assert.equal(sim.pallets[0].remaining, 10);
    assert.equal(sim.boxes.size, 3);
    const visits = [...sim.trips.values()];
    assert.deepEqual(visits.map((t) => [t.orderId, t.quantity]), [[0, 2], [1, 1], [2, 1]]);
    assert.equal(visits[1].startedAt, visits[0].finishedAt, 'dispatch immediately after reloaded pallet parks');
    assert.equal(visits[2].startedAt, visits[1].finishedAt);
    const events = sim.journal.ordered();
    for (const subject of sim.orders.values()) {
      const eventFor = (kind: string): JournalEvent => {
        const matches = events.filter((e) => e.kind === kind && e.data?.orderId === subject.id);
        assert.equal(matches.length, 1, kind + ' count for order ' + subject.id);
        return matches[0];
      };
      assert.equal(eventFor('order.assigned').tick, subject.assignedAt);
      assert.equal(eventFor('box.closed').tick, subject.assembledAt);
      assert.equal(eventFor('box.released').tick, sim.boxes.get(subject.boxId)!.releasedAt);
      assert.equal(eventFor('box.shipped').tick, subject.shippedAt);
      assert.equal(subject.waitReason, 'none');
    }
    const waiting = new Set(events.filter((e) => e.kind === 'order.wait').map((e) => e.data?.reason));
    for (const reason of ['movement', 'service', 'beltWindow', 'noStock']) {
      assert.ok(waiting.has(reason), 'missing wait: ' + reason);
    }
    console.log('  stage04 ' + JSON.stringify({
      policy, ticks: sim.tick, orders: sim.stats.ordersShipped, trips: sim.stats.tripsDone,
      visits: visits.map((trip) => [trip.orderId, trip.startedAt, trip.finishedAt]),
      reloads: sim.stats.reloads, remaining: sim.pallets[0].remaining, errors: sim.journal.errorCount,
    }));
  }
}

import assert from 'node:assert/strict';
import { RECENT_SHIPMENTS, REPORT_WINDOW, RunMeasurements, type ShipmentRecord } from '../../src/sim/statistics.ts';
import type { SimConfig, SimStats } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

const none = { count: 0, sum: 0, oldest: 0 };
const noAges = { count: 0, meanAge: null, oldest: null };

function referenceLatency(records: readonly ShipmentRecord[]) {
  const values = records.map(event => event.shippingTicks).sort((a, b) => a - b);
  return {
    mean: values.length ? values.reduce((a, b) => a + b, 0) / values.length : null,
    p95: values[Math.ceil(values.length * 0.95) - 1] ?? null,
  };
}

function checkLatencyWindow(): void {
  const meter = new RunMeasurements();
  const stats = { ordersCreated: 0, ordersAssembled: 0, ordersShipped: 0, robotMoveTicks: 10, robotLoadedMoveTicks: 4,
    tripsCreated: 0, tripsDone: 0 } as SimStats;
  assert.equal(meter.report().total.meanShippingTicks, null);
  assert.equal(meter.report().window.p95ShippingTicks, null);
  assert.deepEqual(meter.report().unshipped, noAges);
  const exits: ShipmentRecord[] = [];
  for (let tick = 0; tick < 150; tick++) {
    meter.assembly(5);
    meter.visit(3);
    if (tick % 2 === 0) stats.tripsCreated++;
    if (tick % 3 === 0) stats.tripsDone++;
    if (tick % 4 === 0) meter.palletLift();
    if (tick % 7 === 0) meter.rerouteAccepted();
    if (tick % 8 === 0) meter.rerouteRejected('insufficientBenefit');
    if (tick % 9 === 0 && tick <= 49) meter.rerouteRejected('noReachableTarget');
    stats.ordersCreated++;
    stats.ordersAssembled++;
    const previous = meter.report().recentShipments;
    if (tick % 4 === 0) {
      for (const duration of [Math.min(tick, 8), tick]) {
        const createdAt = tick - duration;
        const event = { orderId: exits.length, boxId: exits.length, createdAt, assembledAt: tick, releasedAt: tick, shippedAt: tick };
        meter.shipment(event);
        exits.push({ ...event, shippingTicks: duration });
        stats.ordersShipped++;
      }
    }
    assert.deepEqual(meter.report().recentShipments, previous, 'do not publish half a tick');
    meter.endTick(stats, 1, 2, none, { count: 1, sum: tick + 1, oldest: tick + 1 });
  }
  const last = meter.report();
  assert.equal(last.total.meanAssemblyTicks, 5);
  assert.equal(last.window.p95AssemblyTicks, 5);
  assert.equal(last.total.visitUnits, 450);
  assert.equal(last.total.cells, 10);
  assert.equal(last.total.emptyCells, 6);
  assert.equal(last.total.physicalTripsCreated, 75);
  assert.equal(last.total.physicalTripsCompleted, 50);
  assert.equal(last.total.palletLifts, 38);
  assert.equal(last.total.visits, 150);
  assert.equal(last.total.reroutesAccepted, 22);
  assert.equal(last.total.reroutesRejected, 25);
  assert.equal(last.total.reroutesAttempted, 47);
  assert.deepEqual(last.total.rerouteRejectedByReason, { insufficientBenefit: 19, noReachableTarget: 6 });
  assert.equal(last.window.physicalTripsCreated, 50);
  assert.equal(last.window.physicalTripsCompleted, 33);
  assert.equal(last.window.palletLifts, 25);
  assert.equal(last.window.reroutesAccepted, 14);
  assert.equal(last.window.reroutesAttempted, 26);
  assert.deepEqual(last.window.rerouteRejectedByReason, { insufficientBenefit: 12 }, 'expired rejection reasons are removed');
  assert.deepEqual(last.pending, noAges, 'the older pending-as-unassembled meaning must survive');
  assert.deepEqual(last.unshipped, { count: 1, meanAge: 150, oldest: 150 });
  const windowEvents = exits.filter(event => event.shippedAt >= 150 - REPORT_WINDOW);
  for (const [scope, events] of [[last.total, exits], [last.window, windowEvents]] as const) {
    const expected = referenceLatency(events);
    assert.equal(scope.shipped, events.length);
    assert.equal(scope.meanShippingTicks, expected.mean);
    assert.equal(scope.p95ShippingTicks, expected.p95);
  }
  assert.deepEqual(last.recentShipments, exits.slice(-RECENT_SHIPMENTS));
  last.recentShipments.pop();
  assert.equal(meter.report().recentShipments.length, RECENT_SHIPMENTS);

  for (let tick = 0; tick < REPORT_WINDOW; tick++) meter.endTick(stats, 0, 2, none, none);
  assert.equal(meter.report().window.shipped, 0);
  assert.equal(meter.report().window.meanShippingTicks, null);
  assert.equal(meter.report().window.p95ShippingTicks, null);
  assert.equal(meter.report().window.palletLifts, 0);
  assert.equal(meter.report().window.reroutesAttempted, 0);
  assert.deepEqual(meter.report().window.rerouteRejectedByReason, {});
  assert.equal(meter.report().total.shipped, exits.length);
  assert.equal(meter.report().recentShipments.length, RECENT_SHIPMENTS, 'recent exits are not a rolling sample');

  meter.reset();
  assert.equal(meter.report().total.shipped, 0);
  assert.equal(meter.report().total.meanShippingTicks, null);
  assert.equal(meter.report().total.meanAssemblyTicks, null);
  assert.deepEqual(meter.report().unshipped, noAges);
  assert.deepEqual(meter.report().recentShipments, []);
  // Mean is exact even when the all-run histogram rounds an extreme latency up.
  Object.assign(stats, { ordersAssembled: 1, ordersShipped: 1, robotMoveTicks: 0, robotLoadedMoveTicks: 0 });
  meter.shipment({ orderId: 0, boxId: 0, createdAt: 0, assembledAt: 2, releasedAt: 10, shippedAt: 4501 });
  meter.endTick(stats, 0, 1, none); // Existing four-argument caller remains supported.
  assert.equal(meter.report().total.meanShippingTicks, 4501);
  assert.equal(meter.report().total.p95ShippingTicks, 4608);
}

export function shippingMetricsChecks(
  Warehouse: typeof ScriptedWarehouse,
  small: () => SimConfig,
): void {
  checkLatencyWindow();
  const wh = new Warehouse(small());
  const { sim } = wh;
  sim.belt.running = false;
  sim.scheduleOrder(10_000, [{ product: 2, quantity: 1 }]);
  const result = wh.step([
    { type: 'order-with-code', lines: [{ code: 'A', quantity: 1 }] },
    { type: 'order-with-code', lines: [{ code: 'H', quantity: 5 }] },
  ]);
  assert.deepEqual(result.map(row => row.ok), [true, false]);
  const first = sim.orders.get(0)!;
  assert.deepEqual(sim.measurements.report().unshipped, { count: 1, meanAge: 1, oldest: 1 },
    'count the accepted order on its first complete tick, but not future orders');
  assert.equal(sim.measurements.report().pending.count, 1);
  wh.run(() => first.assembledAt >= 0, 150);
  const carton = sim.boxes.get(first.boxId)!;
  assert.ok(first.assembledAt >= 0);
  assert.equal(first.state, 'assembled');
  assert.equal(carton.releasedAt, -1);
  assert.equal(sim.measurements.report().pending.count, 0);
  assert.deepEqual(sim.measurements.report().unshipped, { count: 1, meanAge: sim.tick - first.createdAt, oldest: sim.tick - first.createdAt });
  assert.equal(sim.measurements.report().total.shipped, 0);
  assert.equal(sim.measurements.report().total.meanShippingTicks, null);

  wh.step([{ type: 'order-with-code', lines: [{ code: 'B', quantity: 1 }] }]);
  const second = sim.orders.get(1)!;
  assert.equal(sim.measurements.report().pending.count, 1);
  assert.deepEqual(sim.measurements.report().unshipped, {
    count: 2, meanAge: sim.tick - (first.createdAt + second.createdAt) / 2, oldest: sim.tick - first.createdAt,
  });
  sim.belt.running = true;
  wh.run(() => first.state === 'onBelt', 150);
  assert.equal(first.state, 'onBelt');
  assert.ok(carton.releasedAt > first.assembledAt);
  assert.equal(first.shippedAt, -1);
  assert.equal(sim.measurements.report().total.shipped, 0);
  assert.equal(sim.measurements.report().recentShipments.length, 0);

  sim.belt.running = false;
  const before = sim.measurements.report().unshipped;
  for (let i = 0; i < 10; i++) wh.step();
  assert.equal(first.state, 'onBelt');
  const held = sim.measurements.report();
  assert.equal(held.unshipped.count, before.count);
  assert.equal(held.unshipped.oldest, before.oldest! + 10);
  assert.equal(held.total.shipped, 0);
  assert.equal(held.total.meanShippingTicks, null);

  sim.belt.running = true;
  wh.run(world => world.stats.ordersShipped === 2, 200);
  assert.equal(sim.stats.ordersShipped, 2);
  const after = sim.measurements.report();
  assert.deepEqual(after.unshipped, noAges);
  assert.equal(after.total.shipped, 2);
  assert.equal(after.total.physicalTripsCreated, sim.stats.tripsCreated);
  assert.equal(after.total.physicalTripsCompleted, sim.stats.tripsDone);
  assert.equal(after.total.palletLifts, sim.journal.ordered().filter(event => event.kind === 'trip.grabbed').length);
  assert.equal(after.total.meanShippingTicks, sim.stats.orderAgeSum / 2);
  assert.equal(after.total.p95ShippingTicks, sim.stats.orderAgeMax);
  assert.equal(after.recentShipments.length, 2);
  assert.deepEqual(after.recentShipments.find(event => event.orderId === first.id), {
    orderId: first.id, boxId: carton.id, createdAt: first.createdAt, assembledAt: first.assembledAt, releasedAt: carton.releasedAt,
    shippedAt: first.shippedAt, shippingTicks: first.shippedAt - first.createdAt,
  });
  assert.ok(after.total.meanShippingTicks! > after.total.meanAssemblyTicks!);
  assert.equal(sim.journal.summary().filter(event => event.kind === 'box.shipped').length, 2);

  for (let i = 0; i < 450; i++) wh.step();
  assert.equal(sim.orders.size, 0, 'shipment metrics persist when orders and cartons are pruned');
  const pruned = sim.measurements.report();
  assert.equal(pruned.total.meanShippingTicks, after.total.meanShippingTicks);
  assert.equal(pruned.window.meanShippingTicks, null);
  assert.deepEqual(pruned.recentShipments, after.recentShipments);

  sim.reset();
  assert.equal(sim.measurements.report().total.meanShippingTicks, null);
  assert.deepEqual(sim.measurements.report().recentShipments, []);
  assert.deepEqual(sim.measurements.report().unshipped, noAges);
}

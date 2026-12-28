import assert from 'node:assert/strict';
import { DEFAULT_INBOUND, InboundBuffer, Supply, validateInbound } from '../../src/sim/inbound.ts';
import { OrderGenerator } from '../../src/sim/orders.ts';
import { mulberry32 } from '../../src/sim/rng.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { seededStock } from '../../src/sim/presets.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

// Disjoint baskets with very different raw weights. The midpoint should be
// half A, half B. A second change starts at that mix and the current rate.
const stream = (sku: number, orderRate: number) => ({
  demandPreset: 'weighted' as const, orderRate, demandWeights: Array.from({ length: 8 }, (_, i) => i === sku ? 2 ** (sku * 8) : 0),
});
const generator = new OrderGenerator(releaseConfig(8, stream(0, 200)), mulberry32(7));
const samples = (tick: number) => {
  const counts = [0, 0, 0];
  for (let i = 0; i < 2000; i++) counts[generator.next(tick)[0].product]++;
  return counts;
};
generator.configure(stream(1, 400), 10, 100);
assert.deepEqual(samples(10), [2000, 0, 0]);
assert.ok(Math.abs(samples(60)[0] - 1000) < 90);
assert.equal(generator.currentRate(60), 300);
assert.equal(generator.configure(stream(1, 400), 60, 100), false);
assert.equal(generator.transition(60)?.end, 110, 'reapplying the target must not restart the ramp');
generator.configure(stream(2, 100), 60, 200);
assert.equal(generator.currentRate(60), 300);
assert.equal(generator.currentRate(160), 200);
const half = samples(160);
assert.ok(Math.abs(half[0] - 500) < 90 && Math.abs(half[1] - 500) < 90 && Math.abs(half[2] - 1000) < 90);
assert.throws(() => generator.configure(stream(1, 200), 160, -1));
assert.deepEqual(generator.transition(160), { start: 60, end: 260 });
assert.deepEqual(samples(260), [0, 0, 2000]);
assert.equal(generator.transition(260), undefined);
generator.configure(stream(0, 500), 270, 0);
assert.equal(generator.currentRate(270), 500);
assert.deepEqual(samples(270), [2000, 0, 0]);
generator.configure({ ...stream(0, 500), demandPreset: 'manual' }, 300, 200);
assert.equal(generator.transition(300), undefined);
assert.equal(generator.currentRate(300), 0);

// Equal consumption should not empty all products together. Test the purchasing
// policy independently of movement, with a continuously available putaway crew.
function scheduled(targetFill: number) {
  const config = releaseConfig(8, { productCount: 8, orderRate: 200, inbound: { ...DEFAULT_INBOUND, targetFill } });
  const orders: { product: number; units: number; ordered: number }[] = [];
  const supply = new Supply(config, Array(8).fill(960), Array(8).fill(1), (kind, b) => {
    if (kind === 'ordered') orders.push({ ...b });
  });
  for (let tick = 0; tick <= 9000; tick += 25) {
    supply.review(tick, Array(8).fill(tick / 5));
    for (let i = supply.nextProduct(); i !== undefined; i = supply.nextProduct()) {
      supply.buffer.claim(i);
      supply.buffer.load(i, tick);
    }
    for (const received of supply.buffer.received) assert.ok(960 + received > tick / 5, 'synchronized stockout');
  }
  const last = Array(8).fill(-Infinity);
  for (const order of orders) {
    assert.equal(order.units % 12, 0);
    assert.ok(order.ordered - last[order.product] >= DEFAULT_INBOUND.interval);
    last[order.product] = order.ordered;
  }
  assert.equal(new Set(orders.slice(0, 8).map(b => b.ordered)).size, 8);
  return orders[0].ordered;
}
assert.ok(scheduled(80) < scheduled(65), 'higher target should advance the first delivery');
assert.equal(validateInbound({ capacity: 1200, interval: 1000, leadTicks: 100 }).targetFill, 80);
for (const targetFill of [0, 101, NaN, 12.5]) assert.throws(() => validateInbound({ ...DEFAULT_INBOUND, targetFill }));

// A switch to uniform demand can trigger a wave of deliveries for
// formerly cold SKUs. Reservations and arrived units share one limit.
const wave = new InboundBuffer(DEFAULT_INBOUND, 32);
for (let product = 0; product < 25; product++) assert.ok(wave.order(product, 240, 0));
assert.equal(wave.free, 0);
assert.equal(wave.report().reserved, 6000);
assert.equal(wave.waitingForSpace, false);
assert.ok(wave.order(25, 12, 1));
assert.equal(wave.waitingForSpace, true);
wave.advance(DEFAULT_INBOUND.leadTicks);
assert.equal(wave.report().used, 6000);
assert.equal(wave.available(25), 0);
wave.claim(0);
assert.equal(wave.waitingForSpace, true);
wave.load(0, 205);
assert.equal(wave.report().batches[0].due, 205 + DEFAULT_INBOUND.leadTicks);
assert.equal(wave.canOrder(0, DEFAULT_INBOUND.interval - 1), false);

// An order fitting the last 1200 free units does not need an empty buffer.
const compact = { ...DEFAULT_INBOUND, capacity: 3000 };
const s = new InboundBuffer(compact, 4);
assert.equal(s.free, 3000);
assert.ok(s.order(0, 1800, 0));
s.advance(200);
assert.equal(s.available(0), 1800);
assert.ok(s.order(1, 1200, 201));
assert.equal(s.free, 0);
assert.equal(s.report().used, 1800);
assert.equal(s.report().reserved, 1200);
assert.equal(s.report().batches[0].due, 401);
assert.ok(s.order(2, 24, 202));
assert.equal(s.report().batches[1].due, null);
assert.equal(s.onOrder, 1224, 'waiting shipments and in-transit shipments both count');
s.advance(400);
assert.equal(s.available(1), 0);
s.advance(401);
assert.equal(s.available(1), 1200);
assert.equal(s.report().used, 3000);
// Assignment does not release stock. A partial release cannot start the clock.
s.claim(0);
s.claim(0);
assert.equal(s.free, 0);
s.load(0, 410);
assert.equal(s.free, 12);
assert.equal(s.report().batches[0].due, null);
s.load(0, 500);
assert.equal(s.report().batches[0].due, 700);
assert.equal(s.free, 0);
s.advance(699);
assert.equal(s.available(2), 0);
s.advance(700);
assert.equal(s.available(2), 24);
assert.equal(s.order(0, 12, 3249), false);
assert.ok(s.order(0, 12, 3250));
assert.equal(s.report().batches[0].due, null);
assert.throws(() => s.order(3, 3001, 3250));
assert.deepEqual(s.check([24, 0, 0, 0]), []);
const tight = new InboundBuffer(compact, 2);
tight.order(0, 1812, 0);
tight.advance(200);
tight.order(1, 1200, 201);
tight.advance(1900);
assert.equal(tight.waitingForSpace, true);
assert.equal(tight.report().batches[0].due, null);
tight.claim(0);
tight.load(0, 1911);
assert.equal(tight.waitingForSpace, false, 'reserved space starts the lead time and ends the extra putaway shift');
assert.equal(tight.report().batches[0].due, 2111);
tight.advance(2110);
assert.equal(tight.available(1), 0);
tight.advance(2111);
assert.equal(tight.available(1), 1200);
assert.equal(tight.report().used, 3000);
const instant = new InboundBuffer({ ...DEFAULT_INBOUND, leadTicks: 0 }, 1);
assert.ok(instant.order(0, 12, 12));
assert.equal(instant.available(0), 12);

// With no inbound stock the first robot must finish the trip empty.
// A later batch can reuse that same pallet for another product.
const defaults = releaseConfig(8, { seed: 7, demandPreset: 'manual', orderRate: 0,
  storagePolicy: 'nearest', inbound: { ...DEFAULT_INBOUND, capacity: 12, leadTicks: 9 } });
// The dispatcher orders a whole pallet for unmet demand and accounts for the
// receipt even if the goods are still in the buffer at the next review.
const zero = Array(defaults.productCount).fill(0);
const buyer = new Supply(defaults, zero, zero, () => {});
const demand = zero.slice();
demand[2] = 2;
buyer.review(0, demand);
assert.deepEqual(buyer.buffer.report().batches, [{ product: 2, units: 12, ordered: 0, due: 9 }]);
buyer.review(9, demand);
assert.equal(buyer.nextProduct(), 2);
buyer.review(3250, demand);
assert.deepEqual(buyer.buffer.report().batches, []);
const stock = seededStock(defaults.storageCells, 7, .85).map(p => ({ ...p, remaining: 1 }));
// A missing item must not occupy every station. Two same-tick orders
// compete for the last four units of B. Only one can claim them.
const limited = new Simulator({ ...defaults, initialPallets: stock.slice(0, 8).map((p, i) =>
  ({ ...p, remaining: i === 1 ? 4 : i === 2 ? 12 : 1 })) });
limited.beforeMovement([0, 0, 1, 1, 2].map(product => ({ type: 'order', lines: [{ product, quantity: 4 }] })));
limited.afterMovement(new ReleaseMover().step(limited));
assert.deepEqual([...limited.orders.values()].map(o => o.state), ['queued', 'queued', 'assigned', 'queued', 'assigned']);
assert.equal(limited.stats.ordersWaitingStock, 3);
assert.equal(limited.stations.filter(s => s.state !== 'idle').length, 2);
assert.deepEqual(checkInvariants(limited), []);

// Reforecast without rewriting the ledger, consuming the arrival RNG, or
// resetting the physical state. The live preset uses one supply interval.
const changing = new Simulator(releaseConfig(8, { ...stream(0, 200), inbound: DEFAULT_INBOUND }));
const pending = changing.supply!.buffer;
pending.order(3, 120, 0);
const previous = pending.report();
const opening = changing.inventoryByProduct();
changing.setDemand(stream(1, 400));
assert.deepEqual(changing.demandState().transition, { start: 0, end: DEFAULT_INBOUND.interval });
assert.deepEqual(pending.report(), previous);
assert.deepEqual(changing.inventoryByProduct(), opening);
assert.equal(pending.canOrder(3, 1), false);
changing.beforeMovement([{ type: 'order', lines: [{ product: 0, quantity: 1 }] }]);
assert.ok(pending.report().batches.some(b => b.product === 1), 'order ahead for the newly popular product');
assert.equal(changing.exportInputTrace()[0].source, 'manual');

const sim = new Simulator({ ...defaults, initialPallets: stock });
const mover = new ReleaseMover();
const startStock = sim.operations.report(sim).now;
assert.equal(startStock.stockCapacity, 12 * stock.length);
assert.equal(startStock.stockFill, 1 / 12);
assert.equal(startStock.stockTarget, .8);
assert.equal(startStock.storedUnits, stock.length);
const run = () => {
  sim.beforeMovement(sim.tick ? [] : [{ type: 'order', lines: [{ product: 0, quantity: 1 }] }]);
  sim.afterMovement(mover.step(sim));
  assert.deepEqual(checkInvariants(sim), []);
  assert.equal(sim.journal.firstError, null);
};
while (sim.tick < 180 && !sim.stats.tripsDone) run();
const empty = sim.pallets.find(p => !p.remaining)!;
assert.equal(empty.state, 'parked');
assert.equal(empty.product, 0);
assert.equal(sim.stats.reloads, 0);
const buffer = sim.supply!.buffer;
const start = sim.tick;
assert.ok(buffer.order(1, 12, start));
assert.ok(buffer.order(2, 12, start));
while (sim.tick < start + 9) run();
assert.equal(sim.stats.tripsCreated, 1);
run();
assert.equal(sim.stats.tripsCreated, 2);
assert.equal(buffer.report().held[1], 12);
assert.equal(sim.operations.report(sim).now.stockUnits, stock.length - 1, 'inbound claims are not pallet stock');
assert.equal(buffer.report().used, 12);
assert.equal(buffer.report().batches[0].due, null);
while (sim.tick < start + 260 && !sim.stats.reloads) run();
assert.equal(sim.stats.reloads, 1);
assert.equal(empty.product, 1);
assert.equal(empty.remaining, 12);
assert.equal(sim.operations.report(sim).now.stockUnits, stock.length + 11);
assert.equal(sim.operations.report(sim).now.storedUnits, stock.length - 1);
assert.equal(buffer.report().batches[0].due, sim.tick - 1 + 9);
while (sim.tick < start + 300 && sim.stats.tripsDone < 2) run();
assert.equal(empty.state, 'parked');
assert.equal(sim.stats.tripsDone, 2);
assert.equal(sim.stats.ordersShipped, 1);
// The next batch tops up a matching one-unit pallet without losing the final unit.
while (sim.tick < start + 400 && sim.stats.reloads < 2) run();
assert.equal(sim.inventoryByProduct()[2].reloaded, 11);
assert.equal(buffer.report().held[2], 0);
assert.equal(buffer.available(2), 1);
sim.reset();
assert.equal(sim.supply!.buffer.free, 12);
assert.deepEqual(sim.supply!.buffer.report().batches, []);
assert.equal(sim.pallets[empty.id].product, 0);
assert.deepEqual(checkInvariants(sim), []);
// Split one batch between two parked pallets, without mixing products. A
// waiting batch starts its lead time only once both actual loads have completed.
const partial = new Simulator({ ...defaults, initialPallets: [
  ...stock.slice(0, 8).map((p, i) => ({ ...p, product: i, remaining: i === 0 ? 2 : 12 })),
  { ...stock[8], product: 0, remaining: 10 },
] });
const arrivals = partial.supply!.buffer;
arrivals.order(0, 12, 0);
arrivals.order(1, 12, 0);
const partialMover = new ReleaseMover();
const step = () => {
  partial.beforeMovement();
  partial.afterMovement(partialMover.step(partial));
  assert.deepEqual(checkInvariants(partial), []);
};
while (partial.tick < 10) step();
const claims = [...partial.trips.values()].filter(t => t.refillProduct !== undefined);
assert.deepEqual(claims.map(t => t.refillUnits!).sort((a, b) => a - b), [2, 10]);
assert.ok(claims.every(t => t.restock && partial.pallets[t.palletId].product === 0));
assert.equal(arrivals.report().held[0], 12);
assert.equal(arrivals.available(0), 0);
assert.throws(() => arrivals.claim(0, 1), /Insufficient/);
assert.throws(() => arrivals.load(0, 10, 0), /quantity/);
assert.throws(() => arrivals.claim(0, 13), /quantity/);
while (partial.tick < 250 && partial.stats.reloads < 2) {
  assert.equal(arrivals.report().batches[0].due, null);
  step();
  const added = partial.inventoryByProduct()[0].reloaded;
  assert.equal(arrivals.report().used, 12 - added);
  assert.equal(arrivals.report().held[0], 12 - added);
}
assert.equal(partial.stats.reloads, 2);
assert.equal(partial.inventoryByProduct()[0].onPallets, 24);
assert.equal(arrivals.report().batches[0].due, partial.tick - 1 + 9);
assert.ok(partial.pallets.every(p => p.remaining === 12));

// The final visit leaves two units. The carrier can top up immediately on
// the return leg. The original stock stays on board throughout the dwell.
const returning = new Simulator({ ...defaults,
  initialPallets: stock.slice(0, 8).map((p, i) => ({ ...p, product: i, remaining: i === 0 ? 4 : 12 })) });
const returnMover = new ReleaseMover();
const delivery = returning.supply!.buffer;
delivery.order(0, 12, 0);
let committed = false;
while (returning.tick < 400 && !returning.stats.reloads) {
  returning.beforeMovement(returning.tick ? [] : [{ type: 'order', lines: [{ product: 0, quantity: 2 }] }]);
  returning.afterMovement(returnMover.step(returning));
  assert.deepEqual(checkInvariants(returning), []);
  const trip = returning.trips.get(0);
  if (trip?.refillProduct !== undefined) {
    assert.ok(!trip.restock && trip.visits.every(v => v.state === 'done'));
    assert.equal(trip.refillUnits, 10);
    assert.equal(returning.pallets[trip.palletId].remaining, 2);
    assert.equal(delivery.report().used, 12);
    assert.equal(delivery.report().held[0], 10);
    committed = true;
  }
}
assert.ok(committed);
assert.equal(returning.stats.reloads, 1);
assert.equal(returning.stats.tripsCreated, 1);
assert.equal(returning.inventoryByProduct()[0].reloaded, 10);
assert.equal(returning.inventoryByProduct()[0].onPallets, 12);
assert.equal(delivery.available(0), 2);
// A failure transfers the trip, including its existing inbound claim. A
// different product cannot be poured onto the two remaining units.
const interrupted = new Simulator({ ...defaults, inbound: { ...defaults.inbound!, leadTicks: 0, capacity: 24 },
  initialPallets: stock.slice(0, 8).map((p, i) => ({ ...p, product: i, remaining: i === 0 ? 2 : 12 })) });
const next = new ReleaseMover();
const incoming = interrupted.supply!.buffer;
incoming.order(1, 12, 0);
interrupted.beforeMovement();
interrupted.afterMovement(next.step(interrupted));
assert.equal(interrupted.stats.tripsCreated, 0);
incoming.order(0, 12, interrupted.tick);
let failed = -1;
while (interrupted.tick < 400 && !interrupted.stats.reloads) {
  const task = interrupted.trips.get(0);
  if (failed < 0 && task?.stage === 'toReload') {
    failed = task.robotId;
    assert.ok(interrupted.recovery.request(interrupted, failed));
  }
  interrupted.beforeMovement();
  interrupted.afterMovement(next.step(interrupted));
  assert.deepEqual(checkInvariants(interrupted), []);
  if (!interrupted.stats.reloads) assert.equal(incoming.report().held[0], 10);
}
assert.ok(failed >= 0);
assert.equal(interrupted.trips.get(0)?.reassignedFrom, failed);
assert.equal(interrupted.stats.reloads, 1);
assert.equal(interrupted.stats.tripsCreated, 1);
assert.equal(incoming.report().used, 14);
assert.equal(incoming.available(0), 2);
assert.equal(incoming.available(1), 12);
assert.equal(interrupted.pallets[0].product, 0);
assert.equal(interrupted.pallets[0].remaining, 12);
console.log('PASS shared buffer, SKU cooldown, exact loads, parked and return top-ups, handoff, reset');

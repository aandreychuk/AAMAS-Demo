/** Stage 03. The host supplies the same production WASM + BFS harness as S01–S11. */
import assert from 'node:assert/strict';
import { parseOrderLines, parseOrderText } from '../../src/sim/arrivals.ts';
import { demandWeights, OrderGenerator, ORDER_LIMITS } from '../../src/sim/orders.ts';
import { mulberry32 } from '../../src/sim/rng.ts';
import { SimStore } from '../../src/sim/store.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { DemandSettings, SimCommand, SimConfig, TimedOrder } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

type Factory = (robots: number, settings?: SimSettings) => SimConfig;
const manual: SimCommand = { type: 'order-with-code', lines: [{ code: 'A', quantity: 1 }] };
const weights: DemandSettings = { demandPreset: 'weighted', orderRate: 1000, demandWeights: [0, 0, 1] };

function validate(config: SimConfig): void {
  const full = parseOrderText('A×3 B4 c:4 D4 E2 A', ORDER_LIMITS);
  assert.ok(full.ok);
  assert.deepEqual(full.lines.map(line => line.quantity), [4, 4, 4, 4, 2]);
  assert.deepEqual(parseOrderLines(full.lines, config), full);
  const unsorted = parseOrderText('H A H', ORDER_LIMITS);
  assert.ok(unsorted.ok);
  assert.deepEqual(unsorted.lines, [{ product: 7, quantity: 2 }, { product: 0, quantity: 1 }]);
  for (const text of ['', 'A0', 'A3 A2', 'A4 B4 C4 D4 E3', 'A B C D E F', 'Z1', 'B1.5', 'A-1', 'A2 junk']) {
    assert.equal(parseOrderText(text, ORDER_LIMITS).ok, false, 'accepted ' + text);
  }
  for (const data of [null, {}, [], [null], [{ code: 'A', quantity: '2' }], [{ code: 'I', quantity: 1 }],
    [{ code: 'A', product: 1, quantity: 1 }], [{ product: 1.1, quantity: 1 }], [{ product: 1, quantity: NaN }],
    [{ product: 0, quantity: 1 }, { code: 'A', quantity: 4 }]]) {
    assert.equal(parseOrderLines(data, config).ok, false, 'accepted invalid row');
  }
  // Shared normalization must not silently shorten an oversized generated order.
  const generator = new OrderGenerator({ ...config, orderMinLines: 5 }, () => 0.99999);
  const rows = generator.next(0);
  assert.equal(rows.length, 5);
  assert.ok(parseOrderLines(rows, config).ok);
}

function presets(config: SimConfig): void {
  const hot = demandWeights('bestseller', [], 8);
  assert.ok(hot[0] > hot[1] && hot[1] === hot[7]);
  assert.deepEqual(demandWeights('uniform', [], 8), Array(8).fill(1));
  assert.deepEqual(demandWeights('pareto', [], 8), [35, 20, 15, 10, 8, 6, 4, 2]);
  const generator = new OrderGenerator({ ...config, orderRate: 1000, demandPreset: 'switch', demandSwitchTick: 5000 }, mulberry32(7));
  const units = [Array<number>(8).fill(0), Array<number>(8).fill(0)];
  for (let t = 0; t < 10000; t++) {
    assert.equal(generator.arrivals(), 1);
    const lines = generator.next(t);
    assert.ok(parseOrderLines(lines, config).ok);
    for (const line of lines) units[Number(t >= 5000)][line.product] += line.quantity;
  }
  assert.equal(generator.weightsAt(4999)[0], generator.weightsAt(5000)[1]);
  assert.ok(units[0][0] > units[0][1] && units[1][1] > units[1][0]);
  for (const settings of [{ ...weights, demandWeights: [0, 0, 0] }, { ...weights, demandPreset: 'manual' as const }]) {
    generator.configure(settings);
    assert.equal(generator.arrivals(), 0);
    assert.deepEqual(generator.next(0), []);
  }
  generator.configure(weights);
  for (const bad of [{ orderRate: NaN }, { orderRate: -1 }, { demandSwitchTick: 1.5 }, { demandWeights: [-2] }]) {
    assert.throws(() => generator.configure({ ...weights, ...bad }));
    assert.equal(generator.arrivals(), 1);
    assert.deepEqual(generator.next(0).map(line => line.product), [2], 'partial settings change');
  }
}

export function verifyDemand(Warehouse: typeof ScriptedWarehouse, bigConfig: Factory): void {
  const config = bigConfig(12);
  validate(config);
  presets(config);
  for (const row of [
    { tick: -1, lines: manual.lines }, { tick: 2.5, lines: manual.lines }, { tick: 1, lines: [] },
    { tick: 3, lines: [{ code: 'A', quantity: 2 }, { code: 'A', quantity: 3 }] },
    { tick: 5, lines: [{ code: 'F', quantity: 4 }, { code: 'H', quantity: 4 }, { code: 'A', quantity: 4 },
      { code: 'B', quantity: 4 }, { code: 'D', quantity: 3 }] },
  ]) assert.throws(() => new Warehouse({ ...config, inputTrace: [{ tick: 0, lines: manual.lines }, row] }), /Order 2/);

  const scheduled = new Warehouse(config);
  const first = scheduled.sim;
  first.scheduleOrder(2, [{ product: 2, quantity: 2 }]);
  first.scheduleOrder(2, [{ product: 7, quantity: 1 }]);
  scheduled.step();
  scheduled.step();
  assert.equal(first.stats.ordersCreated, 0);
  assert.equal(first.orders.size, 0);
  assert.deepEqual(first.exportInputTrace(), []);
  scheduled.step([manual]);
  assert.deepEqual(first.exportInputTrace().map(e => [e.tick, e.source]), [[2, 'manual'], [2, 'scheduled'], [2, 'scheduled']]);
  assert.deepEqual(first.demandState().units, [1, 0, 2, 0, 0, 0, 0, 1]);
  assert.throws(() => first.scheduleOrder(2, [{ product: 2, quantity: 2 }]), /past/);
  const original = first.exportInputTrace();
  first.setDemand(weights);
  scheduled.step();
  assert.equal(first.stats.ordersCreated, 4);
  assert.deepEqual(first.exportInputTrace().slice(0, 3), original);
  assert.ok(first.demandState().units[2] > 2);
  first.scheduleOrder(1 + first.tick, [{ product: 2, quantity: 2 }]);
  first.reset();
  scheduled.step();
  scheduled.step();
  assert.deepEqual(first.exportInputTrace(), []);
  assert.equal(first.demandState().orders, 0);

  const live = new Warehouse({ ...config, orderRate: 90 });
  const slow = new Warehouse({ ...config, storagePolicy: 'nearest', orderRate: 90, pickTicks: 30 });
  for (const robot of slow.sim.robots) slow.delay(robot.id, 100);
  for (let t = 0; t < 160; t++) {
    const commands = t === 7 || t === 30 ? [manual] : [];
    live.step(commands);
    // Different dispatch/model sampling and service cannot affect the exogenous input.
    slow.sim.dispatchRandom();
    slow.sim.policyRandom();
    slow.sim.policyRandom();
    slow.step(commands);
  }
  const trace = live.sim.exportInputTrace();
  assert.ok(trace.length > 2);
  assert.deepEqual(trace.filter(e => e.source === 'manual').map(e => e.tick), [7, 30]);
  assert.deepEqual(slow.sim.exportInputTrace(), trace);
  assert.notDeepEqual(live.sim.robots.map(r => r.cell), slow.sim.robots.map(r => r.cell));
  const inputTrace: TimedOrder[] = JSON.parse(JSON.stringify(trace));
  const replay = new Warehouse({ ...config, storagePolicy: 'nearest', seed: 9, orderRate: 1000, inputTrace });
  const store = new SimStore();
  assert.ok(store.apply(replay.sim.snapshot()));
  assert.throws(() => replay.sim.setDemand(weights), /replay/);
  for (let t = 0; t < 160; t++) {
    const results = replay.step(t === 7 ? [manual] : []);
    if (t === 7) assert.equal(results[0].ok, false);
    assert.ok(store.apply(replay.sim.collectDelta()));
    assert.deepEqual(store.demand, replay.sim.demandState());
  }
  assert.deepEqual(replay.sim.exportInputTrace(), trace);
  assert.deepEqual(store.demand?.units, live.sim.demandState().units);
  // Mutating an exported value must not mutate the accepted trace or live orders.
  const mutable = replay.sim.exportInputTrace() as unknown as Array<{ lines: Array<{ quantity: number }> }>;
  mutable[0].lines[0].quantity = 55;
  assert.deepEqual(replay.sim.exportInputTrace(), trace);
  const empty = new Warehouse({ ...config, orderRate: 1000, inputTrace: [] });
  empty.step();
  assert.deepEqual(empty.sim.exportInputTrace(), []);

  const once = new Warehouse(config);
  once.step([manual]);
  once.run(s => s.stats.ordersShipped === 1, 900);
  const { sim } = once;
  const order = sim.orders.get(0)!;
  const box = sim.boxes.get(order.boxId)!;
  assert.equal(sim.stats.ordersCreated, 1);
  assert.equal(sim.stats.ordersShipped, 1);
  const kinds = ['order.created', 'order.assigned', 'box.closed', 'box.released', 'box.shipped'];
  const events = sim.journal.ordered().filter(event => kinds.includes(event.kind));
  assert.deepEqual(events.map(event => event.kind), kinds);
  assert.equal(events[0].data?.orderId, 0);
  assert.equal(events[0].tick, order.createdAt);
  assert.equal(events[1].tick, order.assignedAt);
  assert.equal(events[2].tick, order.assembledAt);
  assert.equal(box.closedAt, order.assembledAt);
  assert.ok(order.assembledAt < events[3].tick && events[3].tick < order.shippedAt);
  assert.equal(events[4].tick, order.shippedAt);
  once.run(s => !s.orders.has(0), 500);
  assert.equal(sim.orders.size, 0);
  assert.equal(sim.exportInputTrace().length, 1);
  assert.equal(sim.demandState().units[0], 1);
  console.log('  identical arrivals with two strategies and replay:', trace.length, 'in 160 ticks; zero-rate manual shipped once');
}

/** Stage 06. Geometry/throughput stress plus end-to-end orders on production WASM. */
import assert from 'node:assert/strict';
import {
  Belt, minimumStationCycle, ORDER_BOX_DEPTH, ORDER_CELL_SIZE, WAREHOUSE_TICK_RATE,
} from '../../src/sim/belt.ts';
import { Simulator } from '../../src/sim/world.ts';
import type { Box, SimConfig, SimCommand } from '../../src/sim/types.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { ScriptedWarehouse } from './run.ts';

type Factory = (robots: number, settings?: SimSettings) => SimConfig;
const EPS = 1e-8;

function closedBox(id: number, stationId: number, tick: number): Box {
  return {
    id, orderId: id, stationId, items: [stationId % 8], state: 'releasing',
    beltSlot: -1, beltZ: -1, createdAt: tick, closedAt: tick, releasedAt: -1, shippedAt: -1, revision: 0,
  };
}

function geometry(config: SimConfig): void {
  for (const [pitch, speed, end] of [[config.beltPitch, config.beltSpeed, config.beltEndZ], [1.5, 0.25, 31.5], [1.2, 0.7, 29.7]]) {
    const belt = new Belt(0, end, pitch, speed);
    assert.ok(pitch * ORDER_CELL_SIZE > ORDER_BOX_DEPTH);
    for (let t = 0; t < 300; t++) {
      const positions = Array.from(belt.slotBox, (_, i) => belt.zAt(i, t)).sort((a, b) => a - b);
      for (let i = 1; i < positions.length; i++) assert.ok(Math.abs(positions[i] - positions[i-1] - pitch) < EPS);
      assert.ok(Math.abs(belt.loopLength - positions.at(-1)! + positions[0] - pitch) < EPS, 'pitch changed at wrap');
    }
  }
  assert.throws(() => new Belt(0, 6, 0.25, 1), /pitch/);
  assert.throws(() => new Belt(0, 6, 1, NaN), /speed/);
  assert.throws(() => new Belt(0, 6, 1, 0), /speed/);
  assert.throws(() => new Simulator({ ...config, beltEndZ: 10 }), /handoff range/);
  for (const key of ['boxFeedTicks', 'boxReleaseTicks', 'boxChangeTicks'] as const) {
    assert.throws(() => new Simulator({ ...config, [key]: 1.5 }), /positive integer/);
  }

  // Competing stations address a single position during the tick. The older
  // request must be assigned even when it is on a higher-ID downstream station.
  const belt = new Belt(0, 5, 1, 1);
  const old = closedBox(0, 7, 0);
  const recent = closedBox(1, 0, 1);
  const boxes = [old, recent];
  belt.advance(id => boxes[id]);
  assert.deepEqual(belt.loadReady([{ z: 1.1, box: recent }, { z: 1.9, box: old }], 2), [old]);
  assert.equal(old.beltZ, 2, 'new box published a stale position for its first frame');
  assert.equal(recent.beltSlot, -1, 'one moving slot was assigned twice');
  assert.equal(old.releasedAt, 2);
  belt.running = false;
  assert.deepEqual(belt.advance(id => boxes[id]), []);
  assert.deepEqual(belt.loadReady([{ z: 1.1, box: recent }], 3), []);
  assert.equal(belt.beltTick, 1);
  assert.equal(old.beltZ, 2);
  belt.running = true;
  belt.advance(id => boxes[id]);
  assert.deepEqual(belt.loadReady([{ z: 1.1, box: recent }], 4), [recent]);
  assert.ok(old.beltZ > recent.beltZ);
  belt.reset();
  assert.ok(belt.slotBox.every(id => id === -1));
  assert.equal(belt.beltTick, 0);
  assert.equal(belt.running, true);
}

function stress(config: SimConfig, staggered: boolean): void {
  const belt = new Belt(config.beltStartZ, config.beltEndZ, config.beltPitch, config.beltSpeed);
  const cycle = minimumStationCycle(config);
  const stations = config.stationCells.map(cell => Math.floor(cell / config.width));
  assert.equal(stations.length, 31, 'update the measured throughput bound for the new layout');
  assert.equal(cycle, 18, 'update the measured throughput bound for the new timings');
  const throughput = stations.length / cycle;
  const capacity = belt.stepCells / belt.pitch;
  assert.ok(capacity >= throughput * 1.15);
  const rounds = 80;
  const live = new Map<number, Box>();
  const pending: Array<{ z: number; box: Box }> = [];
  const released = new Set<number>();
  const shipped = new Set<number>();
  const waits = new Array<number>(stations.length).fill(0);
  const count = new Array<number>(stations.length).fill(0);
  const saturated = rounds * cycle;
  let peakLoad = 0;
  let peakExit = 0;
  for (let t = 0; t < saturated + 2 * cycle + 2 * belt.slotCount; t++) {
    for (let i = 0; i < stations.length; i++) {
      if (t >= saturated || t % cycle !== (staggered ? (i * 17) % cycle : 0)) continue;
      const id = Math.floor(t / cycle) * stations.length + i;
      const box = closedBox(id, i, t);
      live.set(id, box);
      pending.push({ z: stations[i], box });
    }
    const exited = belt.advance(id => live.get(id));
    peakExit = Math.max(peakExit, exited.length);
    assert.ok(exited.length <= Math.ceil(capacity), 'too many boxes passed the physical exit in one tick');
    for (const id of exited) {
      assert.ok(released.has(id) && !shipped.has(id));
      shipped.add(id);
      live.delete(id);
    }
    const loaded = belt.loadReady(pending, t);
    peakLoad = Math.max(peakLoad, loaded.length);
    for (const box of loaded) {
      assert.ok(!released.has(box.id));
      released.add(box.id);
      count[box.stationId]++;
      waits[box.stationId] = Math.max(waits[box.stationId], box.releasedAt - box.closedAt);
      pending.splice(pending.findIndex(entry => entry.box === box), 1);
    }
    const inTransit = Array.from(belt.slotBox).filter(id => id >= 0);
    assert.equal(new Set(inTransit).size, inTransit.length);
    const positions = inTransit.map(id => live.get(id)!.beltZ).sort((a, b) => a - b);
    for (let i = 1; i < positions.length; i++) assert.ok(positions[i] - positions[i-1] >= belt.pitch - EPS);
    // Finite supply at the fastest theoretical station cycle, with adversarial phases.
    assert.ok(pending.every(({ box }) => t - box.closedAt < cycle), 'station starved for an entire minimum cycle');
  }
  assert.deepEqual(count, Array(stations.length).fill(rounds), 'a station lost its box');
  assert.equal(released.size, rounds * stations.length);
  assert.deepEqual(shipped, released);
  assert.equal(live.size, 0);
  assert.ok(belt.slotBox.every(id => id === -1));
  if (!staggered) assert.ok(peakLoad >= 2, 'not testing simultaneous handoffs');
  console.log('  belt-capacity ' + JSON.stringify({
    case: staggered ? 'staggered' : 'all ready together', stations: stations.length, cycle, input: rounds * stations.length,
    boxesPerTick: capacity, theoreticalInputPerTick: throughput, displayHz: WAREHOUSE_TICK_RATE,
    peakLoad, peakExit, maxWait: Math.max(...waits), farStationWait: waits[stations.indexOf(Math.max(...stations))],
  }));
}

export function stage06Checks(Warehouse: typeof ScriptedWarehouse, bigConfig: Factory): void {
  const config = bigConfig(32);
  geometry(config);
  stress(config, false);
  stress(config, true);

  const empty = new Warehouse(config);
  for (let tick = 0; tick < 1000; tick++) {
    empty.step();
    assert.equal(empty.sim.boxes.size, 0);
    assert.ok(empty.sim.belt.slotBox.every(id => id === -1));
  }
  assert.equal(empty.sim.stats.ordersShipped, 0);
  assert.ok(!empty.sim.journal.ordered().some(e => e.kind.startsWith('box.')));

  // Both ends of the real belt get boxes. Move goods through the actual MAPF/
  // storage/packing cycle, with the belt deliberately stopped to create a burst.
  const rows = config.stationCells;
  const stations = [rows[0], rows.at(-1)!, ...rows.slice(1, -1)];
  const wh = new Warehouse({ ...config, stationCells: stations });
  const { sim } = wh;
  const byProduct: SimCommand[] = Array.from('ABCDEFGH', code => ({ type: 'order-with-code', lines: [{ code, quantity: 1 }] }));
  sim.belt.running = false;
  wh.step(byProduct);
  wh.run(s => s.stats.ordersAssembled === byProduct.length && s.stations.filter(st => st.state === 'waitingWindow').length === byProduct.length, 1300);
  assert.equal(sim.stats.ordersAssembled, byProduct.length);
  assert.equal(sim.belt.beltTick, 0);
  assert.ok(sim.stations[0].boxId >= 0 && sim.stations[1].boxId >= 0);
  assert.ok([...sim.boxes.values()].every(box => box.releasedAt === -1 && box.items.length === 1));
  assert.equal(sim.stats.ordersShipped, 0);
  sim.belt.running = true;
  wh.step(); // Start transverse preparation.
  const remaining = sim.stations[0].countdown;
  assert.equal(remaining, sim.config.boxReleaseTicks);
  sim.belt.running = false;
  wh.step();
  assert.equal(sim.stations[0].countdown, remaining, 'transfer advanced while the belt was stopped');
  sim.belt.running = true;
  for (let i = 0; i < remaining; i++) wh.step();
  assert.ok([...sim.belt.slotBox].filter(id => id >= 0).length >= 2, 'only one box loaded from an available batch');
  const firstOnBelt = [...sim.boxes.values()].filter(box => box.state === 'onBelt');
  const frozen = firstOnBelt.map(box => [box.beltZ, box.releasedAt]);
  assert.ok(frozen.every(([, tick]) => tick === sim.tick - 1));
  sim.belt.running = false;
  for (let i = 0; i < 10; i++) wh.step();
  assert.equal(sim.stats.ordersShipped, 0);
  assert.equal(sim.belt.beltTick, 1 + remaining);
  assert.deepEqual(firstOnBelt.map(box => [box.beltZ, box.releasedAt]), frozen);
  sim.belt.running = true;
  wh.run(s => s.stats.ordersShipped === byProduct.length, 100);
  assert.equal(sim.stats.ordersShipped, byProduct.length);
  assert.equal(sim.stats.unitsShipped, byProduct.length);
  assert.ok(sim.belt.slotBox.every(id => id === -1));

  // Confirm one event per ID in each phase, no stale on-belt slot and a
  // different milestone for closure, transfer and exit on the world clock.
  for (const kind of ['box.closed', 'box.released', 'box.shipped']) {
    const events = sim.journal.ordered().filter(event => event.kind === kind);
    assert.equal(events.length, byProduct.length);
    assert.deepEqual(new Set(events.map(e => e.data?.orderId)), new Set(sim.orders.keys()));
    for (const event of events) {
      const box = sim.boxes.get(Number(event.data?.box))!;
      const tick = kind === 'box.closed' ? box.closedAt : kind === 'box.released' ? box.releasedAt : box.shippedAt;
      assert.equal(event.tick, tick);
    }
  }
  for (const order of sim.orders.values()) {
    const box = sim.boxes.get(order.boxId)!;
    assert.equal(box.closedAt, order.assembledAt);
    assert.ok(order.assembledAt < box.releasedAt && box.releasedAt < order.shippedAt);
    assert.equal(box.shippedAt, order.shippedAt);
    assert.equal(box.beltSlot, -1);
    assert.equal(box.beltZ, -1);
  }
  for (let i = 0; i < 50; i++) wh.step();
  assert.equal(sim.stats.ordersShipped, byProduct.length, 'belt wrap duplicated a shipment');
  console.log('  belt-flow no arrivals for 1000 ticks; shipped the same 8 closed IDs once; pause/resume at both ends');
}

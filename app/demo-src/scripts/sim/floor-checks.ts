import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createWarehouseMap } from '../../src/sim/layout.ts';
import { ReleaseMover } from './release-core.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { Simulator } from '../../src/sim/world.ts';
import { floorPreset, floorPresets } from '../../src/sim/floor-presets.ts';
import { decodePreset, presetSettings } from '../../src/sim/presets.ts';
import type { Box } from '../../src/sim/types.ts';
import { armPose, cargoCenter, cartonPose, packedItemSlot, palletItemSlot, type SceneSample } from '../../src/orders-visuals.ts';
import { Belt, ORDER_CELL_SIZE } from '../../src/sim/belt.ts';
import { banks, beltColumn, floorLayout, presetLayout, lanes, rowStorage,
  decodeFloor, type FloorSpec } from '../../src/sim/floor.ts';
import { asCustom, blankPlan, connectBelts, paintTile, resizePlan } from '../../src/sim/plan-draft.ts';
import { inspectPlan, stationTiles } from '../../src/sim/custom-floor.ts';
import { RoutedBelt } from '../../src/sim/routed-belt.ts';
import { DEFAULT_SIM_SETTINGS, warehouseConfig, warehouseStarts } from '../../src/sim/scenario.ts';

const plan = floorPreset('compact');
const template = floorLayout({ ...plan, floor: plan.floor! });
const base = { ...plan, floor: plan.floor! };
for (const invalid of [{ arms: [] }, { arms: [0] }, { arms: [5, 5] }, { arms: [plan.height - 1] },
  { inlets: [] }, { inlets: [plan.width + 4] }, { inlets: [(plan.height - 1) * plan.width] },
  { inlets: [plan.width - 1] }, { shipping: 'middle' }]) {
  assert.throws(() => decodePreset({ ...plan, floor: { ...base.floor, ...invalid } }));
}
for (const [w, h] of [[17, 20], [25, 11], [65, 20], [20, 49], [30.5, 15]]) {
  assert.throws(() => decodeFloor(w, h, base.floor));
}
for (const [width, height] of [[18, 12], [19, 13], [20, 14], [64, 48]]) {
  for (const shipping of ['left', 'right'] as const) {
    const spec: FloorSpec = { width, height, floor: { shipping, arms: [1, height - 2], inlets: [7, (height - 1) * width + 7] } };
    const p = { ...plan, ...spec, storage: rowStorage(spec) };
    const map = presetLayout(p, template);
    const settings = presetSettings(p);
    const starts = warehouseStarts(map, [], p.agents);
    const config = warehouseConfig(map, starts, settings);
    const sim = new Simulator(config);
    assert.equal(sim.config.beltEndZ > height - .5, true);
    assert.deepEqual(sim.snapshot().config.floor, spec.floor);
    assert.throws(() => new Simulator({ ...config, storageCells: [...p.storage, width + 7] }), /approach/);
    assert.throws(() => new Simulator({ ...config, storageCells: [...p.storage, lanes(width, shipping).belt] }), /storage/);
    if (width === 18) assert.throws(() => warehouseStarts(map, [], 1000), /room/);
    const mover = new ReleaseMover();
    sim.beforeMovement();
    sim.afterMovement(mover.step(sim));
    assert.deepEqual(checkInvariants(sim), []);
  }
}
const explicit = asCustom({ ...base, stock: [{ cell: 5, product: 3, remaining: 9 }] });
const larger = resizePlan(explicit, 36, 23);
assert.deepEqual(larger.stock, explicit.stock);
assert.deepEqual(resizePlan(larger, base.width, base.height).stock, explicit.stock);
for (let i = 0; i < 12; i++) for (let j = 0; j < 18; j++) {
  const arm = { phase: 'place' as const, product: 1, hand: 1, sourceSlot: i, targetSlot: j, unit: 0, units: 1, remaining: 2 };
  for (const [x, z] of [[-ORDER_CELL_SIZE, 0], [ORDER_CELL_SIZE, 0], [0, ORDER_CELL_SIZE], [0, -ORDER_CELL_SIZE]]) {
    const start = cargoCenter(armPose(arm, 0, DEFAULT_SIM_SETTINGS, x, z).grip);
    const end = cargoCenter(armPose({ ...arm, remaining: 1 }, 1, DEFAULT_SIM_SETTINGS, x, z).grip);
    assert.ok(Math.abs(start.x + x - palletItemSlot(i).x) < 1e-6);
    assert.ok(Math.abs(start.z + z - palletItemSlot(i).z) < 1e-6);
    assert.ok(Math.abs(end.x - x - packedItemSlot(j).x) < 1e-6);
    assert.ok(Math.abs(end.z - z - packedItemSlot(j).z) < 1e-6);
  }
}

// Every previous layout remains editable as individual tiles.
const legacy = JSON.parse(readFileSync(new URL('../../runtime/scenarios/warehouse-lifelong-44x33.layout.json', import.meta.url), 'utf8'));
const original = { width: legacy.width, height: legacy.height, stock: null,
  storage: legacy.pallets.map(({ x, y }: { x: number; y: number }) => y * legacy.width + x) };
const presets = (Object.keys(floorPresets) as Array<keyof typeof floorPresets>).map(floorPreset);
for (const p of [original, ...presets]) {
  const source = asCustom(p);
  inspectPlan(source);
  const map = presetLayout({ ...plan, ...source, storage: [...source.storage] }, template);
  createWarehouseMap(warehouseConfig(map, warehouseStarts(map, [], 32)));
}

const drawn = blankPlan(26, 18);
const cell = (x: number, y: number) => y * drawn.width + x;
paintTile(drawn, 'repair', cell(5,17), 'east');
paintTile(drawn, 'refill', cell(0,3), 'east');
paintTile(drawn, 'arm', cell(9,7), 'east');
paintTile(drawn, 'arm', cell(13,7), 'west');
paintTile(drawn, 'arm', cell(15,10), 'north');
paintTile(drawn, 'arm', cell(20,6), 'south');
assert.throws(() => inspectPlan(drawn), /gap/);
assert.throws(() => paintTile(drawn, 'wall', cell(7,7), 'west'), /approach/);
assert.throws(() => paintTile(drawn, 'rack', cell(10,7), 'west'), /Reserved/);
assert.throws(() => paintTile(drawn, 'refill', cell(5,6), 'west'), /perimeter/);
const auto = structuredClone(drawn);
connectBelts(auto);
inspectPlan(auto);
for (let y = 7; y < 12; y++) paintTile(drawn, 'belt', cell(11,y), 'north');
for (let x = 11; x < 26; x++) paintTile(drawn, 'belt', cell(x,12), 'east');
for (let y = 4; y >= 0; y--) paintTile(drawn, 'belt', cell(20,y), 'south');
paintTile(drawn, 'wall', cell(2,8), 'east');
for (const y of [2,4,14,15]) for (let x = 2; x <= 17; x++) paintTile(drawn, 'rack', cell(x,y), 'east');
inspectPlan(drawn);
const bad = structuredClone(drawn);
paintTile(bad, 'belt', cell(11,9), 'south');
assert.throws(() => inspectPlan(bad), /loop/);
assert.throws(() => decodeFloor(26,18,bad.floor), /loop/);
paintTile(bad, 'erase', cell(11,9), 'south');
assert.throws(() => inspectPlan(bad), /gap/);
paintTile(bad, 'erase', cell(10,7), 'south');
assert.equal(bad.floor.arms.length, 3);
const custom = decodePreset({ ...plan, ...drawn, storage: [...drawn.storage] });
const layout = presetLayout(custom, template);
const sim = new Simulator(warehouseConfig(layout, warehouseStarts(layout, [], custom.agents), presetSettings(custom)));
assert.ok(sim.belt instanceof RoutedBelt);
const partition = new Set(sim.config.walls);
for (let x = 0; x < drawn.width; x++) partition.add(cell(x,13));
const unfinished = { ...sim.config, walls: partition, storageCells: [], robotStarts: [cell(1,1)] };
assert.throws(() => createWarehouseMap(unfinished), /eight pallets/);
assert.throws(() => createWarehouseMap(unfinished, 'preview'), /disconnected/);
assert.deepEqual(sim.snapshot().config.floor, drawn.floor);
for (const arm of drawn.floor.arms) {
  const { dock, entry, tap } = stationTiles(drawn, arm);
  assert.equal(sim.map.serviceApproaches.get(dock), entry);
  assert.ok(sim.map.isWall(tap));
}
const mover = new ReleaseMover();
for (let i = 0; i < 500; i++) {
  sim.beforeMovement();
  sim.afterMovement(mover.step(sim));
  assert.deepEqual(checkInvariants(sim), []);
}
assert.ok(sim.stats.ordersShipped > 0);
console.log('Free plan', sim.stats.ordersShipped, 'shipped');

// Paired rows share one conveyor. Invalid imports must not cut off the cross aisle.
const central = floorPreset('central');
assert.ok(central.floor?.shipping === 'interior');
for (const bad of [{ left: [1] }, { beltX: 5 }, { beltX: 39 }, { left: [3, 3] }, { right: [32] },
  { left: [], right: [] }, { inlets: [32 * central.width + 21] }]) {
  assert.throws(() => decodePreset({ ...central, floor: { ...central.floor, ...bad } }));
}
for (const [width, height, beltX] of [[18, 12, 6], [22, 14, 15], [64, 48, 32]]) {
  for (const group of ['left', 'right', 'both']) {
    const rows = Array.from({ length: height - 3 }, (_, i) => i + 2);
    const spec: FloorSpec = { width, height, floor: { shipping: 'interior', beltX, inlets: [0, width - 1],
      left: group === 'right' ? [] : rows, right: group === 'left' ? [] : rows } };
    const p = { ...plan, ...spec, storage: rowStorage(spec) };
    const layout = presetLayout(p, template);
    const config = warehouseConfig(layout, warehouseStarts(layout, [], p.agents), presetSettings(p));
    const sim = new Simulator(config);
    assert.equal(config.beltStartZ, 2);
    assert.ok(!sim.map.isWall(width + beltX) && !sim.map.isStorage(width + beltX));
    assert.equal(sim.stations.length, rows.length * (group === 'both' ? 2 : 1));
    for (const station of sim.stations) {
      const x = station.cell % width;
      const side = Math.sign(x - beltX);
      assert.equal(config.serviceApproaches!.get(station.cell), station.cell + side);
      assert.ok(sim.map.isWall(station.cell - side) && sim.map.isWall(station.cell - side * 2));
    }
    if (group === 'both') {
      sim.operations.configure({ robots: p.agents, arms: 2, deadline: 250, automatic: false }, 0);
      const active = sim.stations.filter(s => sim.operations.station(s.id));
      assert.equal(active.length, 2);
      assert.notEqual(active[0].cell % width, active[1].cell % width);
    }
  }
}

// Both hands finish the same tick. The two boxes take distinct physical slots.
const belt = new Belt(3, 34, 1, 2);
const ready: Box[] = [0, 1].map(id => ({ id, stationId: id, orderId: id, items: [0], state: 'releasing',
  beltSlot: -1, beltZ: -1, createdAt: 0, closedAt: 2, releasedAt: -1, shippedAt: -1, revision: 0 }));
// Two opposed arms use the same tap. A third line merges with their line just after the turn.
const junction = structuredClone(drawn);
for (let y = 13; y <= 16; y++) paintTile(junction, 'belt', cell(13,y), 'south');
paintTile(junction, 'arm', cell(15,16), 'west');
inspectPlan(junction);
const routed = new RoutedBelt(junction);
const cartons = structuredClone(ready);
cartons.push({ ...cartons[0], id: 2, stationId: 4 });
const waiting = cartons.map(box => ({ z: 0, box }));
const exits: number[] = [];
for (let tick = 1; tick <= 24; tick++) {
  exits.push(...routed.advance(id => cartons[id]));
  const loaded = routed.loadReady(waiting.filter(t => t.box.state === 'releasing'), tick);
  if (tick === 1) assert.deepEqual(loaded.map(box => box.id), [0, 2]);
  for (const box of cartons) {
    if (box.beltSlot >= 0) assert.equal(routed.slotBox[box.beltSlot], box.id);
  }
}
assert.deepEqual(exits.sort(), [0, 1, 2]);
// Interpolation follows each leg at the bend, never the diagonal through a rack.
const bend = routed.graph.points.findIndex(p => p.x === 11 && p.z === 11);
const corner = routed.graph.next[bend], after = routed.graph.next[corner];
const turning = { ...cartons[0], beltSlot: bend };
const turnSample = {
  state: { stations: new Map([[0, { cell: cell(8, 7) }]]) },
  target: { boxes: new Map([[0, { ...turning, beltVia: corner, beltSlot: after }]]) },
  elapsed: 0, step: 6,
} as SceneSample;
for (let i = 0; i <= 100; i++) {
  turnSample.elapsed = i / 100;
  const pose = cartonPose(turning, turnSample, DEFAULT_SIM_SETTINGS,
    { packX: 10, packZ: 7, width: drawn.width, network: routed.graph, beltX: 0, beltEndZ: 18, beltSpeed: 2 })!;
  assert.ok(pose.x === 11 || pose.z === 12);
  if (i === 100) assert.deepEqual([pose.x, pose.z], [12,12]);
}
const before = structuredClone(ready);
belt.advance(id => ready[id]);
const loaded = belt.loadReady(ready.map(box => ({ z: 3, box })), 6);
assert.equal(loaded.length, 2);
assert.notEqual(loaded[0].beltSlot, loaded[1].beltSlot);
const state = { stations: new Map([[0, {cell: 18 + 43 * 3, countdown: 0}], [1, {cell: 24 + 43 * 3, countdown: 0}]]) };
const target = { boxes: new Map(loaded.map(box => [box.id, box])) };
for (let i = 0; i <= 100; i++) {
  const sample = { state, target, elapsed: i / 100, step: 6 } as SceneSample;
  const [a, b] = before.map(box => cartonPose(box, sample, DEFAULT_SIM_SETTINGS,
    { packX: box.id ? 22 : 20, beltX: 21, width: 43, beltEndZ: 34, beltSpeed: 2 })!);
  assert.ok(Math.max(Math.abs(a.x - b.x), Math.abs(a.z - b.z)) * ORDER_CELL_SIZE >= 0.865);
}
for (const box of ready) assert.equal(belt.slotBox[box.beltSlot], box.id);

const ticks = Number(process.argv[2] ?? 400);
for (const key of Object.keys(floorPresets) as Array<keyof typeof floorPresets>) {
  const p = floorPreset(key);
  if (process.argv[3] && key !== process.argv[3]) continue;
  assert.deepEqual(decodePreset(JSON.parse(JSON.stringify(p))), p);
  const layout = presetLayout(p, template);
  const config = warehouseConfig(layout, warehouseStarts(layout, [], p.agents), presetSettings(p));
  const sim = new Simulator(config);
  const belt = beltColumn(p.width, p.floor!);
  for (const { dock, arm, box, rows } of banks({ ...p, floor: p.floor! })) {
    assert.equal(Math.abs(dock - belt), 3);
    for (const y of rows) {
      for (const x of [arm, box, belt]) assert.ok(sim.map.isWall(y * p.width + x));
      assert.ok(sim.map.isService(y * p.width + dock));
    }
  }
  const mover = new ReleaseMover();
  for (let tick = 0; tick < ticks; tick++) {
    sim.beforeMovement();
    sim.afterMovement(mover.step(sim));
    if (tick % 100 === 0) assert.deepEqual(checkInvariants(sim), []);
    if ((tick + 1) % 2000 === 0 || tick + 1 === ticks) {
      console.log(key, tick + 1, 'ticks', sim.stats.ordersCreated, 'created', sim.stats.ordersShipped, 'shipped', sim.stats.ordersRejected, 'rejected');
    }
  }
  assert.deepEqual(checkInvariants(sim), []);
  assert.ok(sim.stats.ordersShipped > 0);
}

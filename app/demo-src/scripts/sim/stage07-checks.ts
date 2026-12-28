import assert from 'node:assert/strict';
import {
  armPose, BOX_BASE_Y, cargoCenter, cartonPose, OrdersSceneHistory, packedItemSlot,
  PACKING_BOX_HEIGHT, palletItemSlot, PALLET_ITEM_CENTER_Y, PALLET_LIFT_Y,
} from '../../src/orders-visuals.ts';
import { ORDER_CELL_SIZE } from '../../src/sim/belt.ts';
import { DEFAULT_SIM_SETTINGS } from '../../src/sim/scenario.ts';
import { SimStore } from '../../src/sim/store.ts';
import type { ArmOperation, SimCommand, SimConfig } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

type Fixtures = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  small: (options?: { stations?: number; k?: number }) => SimConfig;
  order: (spec: string) => SimCommand;
};

const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-8, `${a} vs ${b}`);

export function stage07Checks({ ScriptedWarehouse, small, order }: Fixtures): void {
  // All 216 source/destination combinations are reachable within a rack row.
  let checked = 0;
  const timing = DEFAULT_SIM_SETTINGS;
  for (let sourceSlot = 0; sourceSlot < 12; sourceSlot++) for (let targetSlot = 0; targetSlot < 18; targetSlot++) {
    const arm: ArmOperation = { phase: 'place', product: 0, hand: 0, sourceSlot, targetSlot, unit: 0, units: 1, remaining: 2 };
    const source = palletItemSlot(sourceSlot), target = packedItemSlot(targetSlot);
    const pickup = cargoCenter(armPose(arm, 0, timing, ORDER_CELL_SIZE).grip);
    const drop = cargoCenter(armPose({ ...arm, remaining: 1 }, 1, timing, ORDER_CELL_SIZE).grip);
    close(pickup.x, -ORDER_CELL_SIZE + source.x);
    close(pickup.y, PALLET_ITEM_CENTER_Y + PALLET_LIFT_Y);
    close(pickup.z, source.z);
    close(drop.x, ORDER_CELL_SIZE + target.x);
    close(drop.y, BOX_BASE_Y + target.y);
    close(drop.z, target.z);
    let aboveRim = false;
    for (let tick = 0; tick <= 100; tick++) {
      const elapsed = tick / 50;
      const pose = armPose({ ...arm, remaining: elapsed <= 1 ? 2 : 1 }, elapsed <= 1 ? elapsed : elapsed - 1, timing, ORDER_CELL_SIZE);
      const item = cargoCenter(pose.grip);
      // Gripper, fingers and cargo are contained within the row; adjacent arms never overlap.
      assert.ok(Math.abs(item.z) + 0.19 < ORDER_CELL_SIZE / 2);
      assert.ok(Math.abs(pose.elbow.z) + 0.12 < ORDER_CELL_SIZE / 2);
      assert.ok(Math.hypot(pose.elbow.x, pose.elbow.y - 0.78, pose.elbow.z) < 1.3);
      assert.ok(Math.hypot(pose.elbow.x - pose.grip.x, pose.elbow.y - pose.grip.y, pose.elbow.z - pose.grip.z) < 1.4);
      if (Math.abs(item.x - (ORDER_CELL_SIZE - 0.42)) < 0.09) {
        assert.ok(item.y - 0.1 > BOX_BASE_Y + PACKING_BOX_HEIGHT, 'transfer intersects rim');
        aboveRim = true;
      }
    }
    assert.ok(aboveRim);
    checked++;
  }

  const wh = new ScriptedWarehouse(small({ stations: 2, k: 1 }));
  const { sim } = wh;
  const store = new SimStore();
  const scene = new OrdersSceneHistory();
  assert.ok(store.apply(sim.snapshot()));
  scene.capture(store, true);
  assert.equal(scene.sample(0, 0.2)?.state.tick, 0);
  const layout = { packX: 11, beltX: 13, width: 12, beltEndZ: sim.belt.endZ, beltSpeed: sim.belt.stepCells };
  let owned = sim.inventoryByProduct().map((row) => row.initial + row.reloaded);
  let sawLift = false, sawHand = false, sawClosed = false, sawPush = false, sawBelt = false, sawExit = false;
  const steps = () => {
    assert.ok(store.apply(sim.collectDelta()));
    scene.capture(store, false);
    const frame = scene.sample(sim.tick, 0.5)!;
    assert.equal(frame.state.tick, sim.tick - 1);
    assert.equal(frame.target.tick, sim.tick);
    close(frame.step, sim.tick - 0.5);
    assert.equal(scene.sample(sim.tick, 1)?.state.tick, sim.tick, 'pause renders the latest completed state');
    const physical = new Array(sim.config.productCount).fill(0);
    for (const pallet of frame.state.pallets.values()) physical[pallet.product] += pallet.remaining;
    for (const station of frame.state.stations.values()) {
      if (station.arm.hand >= 0) {
        physical[station.arm.hand]++;
        sawHand = true;
      }
    }
    const ids = new Set<number>();
    for (const box of frame.state.boxes.values()) {
      assert.ok(!ids.has(box.id));
      ids.add(box.id);
      for (const item of box.items) physical[item]++;
      const pose = cartonPose(box, frame, store.config!.timings, layout)!;
      const station = frame.state.stations.get(box.stationId)!;
      const next = frame.target.boxes.get(box.id);
      assert.equal(pose.id, box.id);
      if (box.state === 'feeding') sawLift ||= pose.y < BOX_BASE_Y;
      if (box.closedAt >= 0 && pose.lid === 1) sawClosed = true;
      if (box.state === 'releasing') {
        assert.ok(pose.x >= layout.packX && pose.x <= layout.beltX);
        if (next?.state !== 'onBelt') assert.ok(pose.x <= layout.beltX - 0.9 + 1e-8);
        sawPush ||= pose.x > layout.packX && pose.x < layout.beltX;
      } else if (box.state === 'onBelt') {
        close(pose.x, layout.beltX);
        if (next?.state === 'onBelt') {
          close(pose.z, (next.beltZ + box.beltZ) / 2);
          sawBelt = true;
        } else if (!next) {
          assert.ok(!scene.sample(sim.tick, 1)!.state.boxes.has(box.id), 'shipped ID survived');
          sawExit = true;
        }
      } else {
        close(pose.x, layout.packX);
        close(pose.z, Math.floor(station.cell / layout.width));
      }
    }
    // A unit is in one authoritative container at a time (pallet, hand, carton or shipped).
    for (const order of frame.state.orders.values()) {
      if (order.state === 'shipped') for (const line of order.lines) physical[line.product] += line.packed;
    }
    assert.deepEqual(physical, owned, 'cargo duplicated or dropped while interpolating a service tick');
    owned = sim.inventoryByProduct().map((row) => row.initial + row.reloaded);
  };
  wh.step([order('A4 B4 C4 D4 E2'), order('A4'), order('A4')]);
  steps();
  while (sim.stats.ordersShipped < 3 && sim.tick < 800) { wh.step(); steps(); }
  assert.equal(sim.stats.ordersShipped, 3);
  assert.ok(sawLift && sawHand && sawClosed && sawPush && sawBelt && sawExit);
  const shipped = sim.journal.ordered().filter((event) => event.kind === 'box.shipped');
  assert.equal(shipped.length, 3);
  assert.ok(shipped.some((event) => event.data?.units === 18));

  // Background/discarded delta: do not replay old cartons or tween over skipped ticks.
  const previous = sim.tick;
  wh.step();
  wh.step();
  assert.equal(store.apply(sim.collectDelta()), false);
  assert.equal(scene.sample(sim.tick, 0.5), undefined);
  assert.ok(store.apply(sim.snapshot()));
  scene.capture(store, true);
  assert.equal(scene.sample(sim.tick, 0.05)?.state.tick, previous + 2);
  assert.equal(scene.sample(sim.tick, 0.05)?.state.boxes.size, 0);
  wh.step();
  assert.ok(store.apply(sim.collectDelta()));
  scene.capture(store, false);
  assert.equal(scene.sample(sim.tick, 0.1)?.elapsed, 0.1);
  scene.snap();
  assert.equal(scene.sample(sim.tick, 0.1)?.elapsed, 0);
  sim.reset();
  assert.ok(store.apply(sim.snapshot()));
  scene.capture(store, true);
  assert.equal(scene.sample(0, 0.1)?.state.boxes.size, 0);
  console.log(`  stage07 ${checked} arm paths, 3 real cartons and paused/resumed/gap frames verified; ${shipped.length} shipment events`);
}

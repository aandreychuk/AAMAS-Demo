/** Test the matrix attributes Babylon binds for drawing, not only the meshes' CPU matrices. */
import '@babylonjs/core/Meshes/thinInstanceMesh.js';
import assert from 'node:assert/strict';
import { NullEngine } from '@babylonjs/core/Engines/nullEngine.js';
import { Scene } from '@babylonjs/core/scene.js';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder.js';
import { Matrix } from '@babylonjs/core/Maths/math.vector.js';
import { cloneSkuMesh } from '../../src/orders-item-geometry.ts';
import { armPose, attachItem, BOX_BASE_Y, cargoCenter, packedItemSlot, palletItemOffset, PALLET_LIFT_Y } from '../../src/orders-visuals.ts';
import { DEFAULT_SIM_SETTINGS } from '../../src/sim/scenario.ts';
import { ORDER_CELL_SIZE } from '../../src/sim/belt.ts';

const engine = new NullEngine();
const scene = new Scene(engine);
const move = (mesh, point) => {
  const values = Float32Array.from(Matrix.Translation(point.x, point.y, point.z).asArray());
  mesh.thinInstanceSetBuffer('matrix', values, 16, false);
  return values;
};
function correctBinding(mesh, expected) {
  const vertex = mesh.getVertexBuffer('world3');
  assert.ok(vertex);
  const buffer = vertex.getData();
  assert.ok(buffer);
  assert.deepEqual([...buffer.slice(12, 16)], [...expected.slice(12, 16)], mesh.name + ' reads another SKU’s positions');
  return vertex;
}
for (const batch of ['warehouse', 'carried']) {
  for (const types of ['ADG', 'BEH', 'CF']) {
    const source = MeshBuilder.CreateBox(batch + '-sku-' + types[0], {}, scene);
    const meshes = [...types].map((sku, index) => index ? cloneSkuMesh(source, batch + '-sku-' + sku) : source);
    const parked = meshes.map((mesh, i) => move(mesh, attachItem({ x: i * 5, y: 0, z: 8 - i }, palletItemOffset(11))));
    assert.equal(new Set(meshes.map((mesh) => mesh.geometry)).size, meshes.length);
    assert.equal(new Set(meshes.map((mesh, i) => correctBinding(mesh, parked[i]).getBuffer())).size, meshes.length);

    // Rebuilding just one batch or moving a particular color is not allowed
    // to change the attribute buffer that its identically shaped sibling draws.
    const before = meshes.map((mesh) => mesh.getVertexBuffer('world3'));
    const next = move(meshes.at(-1), attachItem({ x: -7, y: 0.1, z: 17 }, packedItemSlot(4)));
    for (let i = 0; i < meshes.length - 1; i++) {
      assert.equal(correctBinding(meshes[i], parked[i]), before[i]);
    }
    correctBinding(meshes.at(-1), next);
  }
}

// A visible gripper product cannot jump relative to the deck when picked
// up, nor relative to the carton when placed, even at the 2-tick public minimum.
const timing = { ...DEFAULT_SIM_SETTINGS, pickTicks: 2 };
for (let sourceSlot = 0; sourceSlot < 12; sourceSlot++) for (let targetSlot = 0; targetSlot < 18; targetSlot++) {
  const arm = { phase: 'place', product: 0, hand: 0, sourceSlot, targetSlot, unit: 0, units: 1, remaining: 1 };
  const observedPickup = cargoCenter(armPose(arm, 0, timing, ORDER_CELL_SIZE).grip);
  const deckItem = attachItem({ x: -ORDER_CELL_SIZE, y: PALLET_LIFT_Y, z: 0 }, palletItemOffset(sourceSlot));
  const observedDrop = cargoCenter(armPose(arm, 1, timing, ORDER_CELL_SIZE).grip);
  const cartonItem = attachItem({ x: ORDER_CELL_SIZE, y: BOX_BASE_Y, z: 0 }, packedItemSlot(targetSlot));
  for (const axis of ['x', 'y', 'z']) {
    assert.ok(Math.abs(observedPickup[axis] - deckItem[axis]) < 1e-8, 'item jumps away from pallet');
    assert.ok(Math.abs(observedDrop[axis] - cartonItem[axis]) < 1e-8, 'item jumps away from carton');
  }
}
scene.dispose();
engine.dispose();
console.log('PASS product visual buffers: 8 isolated SKU materials on parked/dynamic draws, 216 contact pairs at 2 ticks');

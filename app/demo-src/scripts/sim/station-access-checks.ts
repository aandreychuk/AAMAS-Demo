import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { GridMap } from '../../src/sim/grid.ts';
import { warehouseServices } from '../../src/sim/scenario.ts';
import { endpointDistance } from '../../src/sim/trip-planning.ts';
import { configureMovementGrid, type MovementGridCore } from '../../src/sim/wasm-grid.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig } from './release-core.ts';

const bytes = readFileSync(new URL('../../public/runtime/mapf-core.wasm', import.meta.url));
const core = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
  env: { abort() { throw new Error('WASM aborted'); } },
}).exports as unknown as MovementGridCore & {
  memory: WebAssembly.Memory;
  setAgentState(id: number, cell: number, goal: number, loaded: number, failed: number, pinned: number): void;
  setManualControl(id: number, action: number): void;
  setTow(cell: number, goal: number, pickup: number, shared: number, carrying: number): void;
  getTowNext(): number;
  buildInputs(): void;
  observationsPointer(): number;
  probabilitiesPointer(): number;
  plan(): void;
  nextPositionsPointer(): number;
};

// Deliberately rank the forbidden step above every legal alternative.
function step(from: number, goal: number, loaded: number, action: number, manual = false) {
  core.setAgentState(0, from, goal, loaded, 0, 0);
  core.setManualControl(manual ? 0 : -1, action);
  core.buildInputs();
  const scores = new Float32Array(core.memory.buffer, core.probabilitiesPointer(), 5);
  scores.fill(0);
  scores[action] = 1;
  core.plan();
  return new Int32Array(core.memory.buffer, core.nextPositionsPointer(), 1)[0];
}

// An isolated station surrounded by open floor catches implementations that
// only remove station-to-station edges or assume all approaches are west.
const offsets = [0, -5, 5, -1, 1];
const opposite = [0, 2, 1, 4, 3];
for (const [i, accessSide] of ['north', 'south', 'west', 'east'].entries()) {
  const bay = 12, entry = bay + offsets[i + 1];
  const { serviceApproaches } = warehouseServices({ width: 5, height: 5,
    stations: [{ x: 2, y: 2, accessSide }], reloadStations: [],
    repairStation: { x: 0, y: 0 }, towDepot: { x: 4, y: 4 } });
  const map = new GridMap(5, 5, new Set(), [bay], [], serviceApproaches);
  assert.deepEqual([...map.neighbors(bay)], [entry]);
  configureMovementGrid(core, map, 1);
  for (const loaded of [0, 1]) {
    assert.equal(step(bay, entry, loaded, 0), bay, 'waiting in a bay must be legal');
    for (let action = 1; action <= 4; action++) {
      const side = bay + offsets[action];
      assert.equal(map.neighbors(side).includes(bay), side === entry);
      assert.equal(step(bay, side, loaded, action), side === entry ? entry : bay);
      assert.equal(step(side, bay, loaded, opposite[action]), side === entry ? bay : side);
      assert.equal(step(side, bay, loaded, opposite[action], true), side === entry ? bay : side);
    }
    assert.equal(step(entry, entry, loaded, opposite[i + 1]), entry, 'a non-target bay cannot be entered');
  }
}

const sim = new Simulator(releaseConfig(1));
configureMovementGrid(core, sim.map, 1);
for (const bay of [...sim.config.stationCells, ...sim.config.reloadCells, sim.config.repairCell, sim.config.towDepot]) {
  const entry = sim.config.serviceApproaches!.get(bay)!;
  assert.deepEqual([...sim.map.neighbors(bay)], [entry]);
  assert.ok(sim.map.neighbors(entry).includes(bay));
}
for (const [a, b, mask] of [[85, 129, 2], [2, 46, 1]]) {
  const distances = sim.loadedDistancesFrom(a, new Set());
  assert.equal(endpointDistance(sim, distances, b), 3, 'dispatch must include the two doorway steps');
  assert.equal(sim.loadedDistancesFrom(a, new Set([b]))[b], 3);
  assert.equal(step(a, b, 1, 2), a, 'PIBT must reject the direct south step');
  const tokens = new Int32Array(core.memory.buffer, core.observationsPointer(), 256);
  assert.equal(tokens[71], 20 - 3, 'cost-to-go difference to the goal one row below');
  assert.equal(tokens[130], 50 + mask, 'the only shortest step exits into the aisle');
}

// The tow unit must also use the aisle between the two adjacent repair bays.
const { repairCell, towDepot } = sim.config;
core.setAgentState(0, 84, 84, 0, 0, 1);
for (const [from, to] of [[repairCell, towDepot], [towDepot, repairCell]]) {
  let current = from;
  for (const next of [from + 1, to + 1, to]) {
    core.setTow(current, to, -1, -1, 0);
    core.buildInputs();
    core.plan();
    assert.equal(core.getTowNext(), next);
    current = next;
  }
}

// Simulate a faulty host that tries to bypass the planner with a side step.
for (const [from, to] of [[85, 129], [129, 85], [2, 46]]) {
  const world = new Simulator(releaseConfig(1));
  world.robots[0].cell = from;
  world.robots[0].goal = to;
  world.afterMovement(Int32Array.of(to));
  assert.equal(world.journal.firstError?.kind, 'movement.invalid');
  assert.equal(world.robots[0].cell, from);
}

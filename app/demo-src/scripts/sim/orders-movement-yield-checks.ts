import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { GridMap } from '../../src/sim/grid.ts';
import { Journal } from '../../src/sim/journal.ts';
import { ORDERS_YIELD_AFTER, OrdersMovementYield } from '../../src/sim/orders-movement-yield.ts';
import { seededStock } from '../../src/sim/presets.ts';
import type { Robot, MovementRequest } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const floor = new Set([2, 6, 7, 8, 9]);
const map = new GridMap(5, 3, new Set(Array.from({ length: 15 }, (_, i) => i).filter(i => !floor.has(i))), [], []);
const starts = [2, 7, 8, 6], goals = [9, 2, 6, 9];
const robots: Robot[] = starts.map((cell, id) => ({
  id,cell,goal:goals[id],palletId:id,tripId:id,pinned:false,state:'moving',revision:0,
}));
const world = { map, robots, generation: 0, journal: new Journal(20, false) };
const request: MovementRequest = { tick: 0, generation: 0, parked: new Uint8Array(map.size), serviceTargets: new Int32Array(4).fill(-1),
  goals: Int32Array.from(goals), loaded: new Uint8Array(4).fill(1), pinned: new Uint8Array(4) };
const scores = new Float32Array(20).fill(0.2);
const recovery = new OrdersMovementYield();
const wait = Int32Array.from(starts);
for (let i = 0; i < ORDERS_YIELD_AFTER - 1; i++) recovery.observe(world, request, wait);
assert.equal(recovery.adjust(world, request, scores), undefined);
assert.deepEqual([...scores], Array.from(new Float32Array(20).fill(0.2)));
recovery.observe(world, request, wait);
const hint = recovery.adjust(world, request, scores)!;
assert.equal(hint.reason, 'stopped');
assert.equal(hint.delay, ORDERS_YIELD_AFTER);
assert.deepEqual(hint.moves.map(move => [move.robotId, move.cell]), [[0, 7], [1, 8], [2, 9]]);
assert.deepEqual([...scores.entries()].filter(([,score]) => score === 2).map(([index]) => index), [2, 9, 14]);
assert.equal(recovery.attempts, 1);
// Real PIBT still owns joint assignment; the deterministic result has no
// vertex conflict, swap, blocked move, or illegal movement shortcut.
const bytes = new Uint8Array(readFileSync(new URL('../../public/runtime/mapf-core.wasm', import.meta.url)));
const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { abort() { throw new Error('WASM abort'); } } });
const core = exports as unknown as { memory: WebAssembly.Memory; configure(w:number,h:number,n:number):void;
  setWall(cell:number,wall:number):void; setAgentState(id:number,cell:number,goal:number,loaded:number,failed:number,pinned:number):void;
  probabilitiesPointer():number; nextPositionsPointer():number; plan():void };
core.configure(map.width, map.height, robots.length);
for (let i = 0; i < map.size; i++) if (map.isWall(i)) core.setWall(i, 1);
for (const robot of robots) core.setAgentState(robot.id, robot.cell, robot.goal, 1, 0, 0);
new Float32Array(core.memory.buffer, core.probabilitiesPointer(), scores.length).set(scores);
core.plan();
const planned = [...new Int32Array(core.memory.buffer, core.nextPositionsPointer(), robots.length)];
assert.deepEqual(planned, [7, 8, 9, 6]);
recovery.observe(world, request, Int32Array.from(planned), hint);
assert.equal(world.journal.summary()[0].data?.accepted, true);
assert.equal(world.journal.summary()[0].data?.robots, '0,1,2');
assert.equal(new Set(planned).size, starts.length);
for (const [id, cell] of planned.entries()) {
  assert.ok(cell === starts[id] || map.neighbors(starts[id]).includes(cell));
  const other = starts.indexOf(cell);
  if (other >= 0 && other !== id) assert.notEqual(planned[other], starts[id], 'swap');
}

world.generation++;
assert.equal(recovery.adjust(world, request, scores), undefined);
assert.equal(recovery.attempts, 0);
request.pinned[2] = 1;
for (let i = 0; i < ORDERS_YIELD_AFTER; i++) recovery.observe(world, request, wait);
assert.equal(recovery.adjust(world, request, new Float32Array(20)), undefined);

// An unassigned robot can clear the last cell, but a pinned one cannot.
const standby = { ...world, robots: robots.map(r => r.id === 2
  ? { ...r, tripId: -1, palletId: -1, state: 'idle' as const } : r) };
const idleReq = { ...request, loaded: Uint8Array.of(1,1,0,1), pinned: new Uint8Array(4) };
for (const enabled of [false, true]) {
  const yieldGroup = new OrdersMovementYield(enabled);
  for (let i = 0; i < ORDERS_YIELD_AFTER; i++) yieldGroup.observe(standby, idleReq, wait);
  const adjusted = yieldGroup.adjust(standby, idleReq, new Float32Array(20));
  assert.equal(adjusted?.moves.length ?? 0, enabled ? 3 : 0);
}

// A pocket opens onto an aisle. The third carrier must back up to leave
// the eastbound route free. A fourth carrier keeps moving in another aisle.
function pocket(cycling = false) {
  const floor = [2, 16, 17, 18, 19, 20];
  const map = new GridMap(16, 4, new Set(Array.from({ length: 48 }, (_, i) => i).filter(i => !floor.includes(i))), [], []);
  const goals = [20, 2, 19, 63];
  const robots: Robot[] = [2, 18, 17, 48].map((cell, id) => ({
    id, cell, goal: goals[id], palletId: id, tripId: id, pinned: false, state: 'moving', revision: 0,
  }));
  const world = { map, robots, generation: 0, journal: new Journal() };
  const req = { ...request, goals: Int32Array.from(goals), parked: new Uint8Array(map.size), pinned: new Uint8Array(4) };
  const recovery = new OrdersMovementYield();
  const scores = new Float32Array(20);
  for (let tick = 0; tick < ORDERS_YIELD_AFTER + (cycling ? 2 : 0); tick++) {
    req.tick = tick;
    if (tick < ORDERS_YIELD_AFTER) assert.equal(recovery.adjust(world, req, scores), undefined);
    const next = Int32Array.from(robots.map(r => r.cell));
    if (cycling) {
      next[0] = tick % 2 ? 2 : 18;
      next[1] = tick % 2 ? 18 : 19;
    }
    next[3]++;
    recovery.observe(world, req, next);
    for (const robot of robots) robot.cell = next[robot.id];
  }
  return { world, req, scores, adjust: () => recovery.adjust(world, req, scores) };
}
{
  const p = pocket();
  assert.deepEqual(p.adjust()?.moves.map(m => m.cell), [18, 17, 16]);
  assert.deepEqual([...p.scores.slice(15)], [0, 0, 0, 0, 0]);
  assert.equal(p.adjust(), undefined, 'no repeated hint before PIBT takes a step');
}
assert.equal(pocket(true).adjust()?.reason, 'cycling');
{
  const robot = { ...robots[0], cell: 7, goal: 9 };
  const loop = { ...world, robots: [robot] };
  const req = { ...request, goals: Int32Array.of(9), pinned: new Uint8Array(1) };
  const escape = new OrdersMovementYield();
  const own = new Float32Array(5);
  for (let step = 0; step < 2 * ORDERS_YIELD_AFTER + 1; step++) {
    const next = robot.cell === 7 ? 6 : 7;
    escape.observe(loop, req, Int32Array.of(next));
    robot.cell = next;
    if (step < 2 * ORDERS_YIELD_AFTER) assert.equal(escape.adjust(loop, req, own), undefined);
  }
  assert.equal(escape.adjust(loop, req, own)?.moves[0].cell, 7);
  assert.equal(own[4], 2);
  req.pinned[0] = 1;
  escape.observe(loop, req, Int32Array.of(6));
  assert.equal(escape.adjust(loop, req, own), undefined);
}
{
  const p = pocket();
  p.req.parked[16] = 1;
  assert.deepEqual(p.adjust()?.moves.map(m => m.cell), [18, 19], 'loaded robots must not enter a parked pallet');
}
for (const change of ['service', 'retarget', 'reassign', 'relocation'] as const) {
  const p = pocket();
  const blocker = p.world.robots[1];
  if (change === 'service') p.req.pinned[1] = 1;
  if (change === 'retarget') p.req.goals[1] = blocker.goal = 19;
  if (change === 'reassign') blocker.tripId++;
  if (change === 'relocation') blocker.relocationId = 1;
  assert.equal(p.adjust(), undefined, change + ' invalidates the old waiting chain');
  assert.ok(p.scores.every(x => x === 0));
}

// Freeze the local geometry of the 404-tick wait. Dispatcher changes can
// prevent the original two trips from ever meeting on the seeded run.
{
  const floor = [429, 472, 473, 474, 475];
  const map = new GridMap(44, 33, new Set(Array.from({ length: 44 * 33 }, (_, i) => i).filter(i => !floor.includes(i))), [], []);
  const pair = [473, 429].map((cell, id) => ({ ...robots[id], cell, goal: id ? 475 : 429 }));
  const world = { map, robots: pair, generation: 0, journal: new Journal() };
  const req: MovementRequest = { tick: 0, generation: 0, goals: Int32Array.of(429, 475), parked: new Uint8Array(map.size),
    pinned: new Uint8Array(2), loaded: Uint8Array.of(1, 1), serviceTargets: Int32Array.of(-1, -1) };
  const recovery = new OrdersMovementYield();
  core.configure(map.width, map.height, 2);
  for (let i = 0; i < map.size; i++) if (map.isWall(i)) core.setWall(i, 1);
  for (let tick = 0; tick < ORDERS_YIELD_AFTER + 3; tick++) {
    req.tick = tick;
    const scores = new Float32Array(core.memory.buffer, core.probabilitiesPointer(), 10);
    scores.fill(0);
    for (const { id, cell, goal } of pair) {
      core.setAgentState(id, cell, goal, 1, 0, 0);
      scores[5 * id] = .2;
      scores[5 * id + (id ? (cell === 429 ? 2 : 4) : (cell === 473 ? 1 : 4))] = .8;
    }
    const hint = recovery.adjust(world, req, scores);
    core.plan();
    const next = new Int32Array(core.memory.buffer, core.nextPositionsPointer(), 2);
    recovery.observe(world, req, next, hint);
    if (tick < ORDERS_YIELD_AFTER) assert.deepEqual([...next], [473, 429]);
    if (tick === ORDERS_YIELD_AFTER) assert.deepEqual([...next], [472, 473]);
    for (const robot of pair) robot.cell = next[robot.id];
  }
  assert.deepEqual(pair.map(robot => robot.cell), [429, 475]);
  assert.equal(world.journal.summary()[0].data?.accepted, true);
}

// Exercise the full current dispatcher and real PIBT on the same demand.
{
  const config = releaseConfig(16, { seed: 113, demandPreset: 'overlap-low', tripPolicy: 'adaptive',
    storagePolicy: 'original', fillRatio: .85, productCount: 16, maxTripsPerStation: 1, pickTicks: 3,
    orderRate: 150, orderMinLines: 2, orderMaxLines: 4 });
  const sim = new Simulator({ ...config, inputTrace: generatedInputTrace(config, 420),
    initialPallets: seededStock(config.storageCells, config.seed, config.fillRatio, config.productCount),
  }, { debug: true });
  const mover = new ReleaseMover();
  while (sim.tick < 600) {
    sim.beforeMovement();
    const next = mover.step(sim);
    sim.afterMovement(next);
    assert.equal(sim.journal.firstError, null);
  }
  assert.ok(sim.stats.ordersShipped > 27, 'previously only 27 shipments with a blocked pocket');
  assert.equal(sim.progress.current(sim).movementDelays, 0);
}
console.log('PASS orders movement yield');

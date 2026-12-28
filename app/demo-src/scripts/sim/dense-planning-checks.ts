import assert from 'node:assert/strict';
import { GridMap } from '../../src/sim/grid.ts';
import { planDenseClearance, type DenseInput, type DensePlan } from '../../src/sim/dense-planning.ts';

const floor = new Set([5, 9, ...Array.from({ length: 11 }, (_, i) => 14 + i)]);
const map = new GridMap(13, 3, new Set(Array.from({ length: 39 }, (_, i) => i).filter(i => !floor.has(i))), [24], [5, 9, 14, 18, 22]);
const parked = new Int32Array(map.size).fill(-1);
parked[14] = 0; parked[18] = 1; parked[22] = 2;
const setup: DenseInput = { map, parked, storageCells: [5, 9, 14, 18, 22], blockedPalletIds: new Set(),
  unavailableDestinations: new Set(), robots: [{ id: 17, cell: 18 }, { id: 4, cell: 22 }],
  request: { kind: 'pickup', palletCell: 14, stationCell: 24 } };

function witness(input: DenseInput, plan: DensePlan): void {
  const robots = new Map(input.robots.map(r => [r.id, r.cell]));
  const stock = input.parked.slice();
  let time = 0;
  for (const wave of plan.waves) {
    const seen = new Set<number>();
    for (const m of wave) {
      assert.equal(m.approach[0], robots.get(m.robotId));
      assert.equal(m.approach.at(-1), m.from);
      assert.equal(m.carry[0], m.from);
      assert.equal(m.carry.at(-1), m.to);
      assert.equal(stock[m.from], m.palletId);
      assert.equal(stock[m.to], -1);
      const footprint = new Set([...m.approach, ...m.carry]);
      for (const p of footprint) {
        assert.ok(!seen.has(p));
        assert.ok(!input.fixedRobotCells?.has(p));
        assert.ok(![...robots].some(([id, cell]) => id !== m.robotId && p === cell));
        seen.add(p);
      }
      for (const path of [m.approach, m.carry]) for (let i = 1; i < path.length; i++) {
        assert.ok(input.map.neighbors(path[i - 1]).includes(path[i]));
      }
      for (const p of m.carry.slice(1)) assert.equal(stock[p], -1);
    }
    for (const m of wave) {
      stock[m.from] = -1; stock[m.to] = m.palletId; robots.set(m.robotId, m.to);
    }
    time += Math.max(...wave.map(m => m.ticks));
  }
  assert.equal(time, plan.ticks);
  assert.ok(map.bfs([14], p => stock[p] === -1)[24] >= 0);
}

const serial = planDenseClearance({ ...setup, robots: [setup.robots[0]] });
const parallel = planDenseClearance(setup);
assert.equal(serial.status, 'found');
assert.equal(parallel.status, 'found');
assert.deepEqual(serial.waves.map(w => w.length), [1, 1]);
assert.deepEqual(parallel.waves.map(w => w.length), [2]);
assert.ok(parallel.ticks < serial.ticks);
witness({ ...setup, robots: [setup.robots[0]] }, serial);
witness(setup, parallel);
assert.equal(parked[5], -1, 'pure input was changed');
assert.equal(planDenseClearance({ ...setup, maxDepth: 1 }).status, 'no-plan');
assert.equal(planDenseClearance({ ...setup, maxTransitions: 1 }).status, 'budget');
assert.equal(planDenseClearance({ ...setup, blockedPalletIds: new Set([2]) }).status, 'no-plan');
assert.equal(planDenseClearance({ ...setup, unavailableDestinations: new Set([5]) }).status, 'no-plan');
assert.equal(planDenseClearance({ ...setup, fixedRobotCells: new Set([5]) }).status, 'no-plan');
const open = parked.slice(); open[18] = open[22] = -1;
assert.equal(planDenseClearance({ ...setup, parked: open }).status, 'clear');
console.log(JSON.stringify({ serial: serial.ticks, parallel: parallel.ticks, moves: parallel.waves }));

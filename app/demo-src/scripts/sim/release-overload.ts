/** S10: arrivals exceed current capacity, then stop; store the still-unserved tail. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { checkInvariants } from '../../src/sim/invariants.ts';
import type { TimedOrder } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const cutoff = 60, horizon = 360, robots = 40, seed = 7;
const trace: TimedOrder[] = Array.from({ length: cutoff * 2 }, (_, index) => ({
  tick: Math.floor(index / 2), source: 'scheduled', lines: [{ code: 'A', quantity: 4 }, { code: 'B', quantity: 4 }],
}));
const sim = new Simulator(releaseConfig(robots, { seed, maxTripsPerStation: 1, inputTrace: trace }), { debug: true });
const mover = new ReleaseMover();
const samples = [];
for (let step = 0; step < horizon; step++) {
  sim.beforeMovement();
  sim.afterMovement(mover.step(sim));
  assert.equal(sim.journal.firstError, null);
  if (sim.tick % 30 === 0) {
    samples.push({ tick: sim.tick, queued: sim.stats.ordersQueued, orders: sim.stats.ordersCreated, packed: sim.stats.ordersAssembled,
      shipped: sim.stats.ordersShipped, residual: sim.measurements.report().pending });
  }
}
assert.deepEqual(sim.exportInputTrace(), trace);
assert.deepEqual(checkInvariants(sim), []);
const first = samples[0], loaded = samples.find((item) => item.tick === cutoff)!;
const end = samples.at(-1)!;
const progress = sim.progress.current(sim);
assert.ok(loaded.queued > first.queued && loaded.queued > 0, 'queue did not grow under overload');
assert.equal(end.orders, loaded.orders, 'arrivals kept going after cutoff');
assert.ok(end.shipped > loaded.shipped, 'cutoff hid finishing work');
assert.ok(end.residual.count > 0 && end.residual.oldest! > 0, 'unassembled finite-horizon residual was hidden');
assert.equal(progress.assignmentErrors, 0);
const data = { test: 'S10', engine: 'WASM PIBT/BFS (no inference)', seed, cutoff, horizon, robots, trace, samples, progress };
console.log(JSON.stringify({ seed, cutoff, horizon, queueAtCutoff: loaded.queued, end, movementDelayEpisodes: progress.movementDelays,
  lastUsefulTick: progress.lastUsefulTick, lastMaterialGap: progress.withoutMaterialProgress, assignmentErrors: progress.assignmentErrors }));
console.log('PASS S10');
if (process.env.DEMO_OVERLOAD_JSON) writeFileSync(process.env.DEMO_OVERLOAD_JSON, JSON.stringify(data, null, 2) + '\n');

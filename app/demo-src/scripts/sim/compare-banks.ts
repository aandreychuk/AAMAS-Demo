/** Hold the belt, rack slots, initial stock, robot starts, arm count and inbound capacity fixed. */
import assert from 'node:assert/strict';
import { ReleaseMover } from './release-core.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { Simulator } from '../../src/sim/world.ts';
import { floorPreset } from '../../src/sim/floor-presets.ts';
import { presetSettings } from '../../src/sim/presets.ts';
import { floorLayout, type InteriorPlan } from '../../src/sim/floor.ts';
import { warehouseConfig, warehouseStarts } from '../../src/sim/scenario.ts';

const ticks = Number(process.argv[2] ?? 3000);
const p = floorPreset('central');
assert.ok(p.floor?.shipping === 'interior');
const pair = p.floor;
const single: InteriorPlan = { ...pair, left: Array.from({ length: pair.left.length + pair.right.length }, (_, i) => i + 3), right: [] };
const getLayout = (floor: InteriorPlan) => ({
  ...floorLayout({ ...p, floor }),
  storageLocations: p.storage.map(c => ({ x: c % p.width, y: Math.floor(c / p.width) })),
});
const starts = warehouseStarts(getLayout(pair), [], p.agents + 100)
  .filter(c => Math.abs(c % p.width - pair.beltX) > 3).slice(0, p.agents);
assert.equal(starts.length, p.agents);
for (const [setup, floor] of Object.entries({ single, pair })) {
  if (process.argv[3] && process.argv[3] !== setup) continue;
  const sim = new Simulator(warehouseConfig(getLayout(floor), starts, presetSettings(p)));
  const mover = new ReleaseMover();
  for (let t = 1; t <= ticks; t++) {
    sim.beforeMovement();
    sim.afterMovement(mover.step(sim));
    if (t % 100 === 0 || t === ticks) assert.deepEqual(checkInvariants(sim), []);
    if (t % 1000 === 0 || t === ticks) {
      const s = sim.stats;
      console.log(setup, t, 'created', s.ordersCreated, 'shipped', s.ordersShipped, 'rejected', s.ordersRejected,
        'mean ticks', (s.orderAgeSum / s.ordersShipped).toFixed(1), 'moves/shipped', (s.robotMoveTicks / s.ordersShipped).toFixed(1));
    }
  }
}

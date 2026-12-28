import assert from 'node:assert/strict';
import { Simulator } from '../../src/sim/world.ts';
import { BASE_FLOW, rateAt, validateFlow } from '../../src/sim/orders.ts';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { TrialMeter } from '../../src/sim/trial.ts';
import { compare, grid, recommend, type Search } from '../../src/sim/capacity.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const flow = { ...BASE_FLOW, profile: 'waves' as const, start: 10, duration: 3, period: 100, peakRate: 1000,
  minLines: 2, maxLines: 2, unitsPerLine: 1 };
assert.deepEqual([9, 10, 12, 13, 109, 110].map(t => rateAt(0, flow, t)), [0, 1000, 1000, 0, 0, 1000]);
assert.equal(rateAt(4, { ...flow, profile: 'peak' }, 110), 4);
assert.throws(() => validateFlow({ ...flow, period: 3 }));
assert.throws(() => validateFlow({ ...flow, maxLines: 1 }));
const config = releaseConfig(20, { flow, productCount: 32, seed: 7, orderRate: 0, storagePolicy: 'nearest', tripPolicy: 'adaptive' });
const input = generatedInputTrace(config, 200);
assert.equal(input.length, 6);
assert.ok(input.every(row => row.lines.length === 2 && row.lines.every(line => line.quantity === 1)));
const mover = new ReleaseMover();
const sim = new Simulator(config);
const step = () => {
  sim.beforeMovement();
  sim.afterMovement(mover.step(sim));
  if (sim.tick <= meter.until) meter.observe(sim);
  assert.deepEqual(checkInvariants(sim), []);
};
const staff = { robots: 4, arms: 2, automatic: false, deadline: 200 };
const meter = new TrialMeter(sim, { warmup: 0, measure: 200, deadline: 10 });
while (sim.tick < 25) step();
const original = sim.operations.settings;
assert.throws(() => sim.operations.configure({ ...staff, robots: 21 }, sim.tick));
assert.deepEqual(sim.operations.settings, original);
sim.operations.configure(staff, sim.tick);
assert.ok(sim.operations.report(sim).drainingArms > 0);
const held = [...sim.trips.values()].filter(t => t.finishedAt < 0);
assert.ok(held.length);
while (sim.tick < 200) {
  step();
  for (const t of sim.trips.values()) if (t.startedAt >= 25) assert.ok(t.robotId < staff.robots);
  for (const o of sim.orders.values()) if (o.assignedAt >= 25) assert.ok(sim.operations.station(o.stationId));
}
assert.deepEqual(sim.exportInputTrace(), input);
assert.equal(sim.operations.report(sim).history.length, 2);
while (sim.tick < meter.until) step();
const result = meter.finish(sim);
assert.equal(result.overdue, 6);
assert.equal(result.stable, false);
sim.setDemand({ ...sim.generator.settings(sim.tick), flow: undefined, orderRate: 0 });
while (sim.tick < 700) step();
assert.equal(sim.stats.ordersShipped, input.length);
assert.ok(held.every(t => t.finishedAt >= 0));
sim.reset();
assert.equal(sim.operations.report(sim).history.length, 0);
assert.deepEqual(sim.operations.settings, original);
sim.operations.configure({ ...staff, robots: 1, arms: 1, automatic: true }, 0);
while (sim.tick < 200) step();
assert.ok(sim.operations.settings.arms > 1);
assert.ok(sim.operations.settings.robots > 1);
assert.equal(sim.operations.report(sim).reason, 'Scheduled peak');
sim.reset();
sim.setDemand({ ...sim.generator.settings(0), flow: undefined, orderRate: 0 });
sim.operations.configure({ ...original, automatic: true }, 0);
while (sim.tick < 299) step();
assert.equal(sim.operations.settings.robots, original.robots);
step();
assert.ok(sim.operations.settings.robots < original.robots && sim.operations.settings.arms < original.arms);
assert.equal(sim.operations.report(sim).history.length, 3);
assert.deepEqual(grid(50, 100, 20), [50,70,90,100]);
assert.deepEqual(grid(8, 8, 4), [8]);
assert.throws(() => grid(50, 10, 1));
assert.throws(() => grid(10, 20, 0));
const search = { goal: 'fleet', seeds: [7,19], armCost: 3,
  candidates: [{ robots: 80, arms: 20, rate: 100 }, { robots: 70, arms: 30, rate: 120 },
    { robots: 50, arms: 31, rate: 140 }] } as Search;
const pass = { ...result, stable: true, arrivals: 40, overdue: 0, p95: 180 };
const rows = search.candidates.flatMap((_,index) => search.seeds.map(seed =>
  ({ index, seed, result: index === 1 && seed === 19 ? result : pass })));
assert.equal(recommend(search,rows.slice(0,1)), undefined);
assert.equal(recommend(search,rows)?.index, 0, 'relative cost matters');
assert.equal(recommend({ ...search, goal: 'rate' },rows)?.rate, 140, 'do not assume monotone feasibility');
assert.equal(compare(search,rows)[1].stable, false, 'one failing seed must not be hidden');
console.log('PASS flow, live drain, SLA, peak reserve, cooldown, fleet costs and non-monotone capacity');

/** Reproduce the matched-seed, one-factor-at-a-time warehouse comparison (12.3). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { parseArgs } from 'node:util';
import { productCode } from '../../src/sim/catalog.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { OrderGenerator } from '../../src/sim/orders.ts';
import { mulberry32 } from '../../src/sim/rng.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { SimConfig, TimedOrder } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const scenarios = {
  base: {},
  nearest: { storagePolicy: 'nearest' },
  popularity: { storagePolicy: 'popularity' },
  'distance-order': { orderStrategy: 'distance' },
  'random-pallet': { palletStrategy: 'random' },
  'hungarian-robot': { dispatchStrategy: 'hungarian' },
} as const;
type Variant = keyof typeof scenarios;
const defaults = [7, 19, 37, 71, 113];
const { values } = parseArgs({ options: {
  output: { type: 'string' },
  horizon: { type: 'string', default: '1200' },
  seed: { type: 'string', multiple: true },
  variant: { type: 'string', multiple: true },
} });
const horizon = Number(values.horizon);
assert.ok(Number.isSafeInteger(horizon) && horizon >= 30 && horizon <= 10000, 'horizon 30–10000');
const seeds = values.seed?.map(Number) ?? defaults;
assert.ok(seeds.every((seed) => Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff), 'uint32 seeds');
assert.equal(new Set(seeds).size, seeds.length, 'duplicate seeds');
const variants = (values.variant ?? Object.keys(scenarios)) as Variant[];
assert.ok(variants.every((variant) => Object.hasOwn(scenarios, variant)), 'unknown strategy');
assert.equal(new Set(variants).size, variants.length, 'duplicate strategies');

const switchTick = Math.floor(horizon * 0.4), cutoff = Math.floor(horizon * 0.75);
const common = { fillRatio: 0.85, orderRate: 220, demandPreset: 'switch', demandSwitchTick: switchTick, maxTripsPerStation: 1 } as const;
const robots = 40;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const write = (value: unknown): void => { if (values.output) writeFileSync(values.output, JSON.stringify(value, null, 2) + '\n'); };

function input(config: SimConfig): TimedOrder[] {
  const gen = new OrderGenerator(config, mulberry32(config.seed ^ 0x9e3779b9));
  const trace: TimedOrder[] = [{ tick: 0, source: 'manual', lines: [{ code: 'A', quantity: 1 }] }];
  for (let tick = 0; tick < cutoff; tick++) {
    const arrivals = gen.arrivals();
    for (let i = 0; i < arrivals; i++) {
      const lines = gen.next(tick).map(({ product, quantity }) => ({ code: productCode(product), quantity }));
      if (lines.length) trace.push({ tick, source: 'generated', lines });
    }
  }
  return trace;
}

const inputs = seeds.map(seed => {
  const config = releaseConfig(robots, { ...common, seed });
  const trace = input(config);
  const sim = new Simulator(config);
  return { seed, sha256: hash(trace), layoutSha256: hash({ cells: config.storageCells, starts: config.robotStarts }),
    stockSha256: hash(sim.pallets.map(({ cell, product, remaining }) => [cell, product, remaining])), trace };
});
const source = { movement: 'production WASM PIBT with local BFS action scores; no inference/renderer',
  debug: true, cpu: cpus()[0]?.model, platform: process.platform, arch: process.arch, node: process.version };
const metadata = { schema: 'demo-aamas/release-comparison-v1', replay: true, horizon, cutoff, switchTick, robots, common, source };
type Run = ReturnType<typeof trial>;
const runs: Run[] = [];

function trial(variant: Variant, seed: number, trace: TimedOrder[], stockSha256: string) {
  const variation = scenarios[variant] as Partial<SimSettings>;
  const config = releaseConfig(robots, { ...common, seed, ...variation, inputTrace: trace });
  for (const [name, value] of Object.entries(variation)) assert.equal(Reflect.get(config, name), value, name + ' strategy not installed');
  const sim = new Simulator(config, { debug: true });
  assert.equal(hash(sim.pallets.map(({ cell, product, remaining }) => [cell, product, remaining])), stockSha256, 'initial stock changed');
  const mover = new ReleaseMover();
  const elapsed: number[] = [];
  let dispatchMs = 0, movementMs = 0, peakQueued = 0, atCutoff: typeof sim.stats | null = null;
  let error: string | null = null;
  const popularityAt: Record<string, unknown> = {};
  const popularity = Reflect.get(sim, 'parkingPopularity');
  for (let tick = 0; tick < horizon; tick++) {
    const t0 = performance.now();
    try {
      sim.beforeMovement();
      const t1 = performance.now();
      const positions = mover.step(sim);
      movementMs += performance.now() - t1;
      sim.afterMovement(positions);
      elapsed.push(performance.now() - t0);
      dispatchMs += sim.lastDispatchMs;
      peakQueued = Math.max(peakQueued, sim.stats.ordersQueued);
      if (sim.tick === cutoff) atCutoff = { ...sim.stats };
      if (typeof popularity === 'function' && [switchTick, cutoff, horizon].includes(sim.tick)) {
        popularityAt[sim.tick] = Reflect.apply(popularity, sim, []);
      }
      if (sim.journal.firstError) throw new Error(sim.journal.firstError.message);
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
      break; // Preserve invalid runs too; do not silently substitute a new seed.
    }
  }
  try {
    assert.deepEqual(sim.exportInputTrace(), trace.filter((order) => order.tick < sim.tick));
    if (!error) assert.deepEqual(checkInvariants(sim), []);
  } catch (e) {
    error ??= e instanceof Error ? e.message : String(e);
  }
  const report = sim.measurements.report();
  const { recent, sample, waiting, reloadOwners, ...progress } = sim.progress.current(sim);
  const queue = [...sim.orders.values()].filter((order) => order.state === 'queued');
  const queueAges = queue.map((order) => sim.tick - order.createdAt);
  const sum = (values: number[]) => values.reduce((total, n) => total + n, 0);
  const byTime = elapsed.slice().sort((a, b) => a - b);
  return {
    variant, seed, inputSha256: hash(trace), stockSha256, ticks: sim.tick,
    settings: { ...sim.snapshot().config, demandPreset: common.demandPreset, orderRate: common.orderRate, demandSwitchTick: switchTick },
    counts: { orders: sim.stats.ordersCreated, assembled: report.total.assembled, shipped: report.total.shipped,
      unassembled: report.pending.count, unshipped: progress.unshipped, peakQueued, queued: queue.length,
      assemblyPer1000: report.total.assembled * 1000 / Math.max(1, sim.tick), assembledAtCutoff: atCutoff?.ordersAssembled ?? null,
      queuedAtCutoff: atCutoff?.ordersQueued ?? null, ordersAtCutoff: atCutoff?.ordersCreated ?? null },
    delay: { meanAssembly: report.total.meanAssemblyTicks, p95Assembly: report.total.p95AssemblyTicks,
      pendingMean: report.pending.meanAge, pendingOldest: report.pending.oldest,
      queueMean: queueAges.length ? sum(queueAges) / queueAges.length : null, queueOldest: Math.max(...queueAges, 0) || null },
    movement: { allCells: report.total.cells, emptyCells: report.total.emptyCells, loadedCells: report.total.cells - report.total.emptyCells },
    observedPopularity: popularityAt,
    timingMs: { meanTick: sum(elapsed) / Math.max(1, elapsed.length), p95Tick: byTime[Math.ceil(byTime.length * 0.95) - 1] ?? null,
      meanDispatch: dispatchMs / Math.max(1, elapsed.length), meanWasmMovement: movementMs / Math.max(1, elapsed.length),
      wasmBytes: mover.bytes, inference: null, render: null },
    progress: { ...progress, timedOut: progress.unassembled > 0 && progress.withoutMaterialProgress >= sim.progress.threshold,
      recent, sample, waiting, reloadOwners },
    error,
  };
}

for (const { seed, trace, stockSha256 } of inputs) for (const variant of variants) {
  let run: Run;
  try {
    run = trial(variant, seed, trace, stockSha256);
  } catch (error) {
    write({ ...metadata, inputs, runs, configurationFailure: { seed, variant, error: String(error) } });
    throw error;
  }
  runs.push(run);
  console.log(JSON.stringify({ seed, variant, ...run.counts, p95: run.delay.p95Assembly, meanDispatchMs: run.timingMs.meanDispatch,
    longestStall: run.progress.longestWithoutAdvance, error: run.error }));
  write({ ...metadata, inputs, runs, complete: false });
}
const paired = variants.filter((variant) => variant !== 'base').flatMap((variant) => seeds.flatMap((seed) => {
  const base = runs.find((run) => run.variant === 'base' && run.seed === seed);
  const run = runs.find((run) => run.variant === variant && run.seed === seed);
  if (!base || !run) return [];
  return [{ variant, seed, comparable: !base.error && !run.error && base.ticks === horizon && run.ticks === horizon,
    assembledDelta: run.counts.assembled - base.counts.assembled, unassembledDelta: run.counts.unassembled - base.counts.unassembled,
    emptyCellsDelta: run.movement.emptyCells - base.movement.emptyCells,
    meanAssemblyDelta: run.delay.meanAssembly === null || base.delay.meanAssembly === null ? null : run.delay.meanAssembly - base.delay.meanAssembly }];
}));
write({ ...metadata, inputs, runs, paired, complete: true });
const faults = runs.filter((run) => run.error || run.progress.assignmentErrors || run.ticks !== horizon);
console.log(`${runs.length} comparisons; ${faults.length} invalid; ${runs.filter((run) => run.progress.timedOut).length} partial results with stalled tail`);
process.exitCode = Number(faults.length > 0);

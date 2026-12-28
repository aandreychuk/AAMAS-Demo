/** Multi-cycle stock regression on the interactive scenario, independent of GPU availability.
 * Run with node scripts/sim/stock-balance.ts [seed] [ticks] [uniformAt] [transitionTicks] [live|uniform350]. */
import assert from 'node:assert/strict';
import { DEFAULT_INBOUND } from '../../src/sim/inbound.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const seed = Number(process.argv[2] ?? 7);
const ticks = Number(process.argv[3] ?? 11000);
const uniformAt = process.argv[4] === undefined || process.argv[4] === '-' ? undefined : Number(process.argv[4]);
const transitionTicks = Number(process.argv[5] ?? DEFAULT_INBOUND.interval);
if (uniformAt !== undefined) assert.ok(Number.isSafeInteger(uniformAt) && uniformAt >= 0 && uniformAt < ticks);
const warmup = 3000, period = 25;
assert.ok(Number.isSafeInteger(ticks) && ticks >= warmup + period);
const profile = process.argv[6];
if (profile && !['live', 'uniform350'].includes(profile)) throw new RangeError('Unknown stock profile');
const uniform = profile === 'uniform350';
const sim = new Simulator(releaseConfig(100, {
  seed, productCount: 32, storagePolicy: 'nearest', tripPolicy: 'adaptive', stageNextPallet: true,
  orderRate: uniform ? 350 : 200, demandPreset: uniform ? 'uniform' : 'overlap-high', inbound: DEFAULT_INBOUND,
  orderStrategy: profile ? 'flow' : 'fifo',
}));
const mover = new ReleaseMover();
const all: number[] = [], stored: number[] = [], nonempty: number[] = [];
let unavailable = 0;
const low: number[] = [], buffer: number[] = [];
let topUps = 0, unitsAdded = 0;
const capacity = sim.pallets.length * sim.config.palletCapacity;
console.log({ seed, ticks, warmup, period, capacity, inbound: sim.config.inbound });
while (sim.tick < ticks) {
  if (sim.tick === uniformAt) {
    sim.setDemand({ ...sim.generator.settings(sim.tick), demandPreset: 'uniform' }, transitionTicks);
    console.log({ uniformAt, transitionTicks });
  }
  // A one-tick dwell here commits inside beforeMovement below.
  for (const t of sim.trips.values()) {
    if (t.stage !== 'reload' || t.dwell !== 1) continue;
    const old = sim.pallets[t.palletId].remaining;
    if (old > 0) { topUps++; unitsAdded += t.refillUnits!; }
  }
  sim.beforeMovement();
  sim.afterMovement(mover.step(sim));
  if (sim.journal.firstError) throw new Error(JSON.stringify(sim.journal.firstError));
  if (sim.tick % 500 === 0) assert.deepEqual(checkInvariants(sim), []);
  if (sim.tick < warmup || sim.tick % period) continue;
  const byProduct = sim.inventoryByProduct();
  const units = byProduct.reduce((sum, item) => sum + item.onPallets, 0);
  const parked = sim.pallets.reduce((sum, p) => sum + (p.state === 'parked' ? p.remaining : 0), 0);
  all.push(units / capacity);
  stored.push(parked / capacity);
  nonempty.push(sim.pallets.filter(p => p.remaining > 0).length);
  low.push(sim.pallets.filter(p => p.remaining > 0 && p.remaining <= 2).length);
  buffer.push(sim.supply!.buffer.report().used);
  if (byProduct.some(item => item.onPallets === 0)) unavailable++;
  if (sim.tick % 1000 === 0) console.log(sim.tick, JSON.stringify({ fill: +(100 * units / capacity).toFixed(1), parked,
    empty: sim.pallets.length - nonempty.at(-1)!, low: low.at(-1), buffer: buffer.at(-1), topUps,
    orders: sim.stats.ordersCreated, shipped: sim.stats.ordersShipped }));
}
assert.deepEqual(checkInvariants(sim), []);
const stats = (values: number[]) => ({
  min: Math.min(...values), max: Math.max(...values), mean: values.reduce((a, b) => a + b, 0) / values.length,
});
console.log(JSON.stringify({ samples: all.length, palletFill: stats(all), storedFill: stats(stored),
  nonempty: stats(nonempty), low: stats(low), buffer: stats(buffer), topUps, unitsAdded, samplesWithMissingSku: unavailable,
  orders: sim.stats.ordersCreated, shipped: sim.stats.ordersShipped, units: sim.stats.unitsShipped }));

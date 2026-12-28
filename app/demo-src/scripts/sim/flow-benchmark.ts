/** Continuous demand. Compare actual belt exits against the same generated input, without draining the queue. */
import assert from 'node:assert/strict';
import { parseArgs } from 'node:util';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { DEFAULT_INBOUND } from '../../src/sim/inbound.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const { values } = parseArgs({ options: {
  seed: { type: 'string', default: '7' }, horizon: { type: 'string', default: '15000' },
  warmup: { type: 'string', default: '2000' }, rate: { type: 'string', default: '350' },
  strategy: { type: 'string', default: 'flow' }, model: { type: 'string', default: 'bfs' },
  origin: { type: 'string', default: 'http://127.0.0.1:4193' },
} });
const seed = Number(values.seed), horizon = Number(values.horizon), warmup = Number(values.warmup);
const orderStrategy = values.strategy, orderRate = Number(values.rate);
assert.ok(orderStrategy === 'fifo' || orderStrategy === 'flow');
assert.ok(Number.isInteger(warmup) && warmup >= 0 && Number.isInteger(horizon) && horizon > warmup);
const config = releaseConfig(100, { seed, orderStrategy, productCount: 32, storagePolicy: 'nearest',
  tripPolicy: 'adaptive', stageNextPallet: true, orderRate, demandPreset: 'uniform', inbound: DEFAULT_INBOUND });
const sim = new Simulator(config), mover = new ReleaseMover();
const { model, origin } = values;
assert.ok(model === 'dmm' || model === 'tmm' || model === 'bfs');
const endpoint = new URL('/__mlx/warehouse/100?model=' + model, origin);
if (model !== 'bfs') {
  const response = await fetch(endpoint);
  assert.ok(response.ok);
  console.log(await response.json());
}
const deadline = sim.operations.report(sim).now.target;
const latency: number[] = [];
let late = 0, previous = 0, arrivals = 0, peakOpen = 0, gap = 0, maxGap = 0, initialOpen = 0;
const record = sim.measurements.shipment.bind(sim.measurements);
sim.measurements.shipment = event => {
  record(event);
  if (sim.tick < warmup) return;
  const duration = event.shippedAt - event.createdAt;
  latency.push(duration);
  if (duration > deadline) late++;
  gap = 0;
};
console.log({ seed, horizon, warmup, orderStrategy, orderRate, deadline, robots: sim.robots.length, arms: sim.stations.length });
for (let i = 0; i < horizon; i++) {
  if (i === warmup) {
    arrivals = sim.stats.ordersCreated;
    initialOpen = arrivals - sim.stats.ordersShipped;
  }
  sim.beforeMovement();
  if (model === 'bfs') sim.afterMovement(mover.step(sim));
  else {
    const frame = mover.prepare(sim);
    const data = new Int32Array(frame.tokens.length + frame.chat.length);
    data.set(frame.tokens);
    data.set(frame.chat, frame.tokens.length);
    const response = await fetch(endpoint, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: data });
    assert.ok(response.ok, 'Inference failed at tick ' + i);
    const predictions = new Float32Array(await response.arrayBuffer());
    assert.equal(predictions.length, frame.scores.length);
    frame.scores.set(predictions);
    sim.afterMovement(mover.plan(sim, frame));
  }
  if (sim.journal.firstError) throw Error(JSON.stringify(sim.journal.firstError));
  if (i >= warmup) {
    peakOpen = Math.max(peakOpen, sim.stats.ordersCreated - sim.stats.ordersShipped);
    maxGap = Math.max(maxGap, gap++);
  }
  if (sim.tick % 1000 === 0 || sim.tick === horizon) {
    assert.deepEqual(checkInvariants(sim), []);
    const now = sim.operations.report(sim).now;
    console.log(sim.tick, 'in', sim.stats.ordersCreated, 'out', sim.stats.ordersShipped,
      'window', sim.stats.ordersShipped - previous, 'open', now.open, 'queue', now.queued,
      'waiting-stock', now.waitingStock, 'oldest', now.oldest, 'late', now.late);
    previous = sim.stats.ordersShipped;
  }
}
assert.deepEqual(sim.exportInputTrace(), generatedInputTrace(config, horizon));
const finalOpen = sim.stats.ordersCreated - sim.stats.ordersShipped;
assert.equal(sim.stats.ordersCreated - arrivals + initialOpen, latency.length + finalOpen);
latency.sort((a, b) => a - b);
const rate = (n: number) => Number((1000 * n / (horizon - warmup)).toFixed(2));
console.log(JSON.stringify({ seed, model, orderStrategy, arrived: sim.stats.ordersCreated, shipped: sim.stats.ordersShipped,
  measuredInput: rate(sim.stats.ordersCreated - arrivals), measuredOutput: rate(latency.length),
  initialOpen, finalOpen, peakOpen, maxGap, late, measuredExits: latency.length,
  p95: latency[Math.ceil(latency.length * .95) - 1] ?? null, maxTicks: latency.at(-1) ?? null }));

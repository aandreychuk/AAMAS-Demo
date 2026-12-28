/** Verify existing production batch tiers and a long clock run without neural inference. */
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { SimStore } from '../../src/sim/store.ts';
import type { DashboardTelemetry } from '../../src/sim/statistics.ts';
import { bundleOrdersWorker, startOrdersWorker } from './worker-checks.ts';

const code = await bundleOrdersWorker();
const expected = new Map([
  [100, 100], [101, 150], [150, 150], [151, 200],
  [200, 200], [201, 300], [300, 300], [301, 1000], [1000, 1000],
]);
const batchTicks = 8;
const maintenanceTicks = Number(process.env.DEMO_MAINTENANCE_TICKS ?? 1200);
assert.ok(Number.isSafeInteger(maintenanceTicks) && maintenanceTicks >= 100);
const memory = () => {
  if (typeof global.gc === 'function') global.gc();
  const { rss, heapUsed, external, arrayBuffers } = process.memoryUsage();
  return { rss, heapUsed, external, arrayBuffers };
};
const batches = [];
for (const model of ['dmm', 'tmm'] as const) {
  const rig = await startOrdersWorker(code, model, false, true);
  const { send, snapshot, advance, wait, last, messages, input, timers } = rig;
  for (const [agents, slots] of expected) {
    const generation = snapshot().generation;
    if (snapshot().robots.length !== agents) {
      send('load', { agents });
      await wait(() => snapshot().generation > generation && snapshot().robots.length === agents, 'resize ' + agents);
    }
    const before = snapshot();
    const mirror = new SimStore();
    assert.ok(mirror.apply(before));
    assert.equal(before.tick, 0);
    assert.equal(timers.size, 0, 'batch rebuild unpaused worker');
    const startMemory = memory();
    send('order', { lines: [{ code: 'A', quantity: 1 }] });
    send('run');
    for (let tick = 1; tick <= batchTicks; tick++) {
      const delta = await advance();
      assert.equal(delta.tick, tick);
      assert.equal(delta.generation, before.generation);
      assert.equal(delta.firstError, null);
      assert.ok(mirror.apply(delta));
      assert.equal(mirror.robots.size, agents);
      assert.equal(new Set([...mirror.robots.values()].map(({ cell }) => cell)).size, agents);
      assert.equal(input().byteLength, slots * (256 + 13) * 4, 'wrong production batch selection');
      // Keep the next run's snapshot, but don't retain one large message per tick.
      messages.splice(0, Math.max(0, messages.length - 6));
    }
    send('pause');
    send('snapshot');
    assert.equal(snapshot().tick, batchTicks);
    const message = last<{ telemetry: DashboardTelemetry }>('metrics');
    assert.equal(message?.telemetry.timings.total.samples, batchTicks);
    const endMemory = memory();
    const row = { model, agents, slots, ticks: batchTicks, timingMs: message?.telemetry.timings.total ?? null, startMemory, endMemory };
    console.log(JSON.stringify(row));
    batches.push(row);
  }
}

// No renderer, polling the real worker's scheduled timer as in S11; independent from Chromium visibility test.
const rig = await startOrdersWorker(code, 'dmm', false, true);
const source = { platform: process.platform, arch: process.arch, node: process.version, cpu: cpus()[0]?.model, gc: !!global.gc };
const { send, snapshot, advance, wait, last, messages, timers } = rig;
const previous = snapshot().generation;
send('settings', { settings: { seed: 7, orderRate: 62 } });
await wait(() => snapshot().generation > previous, 'maintenance prescaled run');
send('run');
const samples = [];
for (let i = 1; i <= maintenanceTicks; i++) {
  const delta = await advance();
  assert.equal(delta.tick, i);
  assert.equal(delta.firstError, null);
  if (i === 100 || i % 200 === 0 || i === maintenanceTicks) {
    const telemetry = last<{ telemetry: DashboardTelemetry }>('metrics')?.telemetry;
    assert.ok(telemetry?.timings.total.samples); // sample from this run, not time since boot
    samples.push({ tick: i, ...memory(), timingMs: telemetry.timings.total });
  }
  messages.splice(0, Math.max(0, messages.length - 6));
}
send('pause');
send('activity', { active: false });
send('model', { model: 'tmm' });
await wait(() => last('model')?.model === 'tmm', 'model switch without renderer');
assert.equal(timers.size, 0, 'background switch resumed a paused worker');
send('activity', { active: true });
send('snapshot');
const final = snapshot();
assert.equal(final.tick, maintenanceTicks);
assert.ok(final.stats.ordersCreated > 0);
assert.ok(final.stats.ordersShipped > 0, 'long run never exercised delivery');
assert.equal(final.firstError, null);
const result = { schema: 'demo-aamas/release-worker-v1', backend: 'real Vite worker + production WASM; mock HTTP transport scored with relative BFS (not MLX/DMM/TMM inference)',
  source, batches, maintenance: { ticks: maintenanceTicks, samples, stats: final.stats } };
console.log(JSON.stringify({ maintenance: result.maintenance }));
if (process.env.DEMO_WORKER_JSON) writeFileSync(process.env.DEMO_WORKER_JSON, JSON.stringify(result, null, 2) + '\n');

/**
 * Run the real Vite worker and WASM, with a deterministic clock. Only the MLX
 * HTTP boundary is stubbed for S11. The separate 'mlx' check never stubs it.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';
import { build } from 'vite';
import { SimStore } from '../../src/sim/store.ts';
import { makeDispatchDemo } from '../../src/sim/dispatch-demo.ts';
import type { SimSnapshot, SimDelta } from '../../src/sim/world.ts';

type Message = {
  type: string;
  generation: number;
  tick: number;
  model?: string;
  backend?: string;
  backendAdapter?: string;
  message?: string;
  frame?: ArrayBuffer;
};
type Model = 'dmm' | 'tmm';
export let workerTrace: { seed: number; tick: number; events: unknown[] } = { seed: 1, tick: 0, events: [] };
const root = resolve(import.meta.dirname, '../..');
const wasm = readFileSync(resolve(root, 'public/runtime/mapf-core.wasm'));
const sample = { lines: [{ code: 'A', quantity: 1 }] };

async function bundle(): Promise<string> {
  const built = await build({
    root, configFile: false, publicDir: false, logLevel: 'error',
    build: { write: false, minify: false, lib: { entry: resolve(root, 'src/orders-runtime.worker.ts'), formats: ['iife'], name: 'WorkerTest' } },
  });
  const result = Array.isArray(built) ? built[0] : built;
  assert.ok('output' in result && result.output[0].type === 'chunk');
  return result.output[0].code;
}

async function start(code: string, model: Model = 'dmm', real = false, heuristic = false, bootMetadata?: unknown) {
  workerTrace = { seed: 1, tick: 0, events: [] };
  const origin = 'http://127.0.0.1:' + (process.env.FASTDMM_MLX_PORT || '4191');
  const messages: Message[] = [];
  const timers = new Map<number, () => void>();
  let seq = 0;
  let lastInput = new Uint8Array();
  let requests = 0;
  let deferred: { resolve: (response: Response) => void; reject: (error: Error) => void } | undefined;
  let hold = false;
  let preparation: Promise<Response> | undefined;
  let preparationMetadata = bootMetadata;
  const prepareInfo = (value: unknown) => { preparationMetadata = value; };
  const responseForInfo = (value: unknown) => value === undefined ? new Response('') : Response.json(value);
  function holdPreparation(metadata?: unknown) {
    let finish!: (value: Response) => void;
    preparation = new Promise((resolve) => { finish = resolve; });
    return async () => {
      assert.equal(preparation, undefined, 'no batch initialization to release');
      finish(responseForInfo(metadata));
      await sleep(0);
    };
  }
  let lastSlots = 100;
  let currentModel = model;
  const self = {
    location: { origin }, onmessage: null as null | ((event: { data: unknown }) => void),
    postMessage: (data: Message) => {
      if (data.model === 'dmm' || data.model === 'tmm') currentModel = data.model;
      if (data.type === 'sim-snapshot' || data.type === 'sim-delta') workerTrace.tick = data.tick;
      if (data.generation !== undefined) {
        workerTrace.events.push(`${currentModel}/g${data.generation}:${data.type}:${data.tick}`);
        if (workerTrace.events.length > 10) workerTrace.events.shift();
      }
      messages.push(structuredClone(data));
    },
    setTimeout: (callback: () => void) => { timers.set(++seq, callback); return seq; },
    clearTimeout: (id: number) => timers.delete(id),
  };
  function fakeAnswer(): Response {
    const scores = new Float32Array(lastSlots * 5).fill(0.2);
    if (heuristic && lastInput.byteLength >= lastSlots * 256 * 4) {
      // Only test transport is stubbed. Drive it with the core's relative BFS
      // cost tokens so the long run exercises real arrivals and shipments.
      const obs = new Int32Array(lastInput.buffer, lastInput.byteOffset, lastSlots * 256);
      const offsets = [60, 49, 71, 59, 61];
      for (let id = 0; id < lastSlots; id++) for (let action = 0; action < offsets.length; action++) {
        const token = obs[id * 256 + offsets[action]];
        scores[id * 5 + action] = token === 41 ? (action === 0 ? 0.02 : 0)
          : 0.6 - ((token === 42 ? -40 : token === 43 ? 40 : token - 20) / 100) - (action === 0 ? 0.001 : 0);
      }
    }
    return new Response(scores.buffer, { headers: { 'X-MLX-Inference-Ms': '1.25' } });
  }
  async function request(url: URL, init?: RequestInit): Promise<Response> {
    if (url.pathname === '/runtime/mapf-core.wasm') return new Response(wasm);
    assert.equal(url.origin, origin);
    assert.match(url.pathname, /^\/__mlx\/warehouse\/\d+$/);
    if (init?.method !== 'POST') {
      if (real) return fetch(url, init);
      const ready = preparation;
      preparation = undefined;
      const metadata = preparationMetadata;
      preparationMetadata = undefined;
      return ready ?? responseForInfo(metadata);
    }
    requests++;
    lastSlots = Number(url.pathname.split('/').at(-1));
    lastInput = new Uint8Array(init.body as ArrayBuffer);
    if (real) return fetch(url, init);
    if (!hold) return fakeAnswer();
    hold = false;
    return new Promise((resolve, reject) => { deferred = { resolve, reject }; });
  }
  runInNewContext(code, { self, structuredClone, URL, WebAssembly, AbortSignal, fetch: request, performance, console });
  const send = (action: string, extra: Record<string, unknown> = {}) => {
    const seed = (extra.settings as { seed?: number } | undefined)?.seed;
    if (action === 'settings' && seed !== undefined) workerTrace.seed = seed;
    self.onmessage!({ data: { type: 'control', action, ...extra } });
  };
  const last = <T = Message>(type: string): T => messages.findLast((m) => m.type === type) as T;
  const snapshot = () => last<SimSnapshot>('sim-snapshot');
  const delta = () => last<SimDelta>('sim-delta');
  async function wait(ok: () => boolean, why: string) {
    const until = Date.now() + (real ? 35_000 : 3_000);
    while (!ok()) {
      const error = last('error') ?? last('model-error');
      if (error) throw new Error(error.message);
      if (Date.now() > until) throw new Error('Timed out: ' + why);
      await sleep(1);
    }
  }
  function fire() {
    assert.equal(timers.size, 1, 'expected exactly one scheduled tick');
    const [id, fn] = [...timers][0];
    timers.delete(id);
    fn();
  }
  async function advance() {
    const previous = delta();
    fire();
    await wait(() => delta() !== previous, 'no complete delta');
    return delta();
  }
  async function pending() {
    hold = true;
    fire();
    await wait(() => !!deferred, 'no inference to delay');
    const pending = deferred!;
    deferred = undefined;
    const answer = fakeAnswer();
    return async (reject = false) => {
      if (reject) pending.reject(new Error('late result from old generation'));
      else pending.resolve(answer);
      await sleep(0);
    };
  }
  send('activity', { active: true });
  send('pause');
  send('start', { model });
  await wait(() => !!snapshot(), 'worker boot');
  assert.equal(timers.size, 0, 'pause lost during boot');
  return { send, snapshot, delta, last, wait, advance, pending, holdPreparation, prepareInfo, timers, messages, input: () => lastInput, requests: () => requests };
}

/** Exercise a recommendation after the live stream has already admitted work. */
export async function verifyOperations(model: Model, real = false) {
  const rig = await start(await bundle(), model, real, !real);
  const { generation } = rig.snapshot();
  rig.send('run');
  for (let i = 0; i < 25; i++) await rig.advance();
  assert.ok(rig.delta().demand.orders > 0);
  const choice = { robots: 80, arms: 31, rate: 120, window: { warmup: 250, measure: 400, deadline: 250 } };
  const read = () => rig.last<{ telemetry: { liveCheck: import('../../src/sim/capacity.ts').LiveCheck } }>('metrics')?.telemetry.liveCheck;
  rig.send('verify', { choice });
  const end = read().until;
  assert.equal(end, 925);
  for (let tick = 26; tick <= end; tick++) {
    rig.messages.length = 0;
    const delta = await rig.advance();
    assert.equal(delta.generation, generation);
    assert.equal(delta.tick, tick);
    assert.equal(delta.demand.orderRate, choice.rate);
    assert.equal(delta.firstError, null);
    if (real && tick % 100 === 0) console.log(model, tick, '/', end);
    if (tick === end - choice.window.deadline) {
      rig.send('snapshot');
      const s = rig.snapshot();
      for (const order of s.orders.filter(o => o.shippedAt < 0 && tick - o.createdAt > choice.window.deadline)) {
        const trips = s.trips.filter(t => t.finishedAt < 0 && t.visits.some(v => v.orderId === order.id));
        console.log('OVERDUE', model, order.id, order.state, order.waitReason, order.createdAt,
          trips.map(t => [t.id, t.stage, t.bufferLocationId, t.startedAt, t.robotId, s.robots[t.robotId].cell, t.goal]));
      }
    }
  }
  const check = read();
  assert.ok(check.result && !check.interrupted);
  const r = check.result;
  assert.equal(r.initialOpen + r.arrivals - r.exits, r.finalOpen);
  assert.ok(r.arrivals >= 20 && r.exits > 0);
  console.log(JSON.stringify({ model, real, ...check }));
  rig.send('verify', { choice });
  rig.send('order', sample);
  rig.send('snapshot');
  assert.equal(read().interrupted, 'Manual order added');
  rig.send('stop');
  assert.equal(read(), undefined);
}

export async function verifyWorker(): Promise<void> {
  const code = await bundle();
  const cpu = await start(code, 'dmm', false, false, { backend: 'ONNX Runtime Web/WASM FP32', device: 'CPU', slots: 100 });
  assert.equal(cpu.last('hello').backend, 'ONNX Runtime Web/WASM FP32');
  assert.equal(cpu.last('hello').backendAdapter, 'CPU');
  const rig = await start(code);
  const { send, snapshot, last, wait, advance, pending, timers, messages } = rig;
  assert.equal(snapshot().config.productCount, 32);
  assert.equal(snapshot().demand.orderRate, 200);
  assert.equal(snapshot().config.stageNextPallet, true);
  // The legacy fixture imports exactly 8 SKU weights and 9 pallets.
  const boot = snapshot().generation;
  send('settings', { settings: { productCount: 8, seed: 1, orderRate: 0, demandPreset: 'uniform',
    stageNextPallet: false, storagePolicy: 'original', tripPolicy: 'single' } });
  await wait(() => snapshot().generation > boot, '8-SKU protocol fixture');
  // 02: Apply must preserve unoccupied slots and the seeded identity of every pallet.
  const baseline = snapshot();
  assert.equal(last('hello').backend, 'MLX FP16');
  assert.equal(last('hello').backendAdapter, 'Metal');
  const { storageLocations, pallets } = last<{
    layout: { storageLocations: Array<{ x: number; y: number }>; pallets: Array<{ id: number; cargoType: number }> };
  }>('hello').layout;
  assert.equal(storageLocations.length, 748);
  assert.equal(pallets.length, 636);
  for (const { id, cargoType } of pallets) assert.equal(cargoType, baseline.pallets[id].product);
  for (const edit of [
    { storageLocations: [...storageLocations, storageLocations[0]] },
    { storageLocations: [...storageLocations, { x: 44, y: 1 }] },
    { storageLocations: [...storageLocations, { x: 40, y: 1 }] },
    { storageLocations: storageLocations.slice(0, 8) },
    { storageLocations, agents: 0 },
  ]) {
    const previous = last('layout-error');
    send('layout', edit);
    await wait(() => last('layout-error') !== previous, 'invalid layout was accepted');
    assert.equal(snapshot(), baseline, 'rejected edit replaced the active simulation');
    assert.equal(timers.size, 0);
  }
  send('layout', { storageLocations: storageLocations.slice().reverse() });
  await wait(() => snapshot().generation > baseline.generation, 'apply the unchanged layout');
  const initial = snapshot();
  assert.equal(initial.tick, 0);
  assert.deepEqual(initial.locations, baseline.locations);
  assert.deepEqual(initial.pallets, baseline.pallets);
  assert.equal(timers.size, 0, 'pause lost on layout apply');
  const firstFrame = last('orders-frame').frame!;
  send('snapshot');
  assert.ok(Buffer.from(firstFrame).equals(new Uint8Array(last('orders-frame').frame!)), 'repeated snapshot changed the initial frame');
  send('order', sample);
  send('stop');
  assert.ok(snapshot().generation > initial.generation);
  assert.equal(snapshot().tick, 0);
  assert.ok(snapshot().locations.every((l) => l.reservedBy === -1));
  send('run');
  assert.equal((await advance()).orders.length, 0, 'paused order leaked through stop');
  const cleanInput = rig.input().slice();
  send('order', sample);
  await advance();
  await advance();
  assert.ok(!Buffer.from(cleanInput).equals(rig.input()), 'order did not change model input');
  send('stop');
  send('run');
  await advance();
  assert.ok(Buffer.from(cleanInput).equals(rig.input()), 'WASM history leaked through same-size reset');

  send('pause');
  send('order', sample);
  const old = snapshot().generation;
  send('settings', { settings: { seed: 7, debug: true } });
  await wait(() => snapshot().generation > old, 'settings');
  assert.equal(timers.size, 0, 'pause lost during settings change');
  send('activity', { active: false });
  rig.prepareInfo({ backend: 'NumPy FP32', device: 'CPU', slots: 100 });
  send('model', { model: 'tmm' });
  await wait(() => last('model')?.model === 'tmm', 'switch model');
  assert.equal(last('model').backend, 'NumPy FP32');
  assert.equal(last('model').backendAdapter, 'CPU');
  send('activity', { active: true });
  assert.equal(timers.size, 0, 'background or model switch resumed a paused worker');

  for (const action of ['repair', 'disableStation', 'enableStation']) {
    send(action, { agent: 0, station: 0, value: 1 });
  }
  send('run');
  const clean = await advance();
  assert.equal(clean.orders.length, 0, 'settings kept old order');
  assert.ok(!last('command-results'), 'disabled commands entered the queue');
  const journal = last<{ events: Array<{ kind: string; message: string }> }>('sim-journal');
  assert.equal(journal.events[0].kind, 'sim.reset');
  assert.equal(journal.events[0].message, `Generation ${clean.generation} started`);
  assert.doesNotMatch(JSON.stringify(journal), /failed|repaired|disabled|enabled/);
  send('snapshot');
  assert.ok(snapshot().robots.every((r) => r.state === 'idle'));
  assert.ok(snapshot().stations.every((s) => s.state === 'idle'));

  for (const reject of [false, true]) {
    send('order', sample);
    const late = await pending();
    send('stop');
    send('run');
    const fresh = snapshot();
    const before = messages.length;
    await late(reject);
    assert.equal(messages.length, before, 'stale MLX result or error reached the new generation');
    const next = await advance();
    assert.equal(next.generation, fresh.generation);
    assert.equal(next.tick, 1);
    assert.equal(next.orders.length, 0);
    const frame = last('orders-frame');
    assert.equal(frame.generation, next.generation);
    assert.equal(frame.tick, next.tick);
    assert.equal(frame.frame!.byteLength, 32 + 36 * fresh.robots.length);
  }

  send('order', sample);
  const before = snapshot();
  const finish = await pending();
  send('snapshot');
  send('snapshot');
  assert.equal(snapshot(), before, 'snapshot exposed half a tick');
  const count = messages.filter((m) => m.type === 'sim-snapshot').length;
  await finish();
  assert.equal(messages.filter((m) => m.type === 'sim-snapshot').length, count + 1);
  assert.equal(snapshot().orders.length, 1);
  assert.equal(snapshot().tick, 2);
  assert.equal(snapshot().stats.ordersCreated, 1);
  assert.equal((await advance()).tick, 3);

  send('pause');
  const generation = snapshot().generation;
  send('step');
  await wait(() => rig.delta().tick === 4, 'paused single step');
  assert.equal(timers.size, 0);
  // A repeated snapshot of a completed tick must not synthesize waits or transitions.
  const fourth = last('orders-frame').frame!;
  send('snapshot');
  assert.ok(Buffer.from(fourth).equals(new Uint8Array(last('orders-frame').frame!)), 'repeated snapshot changed a live frame');

  // If the state is missing but the visuals arrive, resync even with no subsequent tick.
  const store = new SimStore();
  let requests = 0;
  const onGap = () => { requests++; };
  assert.ok(store.apply(before));
  const interrupted = snapshot();
  const boxes = last('boxes') as Message & { beltTick: number; boxes: SimStore['beltBoxes'] };
  assert.equal(store.matches(generation, interrupted.tick, onGap), false);
  assert.equal(store.setBeltBoxes(generation, boxes.tick, boxes.beltTick, boxes.boxes, onGap), false);
  assert.equal(store.apply(initial, onGap), false);
  assert.equal(requests, 1);
  assert.ok(store.apply(interrupted, onGap));
  assert.ok(store.matches(generation, interrupted.tick, onGap));
  assert.ok(store.setBeltBoxes(generation, boxes.tick, boxes.beltTick, boxes.boxes, onGap));
  assert.equal(store.setBeltBoxes(generation, boxes.tick, boxes.beltTick, [], onGap), false);
  assert.equal(store.setBeltBoxes(generation - 1, boxes.tick + 99, boxes.beltTick + 99, [], onGap), false);
  assert.equal(requests, 1);
  assert.deepEqual(store.beltBoxes, boxes.boxes);

  // The stale catch/finally must not unlock an unrelated inference already in flight.
  send('run');
  const stale = await pending();
  send('snapshot');
  send('settings', { settings: { seed: 11 } });
  assert.equal(snapshot().tick, 0);
  assert.ok(snapshot().generation > generation);
  const overlap = await pending();
  const firstMessage = messages.length;
  await stale(true);
  assert.equal(messages.length, firstMessage);
  assert.equal(timers.size, 0, 'old failure restarted the new schedule mid-tick');
  await overlap();
  assert.equal(rig.delta().tick, 1);
  assert.equal(snapshot().tick, 0, 'old pending snapshot survived settings');
  assert.equal(timers.size, 1);
  send('pause');

  // A stop while preparing a larger policy batch must cancel its eventual commit.
  const ready = rig.holdPreparation({ backend: 'Stale provider', device: 'STALE' });
  send('load', { agents: 150 });
  send('stop');
  const stopped = snapshot();
  await ready();
  assert.equal(snapshot(), stopped);
  assert.equal(stopped.robots.length, 100);
  assert.equal(timers.size, 0);
  send('settings', { settings: { seed: 11 } });
  assert.equal(last('hello').backend, 'NumPy FP32', 'a canceled batch changed reported backend');
  const oldBatch = snapshot().generation;
  send('order', sample);
  rig.prepareInfo({ backend: 'ONNX Runtime Web/WASM FP32', device: 'CPU', slots: 150 });
  send('load', { agents: 150 });
  await wait(() => snapshot().generation > oldBatch, 'new batch');
  assert.equal(last('hello').backend, 'ONNX Runtime Web/WASM FP32');
  assert.equal(last('hello').backendAdapter, 'CPU');
  assert.equal(snapshot().robots.length, 150);
  assert.equal(timers.size, 0);
  send('run');
  assert.equal((await advance()).orders.length, 0);
  assert.equal(rig.input().length, 150 * (256 + 13) * 4);
  send('pause');
  // Live edits affect future arrivals only. Never publish inputs from half a tick.
  send('stop');
  const currentGeneration = snapshot().generation;
  send('order', sample);
  send('run');
  const release = await pending();
  send('demand', { settings: { orderRate: 1000, demandPreset: 'weighted', demandWeights: [0, 0, 1] } });
  send('trace-export');
  assert.ok(!last('input-trace') && !last('demand-applied'));
  await release();
  assert.equal(last('demand-applied').generation, currentGeneration);
  assert.equal(rig.delta().demand.orders, 1);
  assert.equal((await advance()).demand.orders, 2);
  send('pause');
  send('trace-export');
  const saved = last<{ trace: { tick: number; source: string }[] }>('input-trace').trace;
  assert.deepEqual(saved.map(o => [o.tick, o.source]), [[0, 'manual'], [1, 'generated']]);
  send('trace-replay', { settings: { inputTrace: [...saved, { tick: 2, lines: [{ code: 'A', quantity: 5 }] }] } });
  assert.match(last('demand-error').message!, /Order 3/);
  send('snapshot');
  assert.equal(snapshot().generation, currentGeneration, 'invalid file partially applied');
  send('trace-replay', { settings: { inputTrace: saved } });
  assert.equal(snapshot().demand.replay, true);
  assert.equal(snapshot().tick, 0);
  send('order', sample);
  assert.match(last('demand-error').message!, /Replay/);
  send('run');
  await advance();
  await advance();
  assert.equal((await advance()).demand.orders, 2);
  send('pause');
  send('trace-export');
  assert.deepEqual(last<{ trace: unknown[] }>('input-trace').trace, saved);
  send('trace-live');
  assert.equal(snapshot().demand.replay, false);
  assert.equal(snapshot().demand.orderRate, 1000);
  send('settings', { settings: { orderRate: 0 } });
  assert.equal(timers.size, 0);

  const activeGeneration = snapshot().generation;
  send('settings', { settings: { fillRatio: 1 } });
  await wait(() => !!last('error'), 'reject invalid layout');
  assert.match(last('error').message!, /90%/);
  send('snapshot');
  assert.equal(snapshot().generation, activeGeneration, 'rejected configuration replaced the active run');
  send('stop');
  assert.ok(snapshot().generation > activeGeneration);
  assert.equal(snapshot().config.fillRatio, 0.85);
  assert.equal(snapshot().orders.length, 0);
  assert.equal(timers.size, 0);

  const prior = snapshot();
  const storage = prior.locations.map(({ cell }) => cell);
  const preset = {
    schema: 'demo-aamas/preset-v1', width: 44, height: 33, agents: prior.robots.length,
    storage, stock: prior.pallets.slice(0, 9).map(({ cell, product }, i) => ({ cell, product, remaining: 12 - i })),
    run: { seed: 19, maxTripsPerStation: 3, storagePolicy: 'nearest', fillRatio: 0.85 },
    demand: { demandPreset: 'weighted', orderRate: 42, demandWeights: [2, 1, 1, 1, 1, 1, 1, 1] },
  };
  send('preset', { preset: { ...preset, stock: preset.stock.slice(0, 7) } });
  assert.match(last('preset-error').message!, /eight/);
  assert.equal(snapshot(), prior, 'invalid preset partly reset the simulation');
  assert.equal(timers.size, 0);
  send('preset', { preset });
  await wait(() => snapshot().generation > prior.generation, 'valid preset');
  assert.ok(last('preset-applied'));
  const readyPreset = snapshot();
  assert.equal(readyPreset.tick, 0);
  assert.equal(readyPreset.config.seed, 19);
  assert.equal(readyPreset.config.maxTripsPerStation, 3);
  assert.equal(readyPreset.config.storagePolicy, 'nearest');
  assert.equal(readyPreset.config.pickTicks, 5, 'older presets must retain standard packing time');
  assert.equal(readyPreset.config.timings.pickTicks, 5);
  assert.deepEqual(readyPreset.config.initialPallets, preset.stock);
  assert.deepEqual(readyPreset.locations.map(l => l.cell), storage);
  assert.equal(readyPreset.pallets.length, 9);
  assert.equal(readyPreset.demand.orderRate, 42);
  assert.equal(timers.size, 0);

  // Consume the deliberately rejected earlier settings so advance() catches only new errors.
  messages.splice(messages.indexOf(last('error')), 1);
  // Stage 10/11: the preset is authoritative; changing strategy can keep the same input trace.
  send('trace-replay', { settings: { inputTrace: saved } });
  assert.equal(snapshot().demand.replay, true);
  const loadedReplay = snapshot();
  const alternatives = {
    ...preset, run: { ...preset.run, storagePolicy: 'popularity', popularityWindowTicks: 57, pickTicks: 2 },
    strategies: { order: 'distance', pallet: 'random', assignment: 'hungarian' },
  };
  send('preset', { preset: alternatives, keepReplay: true });
  const alternateRun = snapshot();
  assert.ok(alternateRun.generation > loadedReplay.generation);
  assert.equal(alternateRun.tick, 0);
  assert.equal(alternateRun.demand.replay, true);
  assert.equal(alternateRun.config.storagePolicy, 'popularity');
  assert.equal(alternateRun.config.popularityWindowTicks, 57);
  assert.equal(alternateRun.config.pickTicks, 2);
  assert.equal(alternateRun.config.timings.pickTicks, 2);
  send('preset', { preset: { ...alternatives, run: { ...alternatives.run, pickTicks: 1 } }, keepReplay: true });
  assert.match(last('preset-error').message!, /Packing time/);
  assert.equal(snapshot(), alternateRun, 'invisible packing phase partially reset the worker');
  assert.equal(alternateRun.config.orderStrategy, 'distance');
  assert.equal(alternateRun.config.palletStrategy, 'random');
  assert.equal(alternateRun.config.dispatchStrategy, 'hungarian');
  send('run');
  await advance();
  await advance();
  assert.equal((await advance()).demand.orders, saved.length);
  send('pause');
  send('trace-export');
  assert.deepEqual(last<{ trace: unknown[] }>('input-trace').trace, saved);
  send('preset', { preset: { ...alternatives, strategies: { ...alternatives.strategies, assignment: 'bogus' } } });
  assert.match(last('preset-error').message!, /strategy/i);
  assert.equal(snapshot(), alternateRun, 'unsupported strategy partially reset the worker');
  send('preset', { preset });
  assert.equal(snapshot().demand.replay, false, 'a portable preset does not silently inherit other arrivals');
  assert.equal(snapshot().config.orderStrategy, 'fifo');
  assert.equal(snapshot().config.palletStrategy, 'greedy');
  assert.equal(snapshot().config.dispatchStrategy, 'greedy');
  assert.equal(snapshot().config.pickTicks, 5, 'old preset must reset packing timing to the standard');
  rig.prepareInfo({ backend: '<markup>', device: 'CPU' });
  send('model', { model: 'dmm' });
  await wait(() => last('model')?.model === 'dmm', 'malformed metadata fallback');
  assert.equal(last('model').backend, 'MLX FP16');
  assert.equal(last('model').backendAdapter, 'Metal');
  assert.equal(timers.size, 0);


  // Stage 17: the example carries a whole fixed trace, but only due orders may enter the simulator.
  const beforeExample = snapshot();
  const demo = makeDispatchDemo('late', 'adaptive', 'original');
  const movedArrival = { ...demo, inputTrace: [demo.inputTrace[0], { ...demo.inputTrace[1], tick: 43 }] };
  send('preset', { dispatchDemo: movedArrival });
  assert.match(last('preset-error').message!, /edited/);
  assert.equal(snapshot(), beforeExample, 'a modified example partially reset the run');
  send('preset', { dispatchDemo: demo });
  await wait(() => snapshot().generation > beforeExample.generation, 'dispatch example');
  assert.equal(last<{ dispatchExample: string }>('preset-applied').dispatchExample, 'late');
  assert.equal(snapshot().tick, 0);
  assert.equal(snapshot().config.tripPolicy, 'adaptive');
  assert.equal(snapshot().config.storagePolicy, 'original');
  assert.equal(snapshot().demand.replay, true);
  assert.equal(snapshot().robots.length, 3);
  assert.equal(snapshot().stations.length, 31, 'story fixture must not change the station network');
  send('run');
  for (let tick = 1; tick <= 44; tick++) {
    const prefix = await advance();
    assert.equal(prefix.demand.orders, 1, 'future order visible before tick 44');
    assert.ok(prefix.trips.every(trip => trip.visits.every(visit => visit.orderId === 0)));
  }
  assert.equal((await advance()).demand.orders, 2, 'second order missing after tick 44');
  send('pause');
  send('trace-export');
  assert.deepEqual(last<{ trace: unknown[] }>('input-trace').trace, demo.inputTrace);
  assert.equal(timers.size, 0);

  // One operator event must not restart the run or consume another trace entry.
  send('snapshot');
  const beforeDrive = snapshot();
  const unitId = beforeDrive.robots.find(r => r.state === 'idle')!.id;
  send('control-agent', { agent: unitId });
  send('drive-agent', { agent: unitId, value: 4 });
  send('run');
  await advance();
  send('snapshot');
  assert.equal(snapshot().robots[unitId].cell, beforeDrive.robots[unitId].cell + 1);
  send('fail', { agent: unitId });
  await advance();
  send('snapshot');
  assert.equal(snapshot().robots[unitId].recovery, 'waiting');
  assert.equal(snapshot().generation, beforeDrive.generation);
  assert.equal(snapshot().tick, beforeDrive.tick + 2);
  send('pause');
  for (let i = 0; i < 3; i++) send('step');
  await wait(() => rig.delta().tick === beforeDrive.tick + 5, 'queued manual steps');
  assert.equal(timers.size, 0);
  const events = last<{ telemetry: { journal: { kind: string }[] } }>('metrics').telemetry.journal;
  assert.ok(events.some(e => e.kind === 'robot.failed'), 'breakdown missing from the live log');
  send('stop');
  assert.ok(snapshot().robots.every(r => !r.recovery));
}

export async function verifyMlx(): Promise<void> {
  const code = await bundle();
  for (const model of ['dmm', 'tmm'] as const) {
    const rig = await start(code, model, true);
    const generation = rig.snapshot().generation;
    rig.send('settings', { settings: { seed: 7, orderRate: 0, maxTripsPerStation: 1, debug: true } });
    await rig.wait(() => rig.snapshot().generation > generation, 'MLX settings');
    rig.send('order', sample);
    rig.send('run');
    for (let i = 0; i < 1000; i++) {
      const delta = await rig.advance();
      if (delta.firstError) throw new Error(model + ': ' + delta.firstError.message);
      if (delta.orders.some((o) => o.state === 'shipped')) break;
      rig.messages.length = 0;
    }
    rig.send('pause');
    rig.send('snapshot');
    const final = rig.snapshot();
    console.log(JSON.stringify({ model, inputs: rig.requests(), tick: final.tick, stats: final.stats, firstError: final.firstError }));
    assert.equal(final.firstError, null);
    assert.equal(final.stats.unitsShipped, 1, 'no shipment by horizon; inspect MAPF trajectory separately');
  }
}

// Reuse the exact same real worker harness and protocol checks for release diagnostics.
export { bundle as bundleOrdersWorker, start as startOrdersWorker };

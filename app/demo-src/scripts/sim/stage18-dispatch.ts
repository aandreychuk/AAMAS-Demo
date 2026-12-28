/** Matched stage-18 evidence with production WASM PIBT and selectable action scores. */
import { neuralScores } from './policy-pipe.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { parseArgs } from 'node:util';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { presetPalletCount } from '../../src/sim/layout.ts';
import { mulberry32, shuffled } from '../../src/sim/rng.ts';
import type { JournalEvent, Order, SimConfig, StoragePolicy, TimedOrder, Trip } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

type Policy = 'single' | 'planned' | 'adaptive';
type Config = SimConfig & { readonly tripPolicy?: Policy };
const fixedCells = [113, 93, 137, 225, 269, 357, 401, 489, 533, 621];
const ALL_SEEDS = [7, 19, 37, 71, 113];
const MILESTONE = new Set([
  'order.created', 'order.assigned', 'trip.created', 'trip.plan', 'trip.retarget', 'trip.retarget-rejected',
  'trip.grabbed', 'station.visit', 'station.visit-end', 'arm.place', 'trip.reloaded', 'trip.parking',
  'trip.done', 'box.closed', 'box.released', 'box.shipped',
]);
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const SKU = (tick: number, quantity: number, code = 'A'): TimedOrder => ({
  tick, source: 'manual', lines: [{ code, quantity }],
});
const metric = (xs: number[]) => {
  const arr = xs.slice().sort((a, b) => a - b);
  return { count: arr.length, mean: arr.length ? arr.reduce((n, x) => n + x, 0) / arr.length : null,
    p95: arr[Math.ceil(arr.length * .95) - 1] ?? null, oldest: arr.at(-1) ?? null };
};

function controlConfig(policy: Policy, arrivals: readonly TimedOrder[], stock = 12): Config {
  const initialPallets = fixedCells.slice(0, 8).map((cell, product) => ({ cell, product, remaining: product === 0 ? stock : 12 }));
  return {
    ...releaseConfig(3, { seed: 1, fillRatio: .8, maxTripsPerStation: 1, pickTicks: 3,
      storagePolicy: 'original', initialPallets, inputTrace: arrivals }),
    storageCells: fixedCells, tripPolicy: policy,
  };
}

type Life = { id: number; original: number; assigned: number; assembled: number; released: number; shipped: number; state: Order['state'] };
type CompactEvent = [tick: number, kind: string, data: JournalEvent['data']];
type TrialOptions = { milestones?: boolean; capture?: readonly number[]; prefix?: number; legacyFixed?: boolean };
function views(sim: Simulator) {
  const snap = sim.snapshot();
  return { orders: snap.orders, trips: snap.trips, stations: snap.stations, boxes: snap.boxes, pallets: snap.pallets,
    robots: snap.robots, locations: snap.locations, demand: snap.demand, stats: snap.stats };
}
function pickupJobs(sim: Simulator) {
  return [...sim.trips.values()].filter((t) => t.stage !== 'done').map(t => ({
    ...job(t), stage: t.stage, goal: t.goal, cell: sim.robots[t.robotId].cell, returnLocationId: t.returnLocationId,
    carried: sim.robots[t.robotId].palletId, inventory: sim.pallets[t.palletId].remaining,
    parkingLeases: sim.locations.filter(l => l.reservedBy === t.id).map(l => l.id),
    visits: Reflect.get(t, 'visits') ?? null, visitIndex: Reflect.get(t, 'activeVisitIndex') ?? null,
  }));
}
function job(t: Trip) {
  return { trip: t.id, robot: t.robotId, pallet: t.palletId, station: t.stationId, order: t.orderId, quantity: t.quantity };
}

function simulate(config: Config, horizon: number, options: TrialOptions = {}) {
  const sim = new Simulator(config, { debug: true });
  const mover = new ReleaseMover(values.model ? neuralScores : undefined);
  const snapshots = new Map<number, ReturnType<typeof pickupJobs>>();
  const acceptedStock = sim.pallets.map(p => ({ cell: p.cell, product: p.product, remaining: p.remaining }));
  const records = new Map<number, Life>();
  const timeline: CompactEvent[] = [];
  const issued = new Map<number, ReturnType<typeof job>>();
  const destinations = new Map<number, number>();
  const prefix: string[] = [];
  const eventCounts = Object.fromEntries([...MILESTONE].map(kind => [kind, 0]));
  const progressKinds: Record<string, number> = Object.create(null);
  // Independent of the yield policy. Count only immobile, travelling carriers
  // with unchanged trips and goals, never service or other scheduled waits.
  const waits = new Map<number, { trip: number; goal: number; ticks: number }>();
  let longestStop = 0, stopTicks12 = 0, yieldAccepted = 0;
  let idleRobots = 0, activeArms = 0, waitingForPallet = 0;
  let cursor = 0, loaded = 0, empty = 0, idle = 0, provenance = null;
  let error: string | null = null;
  let firstError: JournalEvent | null = null;
  let errorContext: JournalEvent[] = [];
  try {
    for (let tick = 0; tick < horizon; tick++) {
      if (options.capture?.includes(tick)) snapshots.set(tick, structuredClone(pickupJobs(sim)));
      sim.beforeMovement();
      if (options.legacyFixed) {
        for (const t of sim.trips.values()) {
          const fixed = issued.get(t.id);
          const current = job(t);
          if (!fixed) {
            issued.set(t.id, current);
            destinations.set(t.id, sim.stations[t.stationId].cell);
          } else {
            assert.deepEqual(current, fixed, 'fixed O/D job mutated at tick ' + tick);
            assert.equal(sim.stations[t.stationId].cell, destinations.get(t.id));
          }
          if (t.stage === 'toStation') assert.equal(t.goal, destinations.get(t.id));
        }
      }
      const cells = mover.step(sim);
      let delayed = false;
      for (const r of sim.robots) {
        if (r.state !== 'moving' || r.pinned || r.palletId < 0 || r.cell === r.goal || cells[r.id] !== r.cell) {
          waits.delete(r.id);
          continue;
        }
        const prev = waits.get(r.id);
        const ticks = prev?.trip === r.tripId && prev.goal === r.goal ? prev.ticks + 1 : 1;
        waits.set(r.id, { trip: r.tripId, goal: r.goal, ticks });
        longestStop = Math.max(longestStop, ticks);
        if (ticks >= 12) delayed = true;
      }
      if (delayed) stopTicks12++;
      for (const r of sim.robots) if (r.cell !== cells[r.id]) {
        // Check the layout directly, independently of both movement graphs.
        const exit = config.serviceApproaches?.get(r.cell);
        const entry = config.serviceApproaches?.get(cells[r.id]);
        if (exit !== undefined) assert.equal(cells[r.id], exit, 'wrong station exit at tick ' + tick);
        if (entry !== undefined) assert.equal(r.cell, entry, 'wrong station entry at tick ' + tick);
        if (r.palletId >= 0) loaded++;
        else if (r.tripId < 0) idle++;
        else empty++;
      }
      sim.afterMovement(cells);
      if (values.mode === 'load' && tick >= Math.floor(horizon / 2)) {
        for (const robot of sim.robots) if (robot.tripId < 0 && robot.relocationId === undefined) idleRobots++;
        for (const station of sim.stations) {
          if (station.state === 'transferring') activeArms++;
          if (station.state === 'waitingPallet') waitingForPallet++;
        }
      }
      for (const event of sim.journal.since(cursor)) {
        cursor = event.seq + 1;
        if (event.kind === 'movement.yield' && event.data?.accepted) yieldAccepted++;
        if (event.kind.startsWith('progress.')) progressKinds[event.kind] = (progressKinds[event.kind] ?? 0) + 1;
        if (!MILESTONE.has(event.kind)) continue;
        eventCounts[event.kind]++;
        if (options.milestones) timeline.push([event.tick, event.kind, event.data]);
        if (event.kind === 'box.shipped') {
          const id = Number(event.data?.order);
          const order = sim.orders.get(id);
          const box = order && sim.boxes.get(order.boxId);
          assert.ok(order && box && !records.has(id), 'shipment must be linked to one order / box');
          records.set(id, { id, original: order.createdAt, assigned: order.assignedAt, assembled: order.assembledAt,
            released: box.releasedAt, shipped: order.shippedAt, state: 'shipped' });
        }
      }
      if (tick < (options.prefix ?? 0)) prefix.push(sha(views(sim)));
      if (sim.journal.firstError) throw new Error(sim.journal.firstError.message);
    }
    assert.deepEqual(sim.exportInputTrace(), config.inputTrace!.filter(r => r.tick < horizon), 'accepted replay differs from external input');
    assert.deepEqual(checkInvariants(sim), []);
    assert.equal(records.size, sim.stats.ordersShipped, 'lost or duplicate shipments');
    provenance = sha(sim.exportInputTrace());
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
    firstError = sim.journal.firstError;
    errorContext = firstError ? sim.journal.firstErrorContext : sim.journal.since(Math.max(0, cursor - 10));
  }
  const tails: Life[] = [...sim.orders.values()].filter(o => o.shippedAt < 0).map(o => ({
    id: o.id, original: o.createdAt, assigned: o.assignedAt, assembled: o.assembledAt,
    released: sim.boxes.get(o.boxId)?.releasedAt ?? -1, shipped: -1, state: o.state,
  }));
  const shipped = [...records.values()].sort((a, b) => a.id - b.id);
  const completedAssembly = [...shipped, ...tails].filter(o => o.assembled >= 0);
  const stats = { ...sim.stats };
  return {
    tick: sim.tick, expectedTicks: horizon, policy: config.tripPolicy, storagePolicy: config.storagePolicy, seed: config.seed,
    initialStock: sha(acceptedStock), initialLayout: sha({ storage: config.storageCells, starts: config.robotStarts, stations: config.stationCells }),
    originalInput: sha(config.inputTrace), acceptedInput: provenance, accepted: stats.ordersCreated,
    counts: { assembled: stats.ordersAssembled, shipped: stats.ordersShipped,
      acceptedOrders: stats.ordersCreated, unshipped: tails.length, unassembled: tails.filter(o => o.assembled < 0).length,
      onBelt: tails.filter(o => o.state === 'onBelt').length, picks: eventCounts['arm.place'],
      lifts: eventCounts['trip.grabbed'], stationVisits: eventCounts['station.visit'], completedVisits: eventCounts['station.visit-end'], reloads: stats.reloads,
      tripsCreated: stats.tripsCreated, tripsDone: stats.tripsDone, redirects: eventCounts['trip.retarget'],
      declined: eventCounts['trip.retarget-rejected'], parksChosen: eventCounts['trip.parking'],
      shippedPer1000: stats.ordersShipped * 1000 / Math.max(sim.tick, 1) },
    latency: { assembly: metric(completedAssembly.map(l => l.assembled - l.original)), shipping: metric(shipped.map(l => l.shipped - l.original)),
      belt: metric(shipped.map(l => l.shipped - l.released)), unshippedAge: metric(tails.map(l => sim.tick - l.original)),
      onBeltAge: metric(tails.filter(l => l.state === 'onBelt').map(l => sim.tick - l.original)) },
    movement: { total: loaded + empty + idle, loaded, empty: empty + idle, idle, emptyWorking: empty, wasmBytes: mover.bytes,
      longestStop, stopTicks12, yieldAttempts: mover.recoveries, yieldAccepted },
    inventory: sim.inventoryTotals(), events: eventCounts, progress: progressKinds,
    error, firstError, errorContext, issued: [...issued.values()], prefix, timeline,
    snapshots: Object.fromEntries(snapshots), shipped, tails,
    ...(values.mode === 'load' && { secondHalf: { idleRobots, activeArms, waitingForPallet, stations: sim.stations.length } }),
  };
}

function comparable(run: ReturnType<typeof simulate>) {
  assert.equal(run.error, null, JSON.stringify({ seed: run.seed, policy: run.policy, at: run.tick, error: run.error, first: run.firstError, context: run.errorContext }));
  assert.equal(run.tick, run.expectedTicks);
  assert.equal(run.counts.shipped + run.counts.unshipped, run.accepted);
  return run;
}
function control(policy: Policy, arrivals: readonly TimedOrder[], stock = 12, prefix = 0, parking: StoragePolicy = 'original') {
  return comparable(simulate({ ...controlConfig(policy, arrivals, stock), storagePolicy: parking }, 180, { milestones: true,
    capture: [0, 40, 41, 42, 43, 44, 45, 56, 57, 58, 59, 60, 102, 152], prefix, legacyFixed: policy === 'single' }));
}

function baseline() {
  const late = control('single', [SKU(0, 2), SKU(44, 1)]);
  const stockTwo = control('single', [SKU(0, 2), SKU(44, 1)], 2);
  assert.deepEqual(late.shipped.map(o => o.shipped), [60, 102], 'legacy baseline arrival/shipment regression');
  assert.deepEqual(stockTwo.shipped.map(o => o.shipped), [60, 152], 'legacy unload-reload regression');
  assert.equal(stockTwo.counts.reloads, 1);
  assert.equal(late.issued.length, 2);
  assert.ok(late.snapshots[44].some(t => t.robot === 1 && t.cell === 126 && t.goal === 113 && t.stage === 'toStorage'));
  const early = control('single', [SKU(0, 2), SKU(0, 1)]);
  const park = control('single', [SKU(0, 2), SKU(57, 1)]);
  assert.ok(park.snapshots[57].some(t => t.stage === 'park'));
  const three = control('single', [SKU(0, 1), SKU(0, 1), SKU(0, 1)]);
  return { early, late, stockTwo, park, three };
}

function checks() {
  const fixed = baseline();
  const jobs = (run: ReturnType<typeof control>) => run.timeline.filter(([, kind]) => kind === 'station.visit').map(([, , d]) => d!);
  const solitary = { single: control('single', [SKU(0, 1)]), planned: control('planned', [SKU(0, 1)]),
    adaptive: control('adaptive', [SKU(0, 1)]) };
  for (const result of Object.values(solitary)) {
    assert.equal(result.counts.stationVisits, 1);
    assert.equal(result.counts.lifts, 1);
    assert.equal(result.counts.shipped, 1);
    assert.equal(result.events['box.released'], 1);
  }
  const early = { planned: control('planned', [SKU(0, 2), SKU(0, 1)]),
    adaptive: control('adaptive', [SKU(0, 2), SKU(0, 1)]) };
  assert.ok(early.planned.counts.lifts < fixed.early.counts.lifts, 'planned routing must avoid the second lift for the t0 arrivals');
  assert.equal(early.planned.counts.shipped, 2);
  assert.equal(early.planned.counts.redirects, 0);
  assert.equal(new Set(jobs(early.planned).map(d => d.trip)).size, 1);
  assert.deepEqual(early.planned.timeline.filter(([, kind]) => kind === 'trip.plan'),
    early.adaptive.timeline.filter(([, kind]) => kind === 'trip.plan'), 'C and B must issue the same initial plan');
  const late = { planned: control('planned', [SKU(0, 2), SKU(44, 1)], 12, 44),
    adaptive: control('adaptive', [SKU(0, 2), SKU(44, 1)], 12, 44) };
  assert.equal(late.planned.counts.redirects, 0, 'planned never attaches a late arrival');
  assert.equal(late.planned.counts.lifts, fixed.late.counts.lifts);
  assert.equal(late.adaptive.counts.redirects, 1, 'eligible late arrival must trigger one adaptive redirect');
  assert.equal(late.adaptive.counts.lifts, 1);
  assert.equal(late.adaptive.counts.shipped, 2);
  assert.ok(late.adaptive.timeline.some(([tick, kind]) => tick === 44 && kind === 'trip.retarget'));
  assert.ok(late.adaptive.snapshots[44].some(t => t.robot === 1 && t.cell === 126 && t.goal === 113 && t.stage === 'toStorage'));
  assert.ok(late.adaptive.snapshots[45].some(t => t.robot === 1 && t.goal === 129 && t.stage === 'toStation'), 'adaptive target must be station cell 129');
  assert.deepEqual(late.adaptive.snapshots[44][0].parkingLeases, late.adaptive.snapshots[45][0].parkingLeases,
    'Original should keep its owned home while the pallet remains carried');
  assert.equal(late.adaptive.snapshots[45][0].parkingLeases.length, 1);

  const nearest = control('adaptive', [SKU(0, 2), SKU(41, 1)], 12, 0, 'nearest');
  assert.equal(nearest.counts.redirects, 1, 'Nearest must permit the same physical reuse with dynamic parking');
  assert.equal(nearest.snapshots[41][0].parkingLeases.length, 1);
  assert.deepEqual(nearest.snapshots[42][0].parkingLeases, [], 'Nearest must give up its old lease when redirected');
  assert.equal(nearest.counts.shipped, 2);

  const twice = control('adaptive', [SKU(0, 2), SKU(44, 1), SKU(58, 1)]);
  assert.equal(twice.counts.redirects, 2);
  assert.deepEqual(twice.timeline.filter(([, kind]) => kind === 'trip.retarget').map(([tick]) => tick), [44, 58]);
  assert.equal(twice.counts.lifts, 1);
  assert.equal(twice.counts.shipped, 3);
  assert.equal(new Set(jobs(twice).map(d => d.trip)).size, 1);
  assert.equal(new Set(jobs(twice).map(d => d.station)).size, 3);

  const alternative = control('adaptive', [SKU(0, 2), SKU(44, 1, 'B')], 12, 44);
  const delayed = control('adaptive', [SKU(0, 2), SKU(57, 1)], 12, 44);
  assert.deepEqual(late.adaptive.prefix, alternative.prefix, 'changing future SKU must not alter past state');
  assert.deepEqual(late.adaptive.prefix, delayed.prefix, 'changing future arrival tick must not alter past state');
  assert.ok(delayed.snapshots[57].some(t => t.stage === 'park'));
  assert.equal(delayed.counts.redirects, 0, 'cannot redirect a pinned park');
  assert.equal(delayed.counts.shipped, 2);
  assert.equal(delayed.counts.lifts, 2);
  assert.ok(delayed.timeline.some(([tick, kind, event]) => tick === 57 && kind === 'trip.retarget-rejected'
    && event?.reason === 'protected-operation'));
  assert.equal(alternative.counts.redirects, 0, 'different SKU cannot use the in-flight loaded pallet');
  const reload = control('adaptive', [SKU(0, 2), SKU(44, 1)], 2);
  assert.equal(reload.counts.shipped, 2);
  assert.equal(reload.counts.reloads, 1);
  assert.ok(reload.timeline.some(([, kind]) => kind === 'trip.reloaded'));
  assert.ok(reload.timeline.some(([tick, kind, event]) => tick === 44 && kind === 'trip.retarget-rejected'
    && event?.reason === 'protected-operation'));
  const midArm = control('adaptive', [SKU(0, 2), SKU(34, 1)]);
  assert.equal(midArm.counts.shipped, 2);
  assert.equal(midArm.counts.redirects, 0);
  assert.ok(midArm.timeline.some(([tick, kind, event]) => tick === 34 && kind === 'trip.retarget-rejected'
    && event?.reason === 'protected-operation'));
  const visits = [SKU(0, 1), SKU(0, 1), SKU(0, 1)];
  const three = { planned: control('planned', visits), adaptive: control('adaptive', visits) };
  for (const result of Object.values(three)) {
    assert.equal(result.counts.shipped, 3);
    assert.equal(result.counts.lifts, 1);
    assert.equal(new Set(jobs(result).map(x => x.station)).size, 3);
    assert.equal(new Set(jobs(result).map(x => x.trip)).size, 1);
    const sent = result.timeline.filter(([, kind]) => kind === 'station.visit');
    assert.ok(!result.timeline.some(([tick, kind]) => tick > sent[0][0] && tick < sent.at(-1)![0] && kind === 'trip.done'));
  }
  return { fixed, solitary, early, late, future: { alternative, delayed }, reload, midArm, nearest, twice, three };
}

const { values } = parseArgs({ options: {
  model: { type: 'string' },
  mode: { type: 'string', default: 'checks' }, horizon: { type: 'string', default: '600' },
  seed: { type: 'string', multiple: true }, profile: { type: 'string', multiple: true },
  'include-planned': { type: 'boolean', default: false }, output: { type: 'string' },
  'resume-from': { type: 'string', default: '0' },
} });
if (values.model !== undefined) {
  assert.ok(!process.stdout.isTTY && !process.stdin.isTTY && (values.mode === 'matched' || values.mode === 'load') &&
    values.output && ['dmm', 'tmm'].includes(values.model),
    'Use stage18_neural.py for matched neural runs');
}
const compute = { movement: 'production WASM PIBT + ' + (values.model ?? 'local BFS') + ' action scores',
  model: values.model ?? null, renderer: null, debug: true, cpu: cpus()[0]?.model,
  platform: process.platform, arch: process.arch, node: process.version };
function write(obj: unknown) {
  if (!values.output) return;
  const temp = values.output + '.part';
  writeFileSync(temp, JSON.stringify(obj, null, 2) + '\n');
  renameSync(temp, values.output);
}

function printControls(result: ReturnType<typeof baseline> | ReturnType<typeof checks>, prefix = '') {
  for (const [label, value] of Object.entries(result)) {
    if ('shipped' in value) {
      console.log(JSON.stringify({ case: prefix + label, policy: value.policy, counts: value.counts, shippedAt: value.shipped.map((o: Life) => o.shipped) }));
    } else printControls(value as ReturnType<typeof baseline>, prefix + label + '/');
  }
}

const profiles = ['overlap-high', 'overlap-mid', 'overlap-low'] as const;
type Profile = typeof profiles[number];
const overlap = (trace: readonly TimedOrder[]) => {
  // Fraction of pairs of neighboring orders sharing at least one SKU, within a 40-tick window.
  let pairs = 0, shared = 0;
  for (let i = 0; i < trace.length; i++) for (let j = i + 1; j < trace.length && trace[j].tick - trace[i].tick <= 40; j++) {
    pairs++;
    const products = new Set(trace[i].lines.map(l => 'code' in l ? l.code : l.product));
    if (trace[j].lines.some(l => products.has('code' in l ? l.code : l.product))) shared++;
  }
  return { pairs, shared, fraction: pairs ? shared / pairs : null };
};
const traceShape = (trace: TimedOrder[]) => trace.map(o => [o.tick, ...o.lines.map(l => l.quantity).sort((a, b) => a - b)]);

function matched() {
  const horizon = Number(values.horizon);
  assert.ok(Number.isSafeInteger(horizon) && horizon >= 30 && horizon <= 10000, 'horizon 30–10000');
  const seeds = values.seed?.map(Number) ?? ALL_SEEDS;
  assert.ok(seeds.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff), 'uint32 seeds');
  assert.equal(new Set(seeds).size, seeds.length, 'duplicate seeds');
  const selected = (values.profile ?? profiles) as readonly Profile[];
  assert.ok(selected.every(p => profiles.includes(p)), 'unknown profile');
  assert.equal(new Set(selected).size, selected.length, 'duplicate profile');
  const policies: Policy[] = values['include-planned'] ? ['single', 'planned', 'adaptive'] : ['single', 'adaptive'];
  const park: StoragePolicy[] = ['original', 'nearest'];
  const robots = 16, cutoff = Math.floor(horizon * .7);
  const common = { fillRatio: .85, productCount: 16, maxTripsPerStation: 1, pickTicks: 3, orderRate: 150, orderMinLines: 2, orderMaxLines: 4 };
  const initial: Record<number, { stock: Array<{cell: number; product: number; remaining: number}>; storage: readonly number[]; starts: readonly number[];
    stations: readonly number[]; width: number; height: number }> = Object.create(null);
  const inputs = seeds.flatMap(seed => {
    const groups = selected.map(profile => {
      // The overlap preset varies only SKU sampling weights. Dispatch never sees these future rows.
      const state = releaseConfig(robots, { ...common, seed, demandPreset: profile });
      const cells = [...state.storageCells].sort((a, b) => a - b);
      const initialPallets = shuffled(cells, mulberry32(seed)).slice(0, presetPalletCount(cells.length, state.fillRatio)).sort((a, b) => a - b)
        .map((cell, index) => ({ cell, product: index % state.productCount, remaining: state.palletCapacity }));
      const base = { ...state, initialPallets };
      assert.equal(base.productCount, 16, 'catalog did not accept proposed active count');
      const trace = generatedInputTrace(base, cutoff);
      if (!initial[seed]) {
        const sim = new Simulator(base);
        initial[seed] = { stock: sim.pallets.map(p => ({ cell: p.cell, product: p.product, remaining: p.remaining })),
          storage: base.storageCells, starts: base.robotStarts, stations: base.stationCells, width: base.width, height: base.height };
      }
      return { seed, profile, base, trace, sha256: sha(trace), context: overlap(trace), shape: traceShape(trace) };
    });
    for (const group of groups.slice(1)) assert.deepEqual(group.shape, groups[0].shape, 'overlap changed arrival times or order sizes');
    return groups;
  });
  const metadata = { schema: 'demo-aamas/stage18-matched-v1', compute, horizon, cutoff, robots, common, policies, park,
    initial, inputs: inputs.map(({ base: _base, ...input }) => input) };
  type Trial = ReturnType<typeof simulate> & { profile: Profile };
  const runs: Trial[] = [];
  function report(complete: boolean) {
    const contrasts = seeds.flatMap(seed => selected.flatMap(profile => {
      const cell = (policy: Policy, storage: StoragePolicy) => runs.find(r =>
        r.profile === profile && r.seed === seed && r.policy === policy && r.storagePolicy === storage);
      const A = cell('single', 'original'), B = cell('single', 'nearest'), C = cell('adaptive', 'original'), D = cell('adaptive', 'nearest');
      if (!A || !B || !C || !D) return [];
      const good = [A, B, C, D].every(r => !r.error && r.tick === horizon);
      const delta = (a: Trial, b: Trial) => ({
        shipped: a.counts.shipped - b.counts.shipped, lifts: a.counts.lifts - b.counts.lifts,
        remaining: a.counts.unshipped - b.counts.unshipped, movement: a.movement.total - b.movement.total,
        meanShip: a.latency.shipping.mean === null || b.latency.shipping.mean === null ? null : a.latency.shipping.mean - b.latency.shipping.mean,
        p95Ship: a.latency.shipping.p95 === null || b.latency.shipping.p95 === null ? null : a.latency.shipping.p95 - b.latency.shipping.p95,
        maxPendingAge: a.latency.unshippedAge.oldest === null || b.latency.unshippedAge.oldest === null ? null
          : a.latency.unshippedAge.oldest - b.latency.unshippedAge.oldest,
      });
      const P = cell('planned', 'original'), Q = cell('planned', 'nearest');
      return [{ seed, profile, comparable: good, adaptiveAtOriginal: delta(C, A), adaptiveAtNearest: delta(D, B),
        plannedAtOriginal: P && !P.error ? delta(P, A) : null, adaptiveVsPlannedAtOriginal: P && !P.error ? delta(C, P) : null,
        plannedAtNearest: Q && !Q.error ? delta(Q, B) : null, adaptiveVsPlannedAtNearest: Q && !Q.error ? delta(D, Q) : null, nearestAtSingle: delta(B, A),
        nearestAtAdaptive: delta(D, C), interactionShipped: D.counts.shipped - B.counts.shipped - C.counts.shipped + A.counts.shipped }];
    }));
    return { ...metadata, complete, runs, contrasts };
  }
  for (const input of inputs) for (const storagePolicy of park) for (const tripPolicy of policies) {
    let result: Trial;
    try {
      const trial = simulate({ ...input.base, storagePolicy, tripPolicy, inputTrace: input.trace }, horizon, { legacyFixed: tripPolicy === 'single' });
      result = { ...trial, profile: input.profile };
      if (!result.error) {
        assert.equal(result.acceptedInput, input.sha256, 'replayed trace hash differs');
        const paired = runs.find(r => r.seed === input.seed);
        if (paired) {
          assert.equal(result.initialStock, paired.initialStock, 'matched stock differs');
          assert.equal(result.initialLayout, paired.initialLayout, 'matched layout/starts differ');
        }
      }
    } catch (failure) {
      write({ ...report(false), failure: { seed: input.seed, profile: input.profile, tripPolicy, storagePolicy, reason: String(failure) } });
      throw failure;
    }
    runs.push(result);
    if (values.model && result.error) {
      write(report(false));
      throw new Error(result.error);
    }
    if (!values.model) console.log(JSON.stringify({ seed: input.seed, profile: input.profile, tripPolicy, storagePolicy, overlap: input.context.fraction,
      ...result.counts, shippingMean: result.latency.shipping.mean, shippingP95: result.latency.shipping.p95,
      pendingMeanAge: result.latency.unshippedAge.mean, oldestAge: result.latency.unshippedAge.oldest,
      emptyMoves: result.movement.empty, loadedMoves: result.movement.loaded, error: result.error }));
    write(report(false)); // Keep all unsuccessful horizons and earlier observations if interrupted.
  }
  const failed = runs.filter(r => r.error || r.tick !== horizon);
  write(report(true));
  if (!values.model) console.log(runs.length + ' fixed horizons, ' + failed.length + ' invalid, ' + runs.filter(r => r.counts.unshipped > 0).length + ' with unshipped tail');
  process.exitCode = Number(failed.length > 0);
}

/** Keep demand enabled until the last tick, including the measurement window. */
function continuousLoad() {
  const horizon = Number(values.horizon);
  assert.ok(Number.isSafeInteger(horizon) && horizon >= 30 && horizon <= 10000);
  const spec = JSON.parse(readFileSync(new URL('./stage18-load.json', import.meta.url), 'utf8')) as {
    robots: number;
    common: Pick<SimConfig, 'fillRatio' | 'maxTripsPerStation' | 'pickTicks' | 'orderMinLines' | 'orderMaxLines'
      | 'storagePolicy' | 'orderStrategy' | 'palletStrategy' | 'dispatchStrategy'>;
    cases: Pick<SimConfig, 'productCount' | 'orderRate' | 'tripPolicy' | 'demandPreset'>[];
  };
  const seeds = values.seed?.map(Number) ?? ALL_SEEDS;
  assert.ok(seeds.every(n => Number.isSafeInteger(n) && n >= 0 && n <= 0xffffffff) && new Set(seeds).size === seeds.length);
  const runs: Array<ReturnType<typeof simulate> & { inputTrace: readonly TimedOrder[]; shape: string }> = [];
  const report = { schema: 'demo-aamas/stage18-load-v1', compute, horizon, ...spec, runs, complete: false };
  const offset = Number(values['resume-from']);
  assert.ok(Number.isSafeInteger(offset) && offset >= 0 && offset <= spec.cases.length);
  if (offset) {
    assert.ok(values.output && seeds.length === 1);
    const saved = JSON.parse(readFileSync(values.output, 'utf8')) as typeof report;
    for (const key of ['compute', 'common', 'schema', 'horizon', 'robots'] as const)
      assert.deepEqual(saved[key], report[key], 'incompatible checkpoint: ' + key);
    assert.deepEqual(saved.cases.slice(0, offset), spec.cases.slice(0, offset));
    assert.ok(saved.runs.length >= offset);
    runs.push(...saved.runs.slice(0, offset));
  }
  for (const seed of seeds) {
    const shapes = new Map<number, string>();
    for (const [index, scenario] of spec.cases.entries()) {
      const config = releaseConfig(spec.robots, { ...spec.common, ...scenario, seed });
      const inputTrace = generatedInputTrace(config, horizon);
      const shape = sha(traceShape(inputTrace));
      if (shapes.has(config.orderRate)) assert.equal(shape, shapes.get(config.orderRate), 'order timing or size changed');
      shapes.set(config.orderRate, shape);
      if (index < offset) {
        const prior = runs[index];
        assert.ok(!prior.error && prior.tick === horizon && prior.seed === seed && prior.shape === shape);
        assert.deepEqual(prior.inputTrace, inputTrace);
        assert.equal(prior.originalInput, sha(inputTrace));
        assert.equal(prior.acceptedInput, prior.originalInput);
        for (const key of Object.keys(scenario) as (keyof typeof scenario)[]) assert.equal(prior[key], scenario[key]);
        continue;
      }
      const trial = simulate({ ...config, inputTrace }, horizon);
      runs.push({ ...trial, ...scenario, shape, inputTrace });
      write(report);
      if (trial.error) throw new Error(trial.error);
      if (!values.model) console.log(seed, scenario, trial.counts.shipped, '/', trial.accepted);
    }
  }
  write({ ...report, complete: true });
}

if (values.mode === 'load') continuousLoad();
else if (values.mode === 'baseline' || values.mode === 'checks') {
  const result = values.mode === 'baseline' ? baseline() : checks();
  write({ schema: 'demo-aamas/stage18-controls-v1', compute, controls: result });
  printControls(result);
} else {
  assert.equal(values.mode, 'matched');
  matched();
}

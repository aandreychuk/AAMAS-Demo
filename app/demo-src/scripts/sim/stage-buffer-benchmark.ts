/** Exact High Demand warehouse profile with the reported rate, staging A/B, using production WASM + BFS. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { DEFAULT_INBOUND } from '../../src/sim/inbound.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const { values } = parseArgs({ options: {
  'ramp-from': { type: 'string' }, 'change-at': { type: 'string', default: '50' },
  capacity: { type: 'string' }, 'switch-to-uniform': { type: 'boolean', default: false },
  inbound: { type: 'boolean', default: false }, uniform: { type: 'boolean', default: false },
  seed: { type: 'string', multiple: true }, horizon: { type: 'string', default: '1200' },
  rate: { type: 'string', default: '200' }, 'arrivals-until': { type: 'string' }, staging: { type: 'string', default: 'both' }, k: { type: 'string', default: '1' },
} });
const horizon = Number(values.horizon), rate = Number(values.rate), k = Number(values.k);
const arrivalsUntil = Number(values['arrivals-until'] ?? horizon);
const startRate = values['ramp-from'] === undefined ? undefined : Number(values['ramp-from']);
const changeAt = Number(values['change-at']);
const seeds = values.seed?.map(Number) ?? [7, 19, 43];
const isInt = (x: number, max: number) => Number.isInteger(x) && x >= 0 && x <= max;
assert.ok(isInt(horizon, 20000) && horizon >= 1 && isInt(rate, 10000) && isInt(k, 3) && k >= 1
  && isInt(arrivalsUntil, horizon) && seeds.every(seed => isInt(seed, 0xffffffff)), 'Invalid horizon, rate, K, seed or arrival cutoff');

const inbound = values.capacity !== undefined ? { ...DEFAULT_INBOUND, capacity: Number(values.capacity) }
  : values.inbound ? DEFAULT_INBOUND : undefined;
if (values['switch-to-uniform']) {
  assert.ok(startRate !== undefined && !values.uniform, 'Use --switch-to-uniform with --ramp-from and start with the default demand mix');
}
if (startRate !== undefined) {
  assert.ok(inbound && arrivalsUntil === horizon && isInt(startRate, 10000) && isInt(changeAt, horizon - 1),
    'Use --ramp-from with --inbound or --capacity, a change tick inside the run and continuous arrivals');
}
const traces = new Map<number, string>();
assert.ok(values.staging === 'off' || values.staging === 'on' || values.staging === 'both', '--staging must be off, on, or both');
const variants = values.staging === 'both' ? [false, true] : [values.staging === 'on'];
for (const seed of seeds) for (const stageNextPallet of variants) {
  const common = releaseConfig(100, { seed, maxTripsPerStation: k, fillRatio: 0.85, productCount: 32,
    inbound,
    orderRate: startRate ?? rate, demandPreset: values.uniform ? 'uniform' : 'overlap-high', orderStrategy: 'fifo', palletStrategy: 'greedy',
    dispatchStrategy: 'greedy', storagePolicy: 'nearest', tripPolicy: 'adaptive', pickTicks: 5 });
  const replay = startRate === undefined ? generatedInputTrace(common, arrivalsUntil) : undefined;
  const config = { ...common, inputTrace: replay, stageNextPallet };
  const sim = new Simulator(config, { debug: true });
  const movement = new ReleaseMover();
  const wait: Record<string, number> = {};
  const priority: Record<string, number> = { service: 5, toStation: 4, grab: 3, holding: 2, toPallet: 1, futureReservedVisit: 0 };
  let overdueExits = 0, exits = 0;
  let peakCommitted = 0, waitingForSpaceTicks = 0, waitingStockTicks = 0;
  let unassignedRobotTicks = 0, activeArmTicks = 0, awaitingPalletTicks = 0, waitEpisodes = 0;
  let completedWaitTicks = 0, journalSeq = 0, peakBuffers = 0;
  const started = new Map<number, number>();
  const releasedDwell: number[] = [];
  const bufferCells = new Set<number>();
  let stationOpenWhileStagedTravelTicks = 0;
  const observedWaitStart = new Map<number, number>();
  for (let i = 0; i < horizon; i++) {
    if (startRate !== undefined && i === changeAt) {
      sim.setDemand({ ...sim.generator.settings(i), orderRate: rate,
        ...(values['switch-to-uniform'] && { demandPreset: 'uniform' as const }) });
    }
    sim.beforeMovement();
    sim.afterMovement(movement.step(sim));
    if (sim.supply) {
      const buffer = sim.supply.buffer;
      peakCommitted = Math.max(peakCommitted, buffer.settings.capacity - buffer.free);
      if (buffer.waitingForSpace) waitingForSpaceTicks++;
      if (sim.stats.ordersWaitingStock) waitingStockTicks++;
    }
    for (const event of sim.journal.since(journalSeq)) {
      journalSeq = event.seq + 1;
      if (event.kind === 'box.shipped') {
        const age = event.data?.age;
        assert.ok(typeof age === 'number');
        if (age > sim.operations.settings.deadline) overdueExits++;
        exits++;
      }
      const trip = event.data?.trip, cell = event.data?.cell;
      if (typeof trip !== 'number') continue;
      if (event.kind === 'trip.staging-start') {
        started.set(trip, event.tick);
        if (typeof cell === 'number') bufferCells.add(cell);
      }
      if (event.kind === 'trip.staging-release') {
        assert.ok(started.has(trip), 'staging release without start');
        releasedDwell.push(event.tick - started.get(trip)!);
        started.delete(trip);
      }
    }
    peakBuffers = Math.max(peakBuffers, started.size);
    assert.equal(sim.journal.firstError, null, JSON.stringify(sim.journal.firstErrorContext));
    const pending = new Map<number, string>();
    for (const trip of sim.trips.values()) {
      if (trip.finishedAt >= 0) continue;
      for (const visit of trip.visits) {
        if (visit.state === 'done') continue;
        const candidate = visit.id === trip.activeVisitIndex ? trip.stage : 'futureReservedVisit';
        const rank = priority[candidate];
        const old = pending.get(visit.stationId);
        if (rank !== undefined && (old === undefined || rank > priority[old])) pending.set(visit.stationId, candidate);
      }
    }
    unassignedRobotTicks += sim.robots.filter(robot => robot.tripId < 0 && robot.relocationId === undefined).length;
    for (const trip of sim.trips.values()) {
      if (trip.finishedAt < 0 && started.has(trip.id) && sim.stations[trip.stationId].state === 'waitingPallet'
        && (trip.stage !== 'toStation' || sim.robots[trip.robotId].cell !== trip.goal)) stationOpenWhileStagedTravelTicks++;
    }
    for (const station of sim.stations) {
      if (station.state === 'transferring') activeArmTicks++;
      if (station.state !== 'waitingPallet') {
        const start = observedWaitStart.get(station.id);
        if (start !== undefined) {
          completedWaitTicks += i - start;
          waitEpisodes++;
          observedWaitStart.delete(station.id);
        }
        continue;
      }
      if (!observedWaitStart.has(station.id)) observedWaitStart.set(station.id, i);
      awaitingPalletTicks++;
      const reason = pending.get(station.id) ?? ('noAssignedVisit:' + (sim.orders.get(station.orderId)?.waitReason ?? 'unknown'));
      wait[reason] = (wait[reason] ?? 0) + 1;
    }
  }
  const input = sim.exportInputTrace();
  if (replay) assert.deepEqual(input, replay);
  const inputSha = createHash('sha256').update(JSON.stringify(input)).digest('hex');
  if (traces.has(seed)) assert.equal(inputSha, traces.get(seed), 'arrival stream changed across staging policies');
  traces.set(seed, inputSha);
  assert.deepEqual(checkInvariants(sim), []);
  assert.equal(Object.values(wait).reduce((sum, count) => sum + count, 0), awaitingPalletTicks);
  assert.equal(exits, sim.stats.ordersShipped);
  const now = sim.operations.report(sim).now;
  const report = sim.measurements.report();
  const progress = sim.progress.current(sim);
  console.log(JSON.stringify({
    driver: 'production WASM PIBT, BFS action preferences (not neural inference)',
    seed, stageNextPallet, agents: sim.robots.length, products: common.productCount, horizon, arrivalsUntil, rate, k,
    inbound: config.inbound, demand: config.demandPreset, queued: now.queued, deadline: now.target,
    overdueOpen: now.late, overdueExits, fractionLate: exits ? overdueExits / exits : null,
    ...(inbound && { peakCommitted, waitingForSpaceTicks, waitingStockTicks }),
    inputSha, ...(startRate !== undefined && { startRate, changeAt, targetDemand: sim.generator.settings(horizon).demandPreset }),
    arrivals: input.length, shipped: sim.stats.ordersShipped, assembled: sim.stats.ordersAssembled,
    unshipped: report.unshipped, meanShippingTicks: report.total.meanShippingTicks, p95ShippingTicks: report.total.p95ShippingTicks,
    fleet: { meanUnassignedRobots: unassignedRobotTicks / horizon, unassignedRobotTicks, unassignedNow: sim.robots.filter(robot => robot.tripId < 0 && robot.relocationId === undefined).length,
      emptyCells: report.total.emptyCells, loadedCells: report.total.cells - report.total.emptyCells },
    staging: { started: releasedDwell.length + started.size, released: releasedDwell.length, openAtHorizon: started.size,
      distinctCells: bufferCells.size, peakBuffers, stationOpenWhileStagedTravelTicks,
      pending: [...started.entries()].map(([tripId, tick]) => {
        const t = sim.trips.get(tripId)!;
        return { tripId, age: horizon - tick, stage: t.stage, goal: t.goal, cell: sim.robots[t.robotId].cell };
      }).sort((a, b) => b.age - a.age),
      meanStartToReleaseTicks: releasedDwell.length ? releasedDwell.reduce((sum, x) => sum + x, 0) / releasedDwell.length : null },
    stations: { count: sim.stations.length, activeArmTicks, awaitingPalletTicks, meanAwaitingPalletArms: awaitingPalletTicks / horizon,
      waitEpisodes, meanCompletedWaitTicks: waitEpisodes ? completedWaitTicks / waitEpisodes : null,
      openWaitAges: [...observedWaitStart.values()].map(start => horizon - start).sort((a, b) => b - a), wait },
    progress: { recoveryAttempts: movement.recoveries, movementDelays: progress.movementDelays, assignmentErrors: progress.assignmentErrors,
      longestWithoutAdvance: progress.longestWithoutAdvance, withoutMaterialProgress: progress.withoutMaterialProgress },
  }));
}

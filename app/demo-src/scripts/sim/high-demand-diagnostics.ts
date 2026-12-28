/** Exact High Demand warehouse profile with the reported rate, using production WASM + BFS. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { parseArgs } from 'node:util';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const { values } = parseArgs({ options: {
  seed: { type: 'string', multiple: true }, horizon: { type: 'string', default: '1200' },
  rate: { type: 'string', default: '200' }, 'arrivals-until': { type: 'string' }, k: { type: 'string', default: '1' },
} });
const horizon = Number(values.horizon), rate = Number(values.rate), k = Number(values.k);
const arrivalsUntil = Number(values['arrivals-until'] ?? horizon);
const seeds = values.seed?.map(Number) ?? [7, 19, 43];
const isInt = (x: number, max: number) => Number.isInteger(x) && x >= 0 && x <= max;
assert.ok(isInt(horizon, 20000) && horizon >= 1 && isInt(rate, 10000) && isInt(k, 3) && k >= 1
  && isInt(arrivalsUntil, horizon) && seeds.every(seed => isInt(seed, 0xffffffff)), 'Invalid horizon, rate, K, seed or arrival cutoff');

for (const seed of seeds) {
  const common = releaseConfig(100, { seed, maxTripsPerStation: k, fillRatio: 0.85, productCount: 32,
    orderRate: rate, demandPreset: 'overlap-high', orderStrategy: 'fifo', palletStrategy: 'greedy',
    dispatchStrategy: 'greedy', storagePolicy: 'nearest', tripPolicy: 'adaptive', pickTicks: 5 });
  const input = generatedInputTrace(common, arrivalsUntil);
  const sim = new Simulator({ ...common, inputTrace: input }, { debug: true });
  const movement = new ReleaseMover();
  const wait: Record<string, number> = {};
  const priority: Record<string, number> = { service: 5, toStation: 4, grab: 3, holding: 2, toPallet: 1, futureReservedVisit: 0 };
  let unassignedRobotTicks = 0, activeArmTicks = 0, awaitingPalletTicks = 0;
  for (let i = 0; i < horizon; i++) {
    sim.beforeMovement();
    sim.afterMovement(movement.step(sim));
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
    for (const station of sim.stations) {
      if (station.state === 'transferring') activeArmTicks++;
      if (station.state !== 'waitingPallet') continue;
      awaitingPalletTicks++;
      const reason = pending.get(station.id) ?? ('noAssignedVisit:' + (sim.orders.get(station.orderId)?.waitReason ?? 'unknown'));
      wait[reason] = (wait[reason] ?? 0) + 1;
    }
  }
  assert.deepEqual(sim.exportInputTrace(), input);
  assert.deepEqual(checkInvariants(sim), []);
  assert.equal(Object.values(wait).reduce((sum, count) => sum + count, 0), awaitingPalletTicks);
  const report = sim.measurements.report();
  const progress = sim.progress.current(sim);
  console.log(JSON.stringify({
    driver: 'production WASM PIBT, BFS action preferences (not neural inference)',
    seed, agents: sim.robots.length, products: common.productCount, horizon, arrivalsUntil, rate, k,
    inputSha: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
    arrivals: input.length, shipped: sim.stats.ordersShipped, assembled: sim.stats.ordersAssembled,
    unshipped: report.unshipped, meanShippingTicks: report.total.meanShippingTicks, p95ShippingTicks: report.total.p95ShippingTicks,
    fleet: { unassignedRobotTicks, unassignedNow: sim.robots.filter(robot => robot.tripId < 0 && robot.relocationId === undefined).length,
      emptyCells: report.total.emptyCells, loadedCells: report.total.cells - report.total.emptyCells },
    stations: { count: sim.stations.length, activeArmTicks, awaitingPalletTicks, wait },
    progress: { movementDelays: progress.movementDelays, assignmentErrors: progress.assignmentErrors,
      longestWithoutAdvance: progress.longestWithoutAdvance, withoutMaterialProgress: progress.withoutMaterialProgress },
  }));
}

/** 08: real WASM PIBT with identical arrivals and isolated circulation/diagnostics. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { STALL_TICKS } from '../../src/sim/progress.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { SimCommand, SimConfig, TimedOrder, TripStage } from '../../src/sim/types.ts';
import type { Simulator } from '../../src/sim/world.ts';
import type { ScriptedWarehouse } from './run.ts';

type Harness = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  bigConfig: (robots: number, settings?: SimSettings) => SimConfig;
  small: (options?: { stations?: number; unitsA?: number; policy?: 'original' | 'nearest'; k?: number }) => SimConfig;
  order: (spec: string) => SimCommand;
};

const ADMISSION = new Set<TripStage>(['toPallet', 'holding', 'grab', 'toStation', 'service']);
const BAY = new Set<TripStage>(['grab', 'toStation', 'service', 'waitingReload']);
function audit(sim: Simulator): { limitUsed: number; serviceCount: number; holdingCount: number } {
  const capacity = new Map<number, number>();
  const armed = new Set<number>();
  const serviceRobots = new Set<number>();
  let holdingCount = 0;
  for (const trip of sim.trips.values()) {
    if (ADMISSION.has(trip.stage)) capacity.set(trip.stationId, (capacity.get(trip.stationId) ?? 0) + 1);
    if (BAY.has(trip.stage)) {
      assert.ok(!armed.has(trip.stationId), 'two pickup permits for station ' + trip.stationId);
      armed.add(trip.stationId);
    }
    const robot = sim.robots[trip.robotId];
    if (trip.stage === 'service') {
      assert.ok(!serviceRobots.has(robot.id), 'robot served twice');
      serviceRobots.add(robot.id);
      const station = sim.stations[trip.stationId];
      assert.deepEqual([station.tripId, station.robotId, station.cell], [trip.id, robot.id, robot.cell]);
    }
    if (trip.stage === 'holding') {
      const pallet = sim.pallets[trip.palletId];
      assert.equal(robot.cell, pallet.cell);
      assert.equal(pallet.tripId, trip.id);
      assert.equal(pallet.state, 'parked');
      assert.equal(robot.palletId, -1, 'a loaded robot waited on a pallet for entry');
      assert.ok(robot.pinned);
      holdingCount++;
    }
  }
  const limitUsed = Math.max(0, ...capacity.values());
  assert.ok(limitUsed <= sim.config.maxTripsPerStation, 'admission capacity exceeded');
  assert.equal(sim.stations.filter(st => st.state === 'transferring').length, serviceRobots.size);
  return { limitUsed, serviceCount: serviceRobots.size, holdingCount };
}

function culDeSacConfig(config: SimConfig): SimConfig {
  assert.equal(config.width, 12);
  return {
    ...config,
    walls: new Set([...config.walls, 22, 46, 70, 94, 37, 61]), // Four cells along unloading wall + two flank cells at reload.
    initialPallets: config.initialPallets!.map(pallet => ({ ...pallet, remaining: pallet.product === 0 || pallet.product === 3 ? 1 : pallet.remaining })),
  };
}

function circulation({ ScriptedWarehouse: Warehouse, small, order }: Harness, k: number): void {
  const wh = new Warehouse(culDeSacConfig(small({ stations: 2, k, policy: 'nearest' })));
  const { sim } = wh;
  const bayCells = new Set([...sim.config.stationCells, ...sim.config.reloadCells]);
  const exits = new Map<number, number>();
  for (const cell of bayCells) {
    const neighbors = sim.map.neighbors(cell);
    assert.equal(neighbors.length, 1, 'fixture is not a cul-de-sac');
    exits.set(cell, neighbors[0]);
  }
  const visited = new Map<number, number>();
  let maxInFlight = 0;
  let maxService = 0;
  let staged = 0;
  wh.step([order('A1 B1 C1'), order('D1 E1 F1'), order('A1 D1')]);
  for (let i = 0; i < 550; i++) {
    const before = sim.robots.map(robot => robot.cell);
    wh.step();
    const counts = audit(sim);
    maxInFlight = Math.max(maxInFlight, counts.limitUsed);
    maxService = Math.max(maxService, counts.serviceCount);
    staged = Math.max(staged, counts.holdingCount);
    for (const robot of sim.robots) {
      const from = before[robot.id];
      if (!bayCells.has(from) || robot.cell === from) continue;
      assert.equal(robot.cell, exits.get(from), 'robot left via a non-existent second exit');
      assert.ok(robot.palletId >= 0, 'returning robot lost its pallet at the bay exit');
      visited.set(from, (visited.get(from) ?? 0) + 1);
    }
    if (sim.stats.ordersShipped === 3 && sim.stats.tripsDone === 8) break;
  }
  assert.equal(sim.stats.ordersAssembled, 3);
  assert.equal(sim.stats.ordersShipped, 3);
  assert.equal(sim.stats.unitsShipped, 8);
  assert.equal(sim.stats.tripsDone, 8);
  assert.equal(sim.stats.reloads, 2);
  assert.equal(maxInFlight, k);
  assert.ok(maxService >= 2, 'two stations never served concurrently');
  assert.ok(staged > 0);
  assert.deepEqual(new Set(visited.keys()), bayCells, 'not every cul-de-sac was exited by a laden robot');
  const events = sim.journal.ordered();
  const visits = new Map<number, number>();
  for (const event of events) {
    if (event.kind === 'station.visit') {
      const station = Number(event.data?.station);
      assert.ok(!visits.has(station));
      visits.set(station, Number(event.data?.trip));
    } else if (event.kind === 'station.visit-end') {
      const station = Number(event.data?.station);
      assert.equal(visits.get(station), Number(event.data?.trip));
      visits.delete(station);
    } else if (event.kind === 'trip.created' && k === 1) {
      assert.ok(!visits.has(Number(event.data?.station)), 'K=1 reserved an extra trip during service');
    }
  }
  assert.equal(visits.size, 0);
  assert.equal(sim.journal.errorCount, 0);
  console.log('  circulation ' + JSON.stringify({ k, ticks: sim.tick, exits: Array.from(visited), maxInFlight, maxService, staged, reloads: sim.stats.reloads }));
}

function diagnostic({ ScriptedWarehouse: Warehouse, small, order }: Harness): void {
  for (const mode of ['delay', 'wrong-station', 'disconnected'] as const) {
    const wh = new Warehouse(small({ stations: 2 }));
    const { sim } = wh;
    wh.step([order('A1')]);
    wh.run(s => [...s.trips.values()].some(t => t.stage === 'toStation'), 35);
    const trip = [...sim.trips.values()].find(t => t.stage === 'toStation')!;
    assert.ok(trip);
    const robot = sim.robots[trip.robotId];
    if (mode === 'wrong-station') robot.goal = trip.goal = sim.stations[1].cell; // Valid geometry, unauthorized target.
    if (mode === 'disconnected') {
      // Deliberately corrupt a validated map after assignment; ownership still agrees.
      for (const neighbor of sim.map.neighbors(robot.goal)) sim.map.walls[neighbor] = 1;
    }
    wh.delay(robot.id, sim.tick + STALL_TICKS + 3);
    const wait = () => wh.run(() => false, STALL_TICKS + 2);
    if (mode === 'wrong-station') assert.throws(wait, /not the station of the active order/);
    else if (mode === 'disconnected') assert.throws(wait, /no route even without other robots/);
    else wait();

    const report = sim.progress.current(sim);
    const records = report.recent;
    assert.equal(records.length, 1);
    const [evidence] = records;
    const invalid = mode !== 'delay';
    assert.equal(evidence.kind, invalid ? 'assignment-error' : 'movement-delay');
    assert.equal(evidence.lastUsefulTick, -1);
    assert.equal(evidence.distance > 0, mode !== 'disconnected');
    assert.equal(evidence.resources.robot.goal, robot.goal);
    assert.equal(evidence.resources.trip.id, trip.id);
    assert.equal(evidence.resources.pallet?.trip, trip.id);
    assert.equal(evidence.resources.station?.id, trip.stationId);
    assert.equal(evidence.resources.order?.id, trip.orderId);
    assert.equal(sim.journal.firstError?.kind, invalid ? 'progress.assignment-error' : undefined);
    assert.ok(sim.journal.ordered().some(e => e.kind === 'progress.no-work'));
    assert.ok(sim.journal.summary().some(e => e.kind === 'progress.no-work'));
    assert.ok(sim.journal.summary().some(e => e.kind === (invalid ? 'progress.assignment-error' : 'progress.movement-delay')));
    assert.equal(report.movementDelays, invalid ? 0 : 1);
    assert.equal(report.assignmentErrors, invalid ? 1 : 0);
    if (!invalid) {
      wh.delay(robot.id, sim.tick);
      wh.run(s => s.stats.ordersShipped === 1, 150);
      assert.equal(sim.stats.ordersShipped, 1);
      const recovered = sim.progress.current(sim);
      assert.ok(recovered.lastUsefulTick > evidence.lastRouteAdvanceTick);
      for (let i = 0; i <= sim.journal.capacity; i++) sim.journal.add(sim.tick, 'later', 'unrelated event');
      assert.equal(sim.journal.ordered().some(e => e.kind === 'progress.movement-delay'), false);
      assert.deepEqual(sim.progress.current(sim).recent, records);
    }
    sim.reset();
    assert.equal(sim.progress.current(sim).lastUsefulTick, -1);
    assert.deepEqual(sim.progress.current(sim).recent, []);
  }

  // A deliberately long arm dwell with the next pickup held is planned
  // waiting, not an impossible target and not a MAPF stall.
  const held = new Warehouse({ ...small({ k: 2 }), setupTicks: STALL_TICKS + 30 });
  held.step([order('A1 B1 C1')]);
  held.run(s => s.stations[0].state === 'transferring' && [...s.trips.values()].some(t => t.stage === 'holding'), 80);
  held.run(() => false, STALL_TICKS + 1);
  assert.equal(held.sim.stats.unitsPacked, 0);
  assert.equal(held.sim.orders.get(0)?.waitReason, 'stationBusy');
  const heldReport = held.sim.progress.current(held.sim);
  assert.ok(heldReport.withoutMaterialProgress >= STALL_TICKS);
  assert.deepEqual(new Set(heldReport.sample.map(s => s.kind)), new Set(['operation', 'resource-wait']));
  assert.equal(heldReport.movementDelays + heldReport.assignmentErrors, 0);
  assert.equal(held.sim.journal.errorCount, 0);
}

function sameInput({ ScriptedWarehouse: Warehouse, bigConfig }: Harness): void {
  const horizon = 2000;
  const tail = 500;
  let trace: TimedOrder[] | undefined;
  const runs = [];
  for (const k of [1, 2, 3]) {
    const wh = new Warehouse(bigConfig(40, { orderRate: 60, maxTripsPerStation: k, inputTrace: trace }));
    const { sim } = wh;
    let maxInFlight = 0;
    let maxService = 0;
    for (let t = 0; t < horizon; t++) {
      wh.step();
      const counts = audit(sim);
      maxInFlight = Math.max(maxInFlight, counts.limitUsed);
      maxService = Math.max(maxService, counts.serviceCount);
    }
    const arrivals = sim.exportInputTrace();
    if (trace) assert.deepEqual(arrivals, trace);
    else {
      trace = arrivals;
      sim.setDemand({ ...sim.demandState(), orderRate: 0 });
    }
    const atHorizon = { assembled: sim.stats.ordersAssembled, shipped: sim.stats.ordersShipped };
    const horizonDiagnostic = sim.progress.current(sim);
    assert.equal(maxInFlight, k);
    assert.ok(maxService > 1, 'did not exercise concurrent station visits');
    assert.ok(atHorizon.shipped > 50);
    for (let t = 0; t < tail; t++) { wh.step(); audit(sim); }
    assert.deepEqual(sim.exportInputTrace(), trace, 'tail had unexpected input');
    const report = sim.progress.current(sim);
    assert.equal(report.assignmentErrors, 0);
    assert.equal(sim.journal.errorCount, 0);
    assert.ok(report.movementDelays > 0, 'did not exercise a legal MAPF stall');
    assert.ok(report.recent.every(row => row.kind === 'movement-delay' && row.distance > 0));
    const inputHash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
    const summary = {
      k, horizon, tail, seed: sim.config.seed, inputHash, arrivals: trace.length, maxInFlight, maxService, atHorizon,
      afterTail: { assembled: sim.stats.ordersAssembled, shipped: sim.stats.ordersShipped, unassembled: report.unassembled,
        unshipped: report.unshipped, activeTrips: report.activeTrips, lastUsefulTick: report.lastUsefulTick,
        withoutMaterialProgress: report.withoutMaterialProgress },
      movementDelays: report.movementDelays, longestWithoutAdvance: report.longestWithoutAdvance,
      oldestAtTail: report.sample[0] ?? null, assignmentErrors: report.assignmentErrors,
    };
    console.log('  comparison ' + JSON.stringify(summary));
    runs.push({ summary, horizon: horizonDiagnostic, tail: report });
  }
  const path = process.env.DEMO_STAGE08_REPORT;
  if (path) {
    writeFileSync(path, JSON.stringify({ robots: 40, fillRatio: 0.85, storagePolicy: 'original', horizon, tail, trace, runs }, null, 2) + '\n');
    console.log('  report saved to ' + path);
  }
}

export function stage08Checks(harness: Harness): void {
  for (const k of [1, 2, 3]) circulation(harness, k);
  diagnostic(harness);
  sameInput(harness);
}

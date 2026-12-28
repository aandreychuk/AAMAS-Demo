/** Controlled arm-timing comparison using the production WASM + BFS harness. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { Belt, minimumStationCycle } from '../../src/sim/belt.ts';
import { productCode } from '../../src/sim/catalog.ts';
import { OrderGenerator } from '../../src/sim/orders.ts';
import { mulberry32 } from '../../src/sim/rng.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { Box, TimedOrder, SimConfig } from '../../src/sim/types.ts';
import type { Simulator } from '../../src/sim/world.ts';
import type { ScriptedWarehouse } from './run.ts';

type Rig = {
  ScriptedWarehouse: typeof ScriptedWarehouse;
  bigConfig: (robots: number, settings?: SimSettings) => SimConfig;
  small: (options?: { stations?: number; unitsA?: number; policy?: 'original' | 'nearest'; k?: number }) => SimConfig;
};

function standardTrace(config: SimConfig, ticks: number): TimedOrder[] {
  const gen = new OrderGenerator(config, mulberry32(config.seed ^ 0x9e3779b9));
  const trace: TimedOrder[] = [];
  for (let tick = 0; tick < ticks; tick++) {
    for (let n = gen.arrivals(); n > 0; n--) {
      trace.push({ tick, source: 'generated', lines: gen.next(tick).map(({ product, quantity }) => ({ code: productCode(product), quantity })) });
    }
  }
  return trace;
}

function packTrace(horizon: number): TimedOrder[] {
  const recipes = ['ACH', 'BDEF', 'FCG', 'DAH', 'BCEG', 'AFH'];
  return Array.from({ length: Math.ceil(horizon / 43) }, (_, index) => ({
    tick: index * 43, source: 'scheduled', lines: Array.from(recipes[index % recipes.length], code => ({ code, quantity: 4 })),
  }));
}

function measure(sim: Simulator) {
  const stat = sim.stats;
  const report = sim.measurements.report();
  const total = report.total;
  return { ticks: total.ticks, incoming: stat.ordersCreated, assigned: stat.ordersAssigned,
    assembled: stat.ordersAssembled, shipped: stat.ordersShipped,
    pending: stat.ordersCreated - stat.ordersAssembled, unshipped: stat.ordersCreated - stat.ordersShipped,
    packedUnits: stat.unitsPacked, shippedUnits: stat.unitsShipped,
    meanAssemblyTicks: total.meanAssemblyTicks, p95AssemblyTicks: total.p95AssemblyTicks,
    armBusyPct: 100 * total.armTicks / total.possibleArmTicks,
    palletWaitPct: 100 * stat.stationWaitingPalletTicks / total.possibleArmTicks,
    beltWaitPct: 100 * stat.stationWaitingWindowTicks / total.possibleArmTicks,
    beltWaitTicks: stat.stationWaitingWindowTicks,
    emptyPath: total.emptyCells, loadedPath: total.cells - total.emptyCells,
    tripsCreated: stat.tripsCreated, tripsDone: stat.tripsDone, reloads: stat.reloads,
    meanUnitsPerVisit: total.visits ? total.visitUnits / total.visits : null,
    movementDelays: sim.progress.current(sim).movementDelays, errors: sim.journal.errorCount,
  };
}

/**
 * An independent upper-bound stress: omnipresent robots, ideal single-item
 * station cycles and the same production belt. Not a real staffed warehouse.
 */
function idealBelt(config: SimConfig, values: readonly number[]) {
  const stations = config.stationCells.map(cell => Math.floor(cell / config.width));
  return values.map(pickTicks => {
    const belt = new Belt(config.beltStartZ, config.beltEndZ, config.beltPitch, config.beltSpeed);
    const cycle = minimumStationCycle({ ...config, pickTicks });
    const rounds = 80;
    const supply = cycle * rounds;
    const tail = Math.ceil(2 * belt.loopLength / belt.stepCells + rounds * stations.length / (belt.stepCells / belt.pitch));
    const boxes = new Map<number, Box>();
    let pending: Array<{ z: number; box: Box }> = [];
    let nextId = 0, shipped = 0, maxQueue = 0, queueAtSupplyStop = 0, waits = 0, maxWait = 0;
    for (let tick = 0; tick < supply + tail; tick++) {
      if (tick < supply) for (const [stationId, z] of stations.entries()) {
        if (tick % cycle !== stationId * 17 % cycle) continue;
        const id = nextId++;
        const box: Box = { id, orderId: id, stationId, items: [0], state: 'releasing', beltSlot: -1, beltZ: -1,
          createdAt: tick, closedAt: tick, releasedAt: -1, shippedAt: -1, revision: 0 };
        boxes.set(id, box);
        pending.push({ z, box });
      }
      for (const id of belt.advance(id => boxes.get(id))) {
        assert.ok(boxes.delete(id), 'duplicate exit');
        shipped++;
      }
      const loaded = new Set(belt.loadReady(pending, tick));
      for (const box of loaded) {
        const age = tick - box.closedAt;
        if (age) waits++;
        maxWait = Math.max(maxWait, age);
      }
      pending = pending.filter(row => !loaded.has(row.box));
      maxQueue = Math.max(maxQueue, pending.length);
      if (tick === supply - 1) queueAtSupplyStop = pending.length;
      if (tick >= supply && !boxes.size) break;
    }
    assert.equal(shipped, rounds * stations.length);
    assert.equal(boxes.size, 0);
    const result = { pickTicks, stations: stations.length, cycle, supplyTicks: supply, boxes: nextId, shipped, queueAtSupplyStop, maxQueue, waits, maxWait };
    console.log('  arm-belt-upper-bound ' + JSON.stringify(result));
    return result;
  });
}

export function armTimingBenchmark({ ScriptedWarehouse: Warehouse, bigConfig, small }: Rig, values = [5, 3, 2]): void {
  const standard = bigConfig(40, { orderRate: 60, maxTripsPerStation: 1 });
  const compact = small({ stations: 2, k: 3 });
  const packing = { ...compact, robotStarts: compact.initialPallets!.slice(0, 6).map(pallet => pallet.cell) };
  const workloads = [
    { name: 'standard', config: standard, horizon: 1200, drain: 400, trace: standardTrace(standard, 1200) },
    { name: 'packing-heavy', config: packing, horizon: 1200, drain: 400, trace: packTrace(1200) },
  ];
  const profiles = [];
  for (const { name, config, horizon, drain, trace } of workloads) {
    const traceHash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
    const runs = [];
    for (const pickTicks of values) {
      const wh = new Warehouse({ ...config, orderRate: 0, inputTrace: trace, pickTicks });
      const { sim } = wh;
      wh.run(world => world.tick === horizon, horizon);
      const atHorizon = measure(sim);
      wh.run(world => world.tick === horizon + drain, drain);
      assert.deepEqual(sim.exportInputTrace(), trace, 'timing changed the replayed order trace');
      assert.deepEqual(checkInvariants(sim), []);
      assert.equal(sim.journal.errorCount, 0);
      assert.ok(sim.stats.ordersShipped > 0);
      const row = { pickTicks, setupTicks: config.setupTicks,
        theoreticalMaxBoxesPerTick: sim.stations.length / minimumStationCycle(sim.config),
        beltBoxesPerTick: sim.belt.stepCells / sim.belt.pitch, atHorizon, afterDrain: measure(sim) };
      runs.push(row);
      console.log('  arm-bench ' + JSON.stringify({ profile: name, traceHash, ...row }));
    }
    profiles.push({ name, seed: config.seed, width: config.width, height: config.height,
      robots: config.robotStarts.length, stations: config.stationCells.length, k: config.maxTripsPerStation,
      horizon, drain, traceHash, trace, runs });
  }
  const idealBeltStress = idealBelt(standard, values);
  const path = process.env.DEMO_ARM_REPORT;
  if (path) writeFileSync(path, JSON.stringify({ profiles, idealBeltStress }, null, 2) + '\n');
}

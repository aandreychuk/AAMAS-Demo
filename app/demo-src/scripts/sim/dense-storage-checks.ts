/** End-to-end dense storage controls: production WASM PIBT with local BFS scores. */
import assert from 'node:assert/strict';
import { Simulator } from '../../src/sim/world.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { warehouseConfig, type WarehouseLayout } from '../../src/sim/scenario.ts';
import type { TimedOrder } from '../../src/sim/types.ts';
import { ReleaseMover, releaseConfig } from './release-core.ts';

const width = 15, height = 9;
const at = (x: number, y: number) => y * width + x;
const slots = [at(2, 3), at(5, 4), at(9, 4), ...[1, 2, 3, 7, 10].map(x => at(x, 5))];
const buffers = [at(5, 3), at(9, 3)];
const blockers = slots.slice(1, 3);
const zero = [{ tick: 0, lines: [{ code: 'A', quantity: 1 }] }] as const;
const starts = [at(4, 4), at(10, 4)];
const point = (cell: number) => ({ x: cell % width, y: Math.floor(cell / width) });

function dense(policy: 'serial' | 'parallel' | 'auto', bayCount: number, input: readonly TimedOrder[] = zero) {
  const storage = [...slots, ...buffers.slice(0, bayCount)];
  const layout: WarehouseLayout = {
    width, height, storageLocations: storage.map(point),
    stations: [point(at(13, 3))], reloadStations: [point(at(12, 3))],
    repairStation: point(at(12, 5)), towDepot: point(at(13, 5)),
  };
  const floor = new Set([...storage, ...Array.from({ length: 13 }, (_, i) => at(i + 1, 4)),
    at(13, 3), at(12, 3), at(12, 5), at(13, 5)]);
  const walls = new Set(Array.from({ length: width * height }, (_, i) => i).filter(i => !floor.has(i)));
  const config = warehouseConfig(layout, starts, { walls, denseStorage: true, clearingPolicy: policy,
    orderRate: 0, seed: 1, pickTicks: 3, inputTrace: input, storagePolicy: 'original',
    initialPallets: slots.map((cell, product) => ({ cell, product, remaining: 12 })) });
  return new Simulator(config, { debug: true });
}

const fingerprint = (sim: Simulator) => ({
  pallets: sim.pallets.map(({ id, product, remaining, cell, carrier }) => [id, product, remaining, cell, carrier]),
  locationOccupancy: sim.locations.map(({ cell, palletId }) => [cell, palletId]),
  parked: Array.from(sim.parked),
  inventory: sim.inventoryTotals(),
});
const corridorOpen = (sim: Simulator) => blockers.every(cell => sim.parked[cell] === 0);
function step(sim: Simulator, mover: ReleaseMover) {
  sim.beforeMovement();
  const moving = sim.robots.filter(r => r.relocationId !== undefined && r.relocationId >= 0
    && r.palletId >= 0).map(r => ({ id: r.id, cell: r.cell }));
  sim.afterMovement(mover.step(sim));
  assert.equal(sim.journal.firstError, null, JSON.stringify(sim.journal.firstErrorContext));
  return moving.filter(r => sim.robots[r.id].cell !== r.cell).map(r => r.id);
}

function run(policy: 'serial' | 'parallel' | 'auto') {
  const sim = dense(policy, 2);
  const mover = new ReleaseMover();
  const stock = fingerprint(sim);
  let unblock: number | null = null, peakLoaded = 0, peakMovingLoaded = 0;
  let sequential = false;
  const movedBy = new Set<number>();
  let selected: string | null = null;
  const path = () => sim.loadedDistancesFrom(slots[0], new Set(sim.config.stationCells))[sim.config.stationCells[0]];
  assert.ok(path() < 0);
  assert.ok(!corridorOpen(sim));
  assert.ok(sim.robots.every(r => r.tripId < 0));
  for (let i = 0; i < 180; i++) {
    // Planning/claiming can reserve but cannot manufacture stock or teleport boxes/pallets.
    if (!sim.stats.ordersAssembled && sim.pallets.every(p => p.cell >= 0) && !sim.journal.ordered().some(e => e.kind === 'dense.relocation-done')) {
      assert.deepEqual(fingerprint(sim), stock);
    }
    const moving = step(sim, mover);
    selected ??= sim.snapshot().denseClearing?.selected ?? null;
    moving.forEach(id => movedBy.add(id));
    peakMovingLoaded = Math.max(peakMovingLoaded, moving.length);
    peakLoaded = Math.max(peakLoaded, sim.robots.filter(r => r.relocationId !== undefined && r.relocationId >= 0 && r.palletId >= 0).length);
    if (sim.relocations.size > 0) {
      assert.equal(sim.stats.tripsCreated, 0);
      assert.equal(sim.orders.get(0)?.lines[0].reserved, 0);
    }
    if (sim.relocations.size === 1) sequential = true;
    if (unblock === null && path() >= 0) unblock = sim.tick - 1;
    if (sim.stats.ordersShipped === 1 && sim.relocations.size === 0 && sim.stats.tripsDone > 0) break;
  }
  assert.deepEqual(checkInvariants(sim), []);
  const events = sim.journal.ordered();
  const of = (kind: string) => events.filter(e => e.kind === kind);
  assert.equal(of('dense.relocation-start').length, 2);
  assert.equal(of('dense.relocation-grabbed').length, 2);
  assert.equal(of('dense.relocation-done').length, 2);
  assert.equal(of('box.shipped').length, 1);
  assert.equal(of('dense.unresolved').length, 0);
  assert.ok(unblock !== null && corridorOpen(sim));
  assert.deepEqual(sim.pallets.filter(p => p.product === 1 || p.product === 2).map(p => p.cell).sort((a,b) => a-b), buffers);
  assert.ok(sim.pallets.filter(p => p.product !== 0).every(p => p.remaining === 12));
  assert.equal(sim.pallets.find(p => p.product === 0)?.remaining, 11);
  const shipped = of('box.shipped')[0].tick;
  assert.ok(shipped > unblock);
  return { policy, selected, unblock, shipped,
    peakLoaded, peakMovingLoaded, movedBy: [...movedBy].sort(), sequential,
    completed: of('dense.relocation-done').map(e => ({ tick: e.tick, ...e.data })) };
}

function impossible(bayCount: number) {
  const sim = dense('auto', bayCount);
  const mover = new ReleaseMover(), initial = fingerprint(sim);
  for (let i = 0; i < 40; i++) step(sim, mover);
  assert.deepEqual(fingerprint(sim), initial);
  assert.equal(sim.relocations.size, 0);
  assert.equal(sim.stats.tripsCreated, 0);
  assert.equal(sim.stats.ordersShipped, 0);
  assert.ok(sim.locations.every(l => l.reservedBy < 0 && (l.relocationReservedBy ?? -1) < 0));
  assert.ok([...sim.orders.values()].every(o => o.lines.every(line => line.reserved === 0 && line.packed === 0)));
  const events = sim.journal.ordered();
  assert.ok(events.some(e => e.kind === 'dense.unresolved' && (bayCount !== 0 || e.data?.reason === 'no-buffer')));
  assert.ok(!events.some(e => e.kind === 'dense.relocation-start'));
  return { bayCount, tick: sim.tick, status: sim.snapshot().denseClearing?.status, inventoryUnchanged: true };
}

function reset() {
  const sim = dense('parallel', 2), mover = new ReleaseMover(), initial = fingerprint(sim);
  for (let i = 0; i < 30 && !sim.robots.some(r => r.relocationId !== undefined && r.relocationId >= 0 && r.palletId >= 0); i++) step(sim, mover);
  assert.ok(sim.robots.some(r => r.relocationId !== undefined && r.relocationId >= 0 && r.palletId >= 0));
  const old = sim.generation;
  const snapshot = sim.snapshot();
  const publishedState = JSON.stringify(snapshot.denseClearing);
  sim.reset();
  assert.equal(sim.generation, old + 1);
  assert.equal(sim.relocations.size, 0);
  assert.equal(sim.orders.size, 0);
  assert.ok(sim.locations.every(l => l.relocationReservedBy === undefined || l.relocationReservedBy < 0));
  assert.deepEqual(fingerprint(sim), initial);
  assert.equal(JSON.stringify(snapshot.denseClearing), publishedState);
  for (let i = 0; i < 180 && sim.stats.ordersShipped === 0; i++) step(sim, mover);
  assert.equal(sim.stats.ordersShipped, 1);
  return { oldGeneration: old, generation: sim.generation, shippedAfterReset: sim.stats.ordersShipped };
}

function originalReturn() {
  const sim = dense('parallel', 2, [...zero, { tick: 70, lines: [{ code: 'B', quantity: 1 }] }]);
  const mover = new ReleaseMover();
  for (let i = 0; i < 220; i++) step(sim, mover);
  assert.equal(sim.stats.ordersShipped, 2);
  assert.equal(sim.stats.tripsDone, 2);
  const b = sim.pallets.find(p => p.product === 1)!;
  assert.equal(b.cell, buffers[0], 'Original must not put the moved pallet back into the corridor');
  assert.equal(sim.locations[b.homeLocationId].cell, blockers[0], 'id of initial home must remain stable');
  assert.ok(corridorOpen(sim));
  return { cell: b.cell, shipped: sim.stats.ordersShipped, corridorStillOpen: true };
}

const original = new Simulator(releaseConfig(3, { inputTrace: zero }), { debug: true });
const vanillaMover = new ReleaseMover();
for (let i = 0; i < 300 && original.stats.ordersShipped === 0; i++) step(original, vanillaMover);
assert.equal(original.stats.ordersShipped, 1);
assert.ok(original.journal.ordered().every(e => !e.kind.startsWith('dense.')));
const a = run('serial'), b = run('parallel'), c = run('auto');
assert.equal(a.movedBy.length, 1);
assert.equal(a.peakMovingLoaded, 1);
assert.equal(b.movedBy.length, 2);
assert.equal(b.peakMovingLoaded, 2);
assert.ok(b.unblock < a.unblock);
assert.equal(c.peakMovingLoaded, 2);
console.log(JSON.stringify({ movement: 'production WASM PIBT with BFS scores', vanillaShipped: original.stats.ordersShipped,
  serial: a, parallel: b, auto: c, noBuffers: impossible(0), insufficientBuffers: impossible(1), reset: reset(), originalReturn: originalReturn() }, null, 2));

/**
 * Headless checks with the production WASM PIBT shield and BFS preferences.
 *   node scripts/sim/run.ts [S01 ...]
 *   node scripts/sim/run.ts traffic  # opt-in, matched inputs at 90% occupancy
 *   node scripts/sim/run.ts mlx      # opt-in, requires the local Apple MLX server
 */
import assert from 'node:assert/strict';
import { stationTripsInFlight } from '../../src/sim/dispatch.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { OrderGenerator } from '../../src/sim/orders.ts';
import { mulberry32 } from '../../src/sim/rng.ts';
import { SimStore } from '../../src/sim/store.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Simulator } from '../../src/sim/world.ts';
import { configureMovementGrid, type MovementGridCore } from '../../src/sim/wasm-grid.ts';
import { parseScenarioStarts, warehouseConfig, type SimSettings, type WarehouseLayout } from '../../src/sim/scenario.ts';
import { productIndex } from '../../src/sim/catalog.ts';
import type { Cell, SimCommand, SimConfig } from '../../src/sim/types.ts';

type WasmCore = MovementGridCore & {
  memory: WebAssembly.Memory;
  clearPallets: () => void;
  setPallet: (cell: number, value: number) => void;
  setAgentState: (index: number, position: number, goal: number, loaded: number, failed: number, pinned: number) => void;
  setTow: (current: number, goal: number, pickupAgent: number, sharedAgent: number, carrying: number) => void;
  buildInputs: () => void;
  plan: () => void;
  probabilitiesPointer: () => number;
  nextPositionsPointer: () => number;
};

/**
 * Movement host for tests: the production WASM PIBT core driven by greedy
 * shortest-path preferences instead of MLX probabilities. Collision handling,
 * pushing and priorities are therefore the real ones. Keep raw PIBT here for
 * the stage-08 stall diagnostics. ReleaseMover tests the Orders yield policy.
 */
export class CoreMover {
  private readonly core: WasmCore;
  private configured?: Simulator;
  private generation = -1;

  constructor() {
    const bytes = readFileSync(resolve(import.meta.dirname, '../../public/runtime/mapf-core.wasm'));
    const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), { env: { abort: () => { throw new Error('WASM core aborted'); } } });
    this.core = instance.exports as unknown as WasmCore;
  }

  private configure(sim: Simulator): void {
    const map = sim.map;
    const agents = sim.robots.length;
    if (this.configured === sim && this.generation === sim.generation) return;
    this.configured = sim;
    this.generation = sim.generation;
    configureMovementGrid(this.core, map, agents);
  }

  move(sim: Simulator, request: ReturnType<Simulator['movementRequest']>, delayedUntil: Map<number, number>, tick: number): Int32Array {
    this.configure(sim);
    const core = this.core;
    const map = sim.map;
    core.clearPallets();
    for (let cell = 0; cell < map.size; cell++) if (request.parked[cell]) core.setPallet(cell, 1);
    for (const robot of sim.robots) {
      const delayed = (delayedUntil.get(robot.id) ?? -1) > tick;
      core.setAgentState(robot.id, robot.cell, request.goals[robot.id], request.loaded[robot.id], 0, delayed || request.pinned[robot.id] ? 1 : 0);
    }
    core.setTow(-1, -1, -1, -1, 0);
    core.buildInputs();
    const probabilities = new Float32Array(core.memory.buffer, core.probabilitiesPointer(), sim.robots.length * 5);
    for (const robot of sim.robots) {
      const allowed = new Set<Cell>();
      if (request.serviceTargets[robot.id] >= 0) allowed.add(request.serviceTargets[robot.id]);
      const loaded = request.loaded[robot.id] === 1;
      const passable = (cell: Cell) => cell === robot.cell || (loaded ? map.passableLoaded(cell, request.parked, allowed) : map.passableEmpty(cell, allowed));
      const distances = map.bfs([robot.goal], passable);
      const here = distances[robot.cell];
      probabilities[robot.id * 5] = here < 0 ? 0.5 : 1 - here / 1000 - 0.0005;
      for (let action = 1; action < 5; action++) {
        const x = map.xOf(robot.cell);
        const y = map.yOf(robot.cell);
        const target = action === 1 ? y > 0 ? robot.cell - map.width : -1
          : action === 2 ? y < map.height - 1 ? robot.cell + map.width : -1
          : action === 3 ? x > 0 ? robot.cell - 1 : -1
          : x < map.width - 1 ? robot.cell + 1 : -1;
        const distance = map.neighbors(robot.cell).includes(target) && passable(target) ? distances[target] : -1;
        probabilities[robot.id * 5 + action] = distance < 0 ? 0 : 1 - distance / 1000;
      }
    }
    core.plan();
    const next = new Int32Array(core.memory.buffer, core.nextPositionsPointer(), sim.robots.length);
    return next.slice();
  }
}

export class ScriptedWarehouse {
  readonly sim: Simulator;
  private readonly delayedUntil = new Map<number, number>();
  private readonly mover = new CoreMover();

  constructor(config: SimConfig, debug = true) {
    this.sim = new Simulator(config, { debug });
    current = this.sim;
  }

  delay(robot: number, untilTick: number): void {
    this.delayedUntil.set(robot, untilTick);
  }

  /** One tick: assignment → PIBT movement → arrivals. */
  step(commands: SimCommand[] = []) {
    const sim = this.sim;
    const tick = sim.tick;
    const results = sim.beforeMovement(commands);
    const request = sim.movementRequest();
    sim.afterMovement(this.mover.move(sim, request, this.delayedUntil, tick));
    if (sim.journal.firstError) throw new Error(sim.journal.firstError.message);
    return results;
  }

  run(until: (sim: Simulator) => boolean, maxTicks: number): number {
    let ticks = 0;
    while (!until(this.sim) && ticks < maxTicks) {
      this.step();
      ticks++;
    }
    return ticks;
  }
}

function loadLayout(): { layout: WarehouseLayout; starts: Cell[] } {
  const root = resolve(import.meta.dirname, '../../runtime/scenarios');
  const layout = JSON.parse(readFileSync(resolve(root, 'warehouse-lifelong-44x33.layout.json'), 'utf8')) as WarehouseLayout;
  const starts = parseScenarioStarts(readFileSync(resolve(root, 'warehouse-lifelong-44x33.scen'), 'utf8'), layout.width);
  return { layout, starts };
}

function bigConfig(robots: number, settings: SimSettings = {}): SimConfig {
  const { layout, starts } = loadLayout();
  return warehouseConfig(layout, starts.slice(0, robots), { seed: 7, ...settings });
}

let current: Simulator | undefined;
let sampleTick = 0;
const at = (x: number, y: number): Cell => 12 * y + x;
const storage = [at(8, 6), at(3, 4), at(4, 2), at(4, 6), at(3, 1), at(5, 1), at(3, 7), at(5, 7), at(6, 4), at(8, 2)];

/** Nine pallets, ten storage cells, all A–H, and a single A. The tenth cell is empty. */
function small(options: { stations?: number; unitsA?: number; policy?: 'original' | 'nearest'; k?: number } = {}): SimConfig {
  const walls = new Set<Cell>();
  for (let y = 0; y < 9; y++) for (let x = 0; x < 12; x++) {
    if (!x || x === 11 || !y || y === 8) walls.add(at(x, y));
  }
  // Isolated corner cells are walls, not part of the permanent passage network.
  walls.add(at(4, 1));
  walls.add(at(4, 7));
  return warehouseConfig({
    width: 12, height: 9, palletCapacity: 12,
    pallets: storage.map((cell, id) => ({ id, x: cell % 12, y: Math.floor(cell / 12) })),
    stations: [{ x: 10, y: 2 }, { x: 10, y: 6 }].slice(0, options.stations ?? 1),
    reloadStations: [{ x: 1, y: 4 }], repairStation: { x: 1, y: 1 }, towDepot: { x: 1, y: 7 },
  }, [storage[0], storage[1], storage[2]], {
    walls, seed: 7, fillRatio: 0.9, storagePolicy: options.policy ?? 'original', maxTripsPerStation: options.k ?? 1,
    initialPallets: storage.slice(0, 9).map((cell, id) => ({
      cell, product: Math.min(id, 7), remaining: id === 0 ? options.unitsA ?? 12 : 12,
    })),
  });
}

function order(spec: string): SimCommand {
  return { type: 'order-with-code', lines: spec.split(' ').map((word) => ({ code: word[0], quantity: Number(word.slice(1)) })) };
}

function checkLinks(sim: Simulator): void {
  for (const location of sim.locations) {
    const matches = sim.pallets.filter((p) => p.cell === location.cell);
    assert.ok(matches.length <= 1, 'two pallets on one cell');
    assert.equal(location.palletId, matches[0]?.id ?? -1, 'stale reverse link at cell ' + location.cell);
    assert.equal(sim.parked[location.cell], matches.length, 'wrong obstacle mask at cell ' + location.cell);
  }
  for (const pallet of sim.pallets) {
    assert.equal(sim.locations.filter((l) => l.palletId === pallet.id).length, Number(pallet.state === 'parked'));
  }
}

function s01(): void {
  const wh = new ScriptedWarehouse(bigConfig(12));
  const { sim } = wh;
  for (let i = 0; i < 1000; i++) {
    wh.step();
    assert.equal(sim.stats.ordersCreated, 0);
    assert.equal([...sim.boxes.values()].length, 0);
    assert.ok(sim.belt.slotBox.every((id) => id < 0));
  }
  assert.ok(wh.step([order('A1')])[0].ok);
  wh.run((s) => s.stats.ordersShipped === 1, 1000);
  assert.equal(sim.stats.ordersShipped, 1);
  assert.equal(sim.stats.unitsShipped, 1);
  assert.equal(sim.stats.tripsCreated, 1);
  assert.deepEqual([...sim.boxes.values()][0].items, [productIndex('A')]);
  assert.equal(sim.journal.ordered().filter((e) => e.kind === 'box.closed').length, 1);
  assert.equal(sim.journal.ordered().filter((e) => e.kind === 'box.shipped').length, 1);
}

function s02(): void {
  const wh = new ScriptedWarehouse(bigConfig(12, { maxTripsPerStation: 3 }));
  const { sim } = wh;
  wh.step([order('A3 B2 C1')]);
  const last = [...sim.trips.values()].find((t) => t.product === productIndex('C'))!;
  wh.delay(last.robotId, 600);
  const box = [...sim.boxes.values()][0];
  const subject = [...sim.orders.values()][0];
  wh.run(() => box.items.length === 5, 550);
  assert.equal(box.items.length, 5);
  while (sim.tick < 600) {
    assert.equal(box.state, 'filling');
    assert.equal(subject.assembledAt, -1);
    wh.step();
  }
  wh.run(() => box.items.length === 6, 1000);
  assert.equal(box.items.length, 6);
  assert.equal(subject.assembledAt, sim.tick - 1, 'assembly must coincide with the last placement, before retraction');
  assert.equal(box.closedAt, subject.assembledAt);
  assert.equal(subject.shippedAt, -1);
  wh.run(() => sim.stats.ordersShipped === 1, 500);
  assert.equal(sim.stats.unitsShipped, 6);
  assert.ok(subject.shippedAt > subject.assembledAt);
}

function s03(): void {
  const wh = new ScriptedWarehouse(bigConfig(12));
  const { sim } = wh;
  const results = wh.step(['A4 B4 C4 D4 E2', 'A4 B4 C4 D4 E3', 'A5', 'A3 A2', 'A1 B1 C1 D1 E1 F1'].map(order));
  assert.deepEqual(results.map((r) => r.ok), [true, false, false, false, false]);
  assert.equal(sim.stats.ordersCreated, 1);
  assert.equal(sim.stats.ordersRejected, 4);
  wh.run(() => sim.stats.ordersShipped === 1, 1500);
  assert.equal(sim.stats.unitsShipped, 18);
  const [accepted] = wh.step([order('A2 A2')]);
  assert.ok(accepted.ok);
  assert.equal([...sim.orders.values()].find((o) => o.id === accepted.orderId)?.lines[0].requested, 4);
  assert.throws(() => sim.scheduleOrder(1, [{ product: 0, quantity: 3 }, { product: 0, quantity: 2 }]));
  current = undefined;
  const generated = new OrderGenerator({
    ...sim.config, orderMinLines: 5, orderMaxLines: 8, orderLineMaxUnits: 9, orderMaxUnits: 100,
  }, mulberry32(sim.config.seed), Array(8).fill(1));
  for (let i = 0; i < 100; i++) {
    sampleTick = i;
    const lines = generated.next(i);
    assert.ok(lines.length > 0 && lines.length <= 5 && new Set(lines.map((line) => line.product)).size === lines.length);
    assert.ok(lines.every((line) => line.quantity > 0 && line.quantity <= 4));
    assert.ok(lines.reduce((sum, line) => sum + line.quantity, 0) <= 18);
  }
}

function s04(): void {
  for (const policy of ['original', 'nearest'] as const) {
    const wh = new ScriptedWarehouse(small({ policy, unitsA: 2 }));
    const { sim } = wh;
    wh.step([order('A4')]);
    assert.equal(sim.stats.tripsCreated, 1, 'a partial visit must start immediately');
    wh.run((s) => s.stats.tripsDone === 2 && s.stats.ordersShipped === 1, 300);
    assert.deepEqual([...sim.trips.values()].map((trip) => [trip.palletId, trip.quantity]), [[0, 2], [0, 2]]);
    assert.equal(sim.stats.reloads, 1);
    assert.equal(sim.stats.unitsShipped, 4);
    assert.equal(sim.pallets[0].remaining, 10);
    assert.equal(sim.pallets[0].state, 'parked');
    checkLinks(sim);
  }
}

function s05(): void {
  for (const k of [1, 2, 3]) {
    const wh = new ScriptedWarehouse(small({ k, unitsA: 1 }));
    const { sim } = wh;
    wh.step([order('A1 B1 C1')]);
    assert.equal(sim.stats.tripsCreated, k, 'per-line K overflow');
    while (!sim.stats.ordersShipped && sim.tick < 300) {
      const currentTrips = [...sim.trips.values()];
      const serving = currentTrips.filter((trip) => ['toPallet', 'holding', 'grab', 'toStation', 'service'].includes(trip.stage));
      assert.ok(serving.length <= k);
      assert.equal(stationTripsInFlight(sim, 0), serving.length, 'return/reload counted against K');
      wh.step();
    }
    assert.equal(sim.stats.unitsShipped, 3);
    if (k === 1) {
      const ended = sim.journal.ordered().filter((e) => e.kind === 'station.visit-end');
      const started = sim.journal.ordered().filter((e) => e.kind === 'trip.created');
      assert.deepEqual(started.slice(1).map((e) => e.tick), ended.slice(0, 2).map((e) => e.tick), 'next trip begins immediately');
    }
  }
  const split = small({ k: 1 });
  const wh = new ScriptedWarehouse({ ...split, initialPallets: split.initialPallets!.map((p) => ({ ...p, remaining: 2 })) });
  wh.step([order('H4')]);
  assert.equal(wh.sim.stats.tripsCreated, 1, 'K also applies within one split line');
  wh.run((s) => s.stats.ordersShipped === 1, 300);
  assert.equal(wh.sim.stats.unitsShipped, 4);

  const shared = new ScriptedWarehouse(small({ stations: 2 }));
  shared.step([order('A1'), order('A1')]);
  assert.equal(shared.sim.stats.ordersAssigned, 2);
  assert.equal(shared.sim.stats.tripsCreated, 1);
  shared.run((s) => s.stats.tripsDone === 2 && s.stats.ordersShipped === 2, 350);
  assert.equal(shared.sim.stats.ordersShipped, 2);
  const [a, b] = [...shared.sim.trips.values()];
  assert.equal(a.palletId, b.palletId);
  assert.ok(a.finishedAt <= b.startedAt, 'two stations assigned the same pallet concurrently');
}

function s07(): void {
  const commands = ['fail', 'repair', 'disableStation', 'enableStation', 'control-agent', 'drive-agent'];
  for (const action of commands) {
    const test = new ScriptedWarehouse(small());
    const control = new ScriptedWarehouse(small());
    test.step([order('A1')]);
    control.step([order('A1')]);
    current = test.sim;
    const [result] = test.step([{ type: action, robot: 0, station: 0, agent: 0, value: 1 } as unknown as SimCommand]);
    control.step();
    assert.equal(result?.ok, false, 'unexpected command ' + action);
    assert.deepEqual(test.sim.snapshot(), control.sim.snapshot());
    assert.deepEqual(test.sim.journal.ordered(), control.sim.journal.ordered());
  }
}

function repeatedPickup(): void {
  const wh = new ScriptedWarehouse(small({ stations: 2, policy: 'nearest' }));
  const { sim } = wh;
  const pallet = sim.pallets[0];
  const home = pallet.homeLocationId;
  for (const [visit, target] of [storage[9], storage[0]].entries()) {
    wh.step([order('A1')]);
    for (let i = 0; i < 150 && (sim.stats.tripsDone <= visit || sim.stats.ordersShipped <= visit); i++) {
      checkLinks(sim);
      wh.step();
    }
    checkLinks(sim);
    assert.equal(sim.stats.tripsDone, visit + 1);
    assert.equal(pallet.cell, target, 'nearest return ' + (visit + 1));
    assert.equal(pallet.homeLocationId, home, 'home ID is immutable');
  }
  assert.equal(sim.stats.unitsShipped, 2);
}

function s08(): void {
  const config = small({ stations: 2, policy: 'nearest' });
  const symmetric = config.initialPallets!.map((p, i) => i === 1 ? { ...p, cell: storage[9] } : p);
  const wh = new ScriptedWarehouse({ ...config, initialPallets: symmetric, robotStarts: [storage[9], storage[0]] });
  const { sim } = wh;
  wh.step([order('B1'), order('A1')]);
  assert.ok(sim.locations.every((l) => l.reservedBy === -1), 'Nearest made a placeholder reservation before service');
  assert.equal(sim.stats.tripsCreated, 2, 'two visits with just one vacant storage cell');
  let both = false;
  while (sim.stats.tripsDone < 2 && sim.tick < 150) {
    checkLinks(sim);
    const reserved = sim.locations.filter((l) => l.reservedBy >= 0);
    for (const trip of sim.trips.values()) {
      if (!['toStorage', 'park', 'done'].includes(trip.stage)) assert.equal(trip.returnLocationId, -1);
    }
    if (reserved.length === 2) {
      both = true;
      assert.notEqual(reserved[0].reservedBy, reserved[1].reservedBy);
      assert.notEqual(reserved[0].id, reserved[1].id);
    }
    wh.step();
  }
  assert.ok(both);
  assert.equal(sim.stats.tripsDone, 2);
  assert.deepEqual(sim.locations.filter((l) => l.reservedBy >= 0), []);
  checkLinks(sim);
  const visits = sim.journal.ordered().filter((e) => e.kind === 'station.visit-end');
  assert.equal(visits[0].tick, visits[1].tick, 'both trips must reserve on the same tick');
}

/** A and B finish together, competing for one reload bay. Both original orders can retire before the trips. */
function reloadQueue(): void {
  const config = small({ stations: 2, policy: 'nearest' });
  const symmetric = config.initialPallets!.map((p, i) => i <= 1
    ? { ...p, cell: i ? storage[9] : storage[0], remaining: 1 } : p);
  const wh = new ScriptedWarehouse({
    ...config, initialPallets: symmetric, robotStarts: [storage[9], storage[0], storage[2]], reloadDwellTicks: 450,
  });
  const { sim } = wh;
  const store = new SimStore();
  store.apply(sim.snapshot());
  let waited = false;
  let detached = false;
  for (let i = 0; i < 1150; i++) {
    wh.step(i === 0 ? [order('B1'), order('A1')] : []);
    assert.ok(store.apply(sim.collectDelta()));
    for (const kind of ['robots', 'locations', 'pallets', 'stations', 'orders', 'boxes', 'trips'] as const) {
      assert.deepEqual([...store[kind].values()], [...sim[kind].values()], 'incomplete delta for ' + kind + ' at tick ' + sim.tick);
    }
    const trips = [...sim.trips.values()];
    for (const trip of trips) {
      if (trip.stage === 'waitingReload') {
        waited = true;
        assert.equal(stationTripsInFlight(sim, trip.stationId), 0);
        assert.equal(sim.movementRequest().pinned[trip.robotId], 1);
        assert.equal(trip.reloadCell, -1);
        assert.equal(trip.returnLocationId, -1);
      }
      if (trip.stage !== 'done' && !sim.orders.has(trip.orderId)) detached = true;
    }
    assert.ok(trips.filter((trip) => trip.reloadCell >= 0).length <= 1);
    if (sim.stats.tripsDone === 2) break;
  }
  assert.ok(waited && detached);
  assert.equal(sim.stats.ordersShipped, 2);
  assert.equal(sim.stats.tripsDone, 2);
  assert.equal(sim.stats.reloads, 2);
  assert.ok(sim.reloadReserved.every((id) => id === -1));
  checkLinks(sim);
}

function storageLimits(): void {
  const c = small();
  assert.throws(() => new Simulator({ ...c, initialPallets: [...c.initialPallets!, { product: 0, remaining: 12, cell: storage[9] }] }), /90%/);
  assert.throws(() => new Simulator({ ...c, initialPallets: undefined, fillRatio: 1 }), /90%/);
  assert.equal(new Simulator({ ...c, initialPallets: undefined, fillRatio: 0.9 }).pallets.length, 9);
  for (const owner of [-1, 12345]) {
    const wh = new ScriptedWarehouse(small());
    wh.step([order('A1')]);
    wh.run((s) => [...s.trips.values()][0]?.stage === 'park', 100);
    const trip = [...wh.sim.trips.values()][0];
    const location = wh.sim.locations[trip.returnLocationId];
    location.reservedBy = owner; // Negative check: no silent parking into an unowned/foreign slot.
    assert.ok(checkInvariants(wh.sim).length > 0);
    assert.throws(() => wh.run(() => false, 3), /reserv|owner/i);
    assert.equal(location.palletId, -1);
    assert.equal(wh.sim.stats.tripsDone, 0);
  }
  current = undefined;
}

function rates(): void {
  const n = 200_000;
  const c = small();
  for (const rate of [0, 60, 500, 1000]) {
    const p = rate / 1000;
    const tolerance = 5 * Math.sqrt(p * (1 - p) / n); // Set before sampling; boundaries must be exact.
    const generator = new OrderGenerator({ ...c, orderRate: rate }, mulberry32(c.seed), Array(8).fill(1));
    let total = 0;
    for (let t = 0; t < n; t++) {
      sampleTick = t;
      const count = generator.arrivals();
      assert.ok(count === 0 || count === 1, 'more than one arrival at rate ' + rate + ', tick ' + t);
      total += count;
    }
    assert.ok(Math.abs(total / n - p) <= tolerance, 'unexpected arrival mean for ' + rate);
    console.log('  rate=' + rate + ', observed=' + total * 1000 / n + ', tolerance=' + tolerance * 1000);
  }
}

function journal(): void {
  const c = small({ unitsA: 2 });
  const sim = new Simulator(c, { debug: true });
  current = sim;
  sim.beforeMovement();
  sim.pallets[0].remaining++;
  sim.pallets[1].remaining--; // The aggregate still balances, the two types do not.
  sim.afterMovement(null);
  const first = sim.journal.firstError;
  assert.ok(first && first.tick === 0, 'per-product mismatch was lost');
  assert.match(first.message, /inventory.*A\b/);
  for (let i = 0; i <= sim.journal.capacity; i++) sim.journal.add(i + 1, 'noise', 'new event');
  assert.ok(!sim.journal.ordered().includes(first));
  assert.deepEqual(sim.journal.firstError, first, 'first error must survive ring wrap');
  assert.equal(sim.snapshot().firstError?.tick, 0);
  assert.equal(sim.journal.since(sim.journal.ordered().at(-1)!.seq).length, 1);
  sim.reset();
  assert.equal(sim.journal.firstError, null);
  assert.deepEqual(checkInvariants(sim), []);
  const quiet = new Simulator(c);
  current = quiet;
  quiet.beforeMovement([order('A1')]);
  quiet.afterMovement(null);
  assert.equal(quiet.journal.ordered().length, 0, 'detailed trace must be opt-in');
  quiet.pallets[0].remaining++;
  quiet.beforeMovement();
  quiet.afterMovement(null);
  assert.match(quiet.journal.firstError?.message ?? '', /inventory.*A\b/, 'production accounting must not require verbose tracing');
  const swap = new Simulator({ ...c, robotStarts: [at(2, 2), at(3, 2)] }, { debug: true });
  current = swap;
  swap.beforeMovement();
  swap.afterMovement(Int32Array.from([at(3, 2), at(2, 2)]));
  assert.equal(swap.journal.firstError?.kind, 'movement.swap');
}

function pruning(): void {
  const wh = new ScriptedWarehouse(small());
  const { sim } = wh;
  const store = new SimStore();
  store.apply(sim.snapshot());
  let retired = 0;
  let latest = -1;
  for (let t = 0; t < 1800; t++) {
    const results = wh.step(t % 60 === 0 ? [order('A1')] : []);
    if (results.length) {
      assert.ok(results[0].ok);
      assert.ok(results[0].orderId! > latest, 'reused order ID');
      latest = results[0].orderId!;
    }
    const delta = sim.collectDelta();
    retired += delta.removedOrders.length;
    assert.ok(store.apply(delta));
  }
  assert.ok(retired > 10, 'no retirements');
  assert.ok(sim.stats.ordersShipped >= 29);
  for (const kind of ['orders', 'boxes', 'trips'] as const) {
    const ids = [...sim[kind].values()].map((item) => item.id);
    assert.ok(ids.length <= 9 && ids[0] > 0, kind + ' still retains completed history');
    assert.equal(new Set(ids).size, ids.length);
    assert.deepEqual([...store[kind].keys()], ids, kind + ' diverged after removal');
  }
  assert.equal(sim.stats.unitsShipped, sim.stats.ordersShipped);
  assert.deepEqual(checkInvariants(sim), []);
}

function messages(): void {
  const wh = new ScriptedWarehouse(small());
  const { sim } = wh;
  const store = new SimStore();
  let requests = 0;
  const apply = (m: ReturnType<Simulator['snapshot']> | ReturnType<Simulator['collectDelta']>) =>
    store.apply(m, () => { requests++; });
  const initial = sim.snapshot();
  assert.ok(apply(initial));
  wh.step([order('A2')]);
  assert.ok(apply(sim.collectDelta()));
  while (sim.stats.unitsPacked === 0 && sim.tick < 100) {
    wh.step();
    const delta = sim.collectDelta();
    if (sim.stats.unitsPacked === 0) assert.ok(apply(delta));
    // Drop exactly the first placement.
  }
  assert.equal(sim.stats.unitsPacked, 1);
  const stable = store.tick;
  assert.equal(store.box(0)?.items.length, 0);
  for (let i = 0; i < 2; i++) {
    wh.step();
    assert.equal(apply(sim.collectDelta()), false);
  }
  assert.equal(store.tick, stable);
  assert.equal(requests, 1);
  assert.ok(store.gapped);
  assert.equal(apply(initial), false);
  assert.ok(apply(sim.snapshot()));
  assert.equal(store.gapped, false);
  assert.equal(store.box(0)?.items.length, 1);
  wh.step();
  const next = sim.collectDelta();
  assert.ok(apply(next));
  assert.equal(apply(next), false);
  assert.equal(store.order(0)?.lines[0].packed, 1);
  const oldSnapshot = sim.snapshot();
  sim.reset();
  assert.ok(apply(sim.snapshot()));
  assert.equal(apply(oldSnapshot), false);
  assert.equal(apply(next), false);
  assert.equal(store.setBeltBoxes(next.generation, next.tick, next.tick, [{ ...oldSnapshot.boxes[0] }]), false);
  assert.equal(store.beltBoxes.length, 0);
  assert.equal(store.orders.size, 0);
  assert.equal(store.tick, 0);
  assert.equal(requests, 1);
  assert.ok(sim.locations.every((l) => l.reservedBy === -1));
  assert.ok(sim.reloadReserved.every((id) => id === -1));
  assert.deepEqual(checkInvariants(sim), []);
}

function determinism(): void {
  const run = (): string[] => {
    const wh = new ScriptedWarehouse(bigConfig(10, { orderRate: 2 }));
    wh.run(() => false, 20);
    wh.step([order('A2 F1')]);
    wh.run(() => false, 900);
    return wh.sim.journal.ordered().map((event) => event.tick + ' ' + event.kind + ' ' + event.message);
  };
  const first = run();
  assert.ok(first.length > 50);
  assert.deepEqual(run(), first);
}

/** Only count stationary travel to a different cell; scheduled dwells are not MAPF stalls. */
function monitorTraffic(wh: ScriptedWarehouse, ticks: number): string[] {
  const { sim } = wh;
  const input: string[] = [];
  const stopped = new Map<number, { trip: number; goal: Cell; cell: Cell; since: number }>();
  let longest = 0;
  let example: { tick: number; trip: number; cell: Cell; goal: Cell; distance: number } | null = null;
  let stalled = 0;
  let created = 0;
  for (let t = 0; t < ticks; t++) {
    wh.step();
    while (created < sim.stats.ordersCreated) {
      const o = sim.orders.get(created++)!;
      input.push(o.createdAt + ':' + o.lines.map((l) => l.product + '×' + l.requested).join(','));
    }
    for (const robot of sim.robots) {
      if (robot.state !== 'moving' || robot.goal === robot.cell) {
        stopped.delete(robot.id);
        continue;
      }
      const previous = stopped.get(robot.id);
      if (!previous || previous.trip !== robot.tripId || previous.cell !== robot.cell || previous.goal !== robot.goal) {
        stopped.set(robot.id, { trip: robot.tripId, goal: robot.goal, cell: robot.cell, since: t });
        continue;
      }
      const duration = t - previous.since;
      if (duration === 100 || duration > longest) {
        const distances = robot.palletId >= 0
          ? sim.loadedDistancesFrom(robot.cell, new Set([robot.goal]))
          : sim.emptyDistancesFrom(robot.cell);
        const distance = distances[robot.goal];
        assert.ok(distance > 0, 'unreachable travel goal for trip ' + robot.tripId);
        if (duration === 100) stalled++;
        if (duration > longest) {
          longest = duration;
          example = { tick: previous.since, trip: robot.tripId, cell: robot.cell, goal: robot.goal, distance };
        }
      }
    }
  }
  console.log('  traffic ' + JSON.stringify({
    policy: sim.config.storagePolicy, fill: sim.config.fillRatio, k: sim.config.maxTripsPerStation, ticks,
    created: sim.stats.ordersCreated, assembled: sim.stats.ordersAssembled, shipped: sim.stats.ordersShipped,
    errors: sim.journal.errorCount, stationary100: stalled, longest, example,
  }));
  return input;
}

function traffic(): void {
  let inputs: string[] | undefined;
  for (const policy of ['original', 'nearest'] as const) {
    const wh = new ScriptedWarehouse(bigConfig(40, { orderRate: 60, fillRatio: 0.9, storagePolicy: policy }));
    const trace = monitorTraffic(wh, 2000);
    if (inputs) assert.deepEqual(trace, inputs, 'movement changed the order stream');
    inputs = trace;
    assert.ok(wh.sim.stats.ordersShipped > 0);
    assert.deepEqual(checkInvariants(wh.sim), []);
  }
}

function stream(): void {
  const wh = new ScriptedWarehouse(bigConfig(40, { orderRate: 60, maxTripsPerStation: 3 }));
  const { sim } = wh;
  monitorTraffic(wh, 2000);
  assert.ok(sim.stats.ordersShipped > 10);
  assert.deepEqual(checkInvariants(sim), []);
  const t = sim.inventoryTotals();
  assert.equal(t.initial + t.reloaded, t.onPallets + t.inHands + t.inBoxes + t.shipped);
  console.log('  stats ' + JSON.stringify(sim.stats));
  console.log('  inventory ' + JSON.stringify(t));
}

const scenarios = new Map<string, () => void | Promise<void>>([
  ['s01', s01], ['s02', s02], ['s03', s03], ['s04', s04], ['s05', s05], ['s07', s07], ['s08', s08],
  ['reload', reloadQueue], ['moved', repeatedPickup], ['limits', storageLimits], ['rates', rates], ['journal', journal], ['prune', pruning],
  ['messages', messages], ['s11', async () => (await import('./worker-checks.ts')).verifyWorker()],
  ['det', determinism], ['stream', stream],
  ['stage02', async () => (await import('./stage02-checks.ts')).stage02Checks(ScriptedWarehouse, small)],
  ['stage03', async () => (await import('./stage03-checks.ts')).verifyDemand(ScriptedWarehouse, bigConfig)],
  ['stage04', async () => (await import('./stage04-checks.ts')).stage04Checks({ ScriptedWarehouse, small, order })],
  ['stage05', async () => (await import('./stage05-checks.ts')).stage05Checks({ ScriptedWarehouse, small, order })],
  ['stage06', async () => (await import('./stage06-checks.ts')).stage06Checks(ScriptedWarehouse, bigConfig)],
  ['stage07', async () => (await import('./stage07-checks.ts')).stage07Checks({ ScriptedWarehouse, small, order })],
  ['stage08', async () => (await import('./stage08-checks.ts')).stage08Checks({ ScriptedWarehouse, bigConfig, small, order })],
  ['stage09', async () => (await import('./stage09-checks.ts')).stage09Checks(ScriptedWarehouse, small)],
  ['stage10', async () => (await import('./stage10-checks.ts')).stage10Checks({ ScriptedWarehouse, bigConfig, small, order })],
  ['stage11', async () => (await import('./stage11-checks.ts')).stage11Checks(ScriptedWarehouse)],
  ['s09', async () => (await import('./stage11-checks.ts')).verifyDemandSwitch(ScriptedWarehouse, bigConfig)],
  ['arm-timing', async () => (await import('./arm-timing-checks.ts')).armTimingChecks({ ScriptedWarehouse, small })],
  ['product-visuals', async () => { await import(new URL('./product-visuals-checks.mjs', import.meta.url).href); }],
  ['shipping-metrics', async () => (await import('./shipping-metrics-checks.ts')).shippingMetricsChecks(ScriptedWarehouse, small)],
  ['dispatch-policies', async () => { await import('./dispatch-policy-checks.ts'); }],
  ['station-access', async () => { await import('./station-access-checks.ts'); }],
  ['catalog14', async () => (await import('./catalog14-checks.ts')).catalogChecks(ScriptedWarehouse, bigConfig)],
  ['dense-layout', async () => (await import('./dense-layout-checks.ts')).denseLayoutChecks()],
  ['dense-planning', async () => { await import('./dense-planning-checks.ts'); }],
  ['dense-storage', async () => { await import('./dense-storage-checks.ts'); }],
  ['recovery', async () => (await import('./recovery-checks.ts')).recoveryChecks()],
  ['movement-yield', async () => { await import('./orders-movement-yield-checks.ts'); }],
  ['inbound', async () => { await import('./inbound-tests.ts'); }],
  ['flow', async () => { await import('./flow-checks.ts'); }],
  ['staging-buffer', async () => { await import('./staging-buffer-checks.ts'); }],
]);
const requested = process.argv.slice(2).map((id) => id.toLowerCase());
const chosen = requested.length ? requested : [...scenarios.keys()];
scenarios.set('traffic', traffic);
scenarios.set('arm-bench', async () => (await import('./arm-timing-bench.ts')).armTimingBenchmark({ ScriptedWarehouse, bigConfig, small }));
scenarios.set('mlx', async () => (await import('./worker-checks.ts')).verifyMlx());
const unknown = chosen.filter((id) => !scenarios.has(id));
if (unknown.length) {
  console.error('Unknown test ID: ' + unknown.join(', ') + '. Valid: ' + [...scenarios.keys()].join(', '));
  process.exit(2);
}
let failures = 0;
for (const name of chosen) {
  current = undefined;
  sampleTick = 0;
  try {
    await scenarios.get(name)!();
    console.log('PASS ' + name);
  } catch (error) {
    failures++;
    const sim = current as Simulator | undefined;
    const first = sim?.journal.firstError;
    const worker = name === 's11' || name === 'mlx' ? (await import('./worker-checks.ts')).workerTrace : undefined;
    const context = first ? sim?.journal.firstErrorContext : sim?.journal.ordered().slice(-5);
    console.error('FAIL ' + JSON.stringify({
      name, seed: sim?.config.seed ?? worker?.seed ?? 7,
      tick: first?.tick ?? worker?.tick ?? (sim ? Math.max(0, sim.tick - 1) : sampleTick),
      reason: error instanceof Error ? error.message : String(error), events: context ?? worker?.events ?? [],
    }));
  }
}
console.log(failures ? failures + ' CHECK(S) FAILED' : 'ALL CHECKS PASSED');
process.exitCode = failures ? 1 : 0;

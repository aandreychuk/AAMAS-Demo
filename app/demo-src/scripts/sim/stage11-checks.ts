import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { productCode } from '../../src/sim/catalog.ts';
import { GridMap } from '../../src/sim/grid.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { OrderGenerator } from '../../src/sim/orders.ts';
import { DEFAULT_POPULARITY_WINDOW_TICKS, MAX_POPULARITY_WINDOW_TICKS, ParkingPlanner } from '../../src/sim/parking.ts';
import { mulberry32 } from '../../src/sim/rng.ts';
import { warehouseConfig, type SimSettings } from '../../src/sim/scenario.ts';
import type { Cell, Pallet, ParkingDecision, SimCommand, SimConfig, StoragePolicy, TimedOrder, Trip } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import type { ScriptedWarehouse } from './run.ts';

type Warehouse = typeof ScriptedWarehouse;
const at = (x: number, y: number): Cell => 12 * y + x;
const slots = [at(8, 2), at(8, 6), at(3, 4), at(4, 2), at(4, 6), at(3, 1), at(5, 1), at(3, 7), at(5, 7), at(6, 4)];
const closestSlot = at(8, 2);
const bHome = at(3, 4);

function fixture(settings: SimSettings = {}, blocked = false): SimConfig {
  const walls = new Set<Cell>([at(4, 1), at(4, 7)]);
  for (let y = 0; y < 9; y++) for (let x = 0; x < 12; x++) {
    if (!x || x === 11 || !y || y === 8) walls.add(at(x, y));
  }
  let cold = 2;
  const stock = slots.filter(cell => cell !== (blocked ? at(6, 4) : closestSlot)).map(cell => ({
    cell,
    product: cell === bHome ? 1 : cell === at(4, 2) || cell === at(4, 6) ? 0 : cold++,
    remaining: cell === bHome ? 2 : 12,
  }));
  return warehouseConfig({
    width: 12, height: 9,
    storageLocations: slots.map(cell => ({ x: cell % 12, y: Math.floor(cell / 12) })),
    stations: [{ x: 10, y: 2, accessSide: 'west' }, { x: 10, y: 6, accessSide: 'west' }],
    reloadStations: [{ x: 1, y: 4, accessSide: 'east' }],
    towDepot: { x: 1, y: 7 }, repairStation: { x: 1, y: 1 },
  }, [at(2, 4), at(5, 2), at(7, 5)], { seed: 7, walls, fillRatio: 0.9, initialPallets: stock, ...settings });
}

const order = (code: string, quantity: number): SimCommand => ({ type: 'order-with-code', lines: [{ code, quantity }] });

function validateDemandWindow(): void {
  assert.equal(new Simulator(fixture()).snapshot().config.popularityWindowTicks, DEFAULT_POPULARITY_WINDOW_TICKS);
  for (const window of [0, -1, 1.5, Infinity, MAX_POPULARITY_WINDOW_TICKS + 1]) {
    assert.throws(() => new Simulator(fixture({ popularityWindowTicks: window })), /Popularity window/);
  }
  assert.throws(() => new Simulator(fixture({ popularityWindowTicks: null as unknown as number })), /Popularity window/);
  assert.throws(() => new Simulator(fixture({ storagePolicy: 'unknown' as StoragePolicy })), /Storage strategy unavailable/);
  const immutable = fixture({ storagePolicy: 'nearest' });
  const stable = new Simulator(immutable);
  Object.assign(immutable, { storagePolicy: 'popularity' });
  assert.equal(stable.config.storagePolicy, 'nearest');
  const sim = new Simulator(fixture({ storagePolicy: 'popularity', popularityWindowTicks: 4 }));
  assert.equal(sim.parkingPopularity().toTick, -1);
  const layout = sim.pallets.map(pallet => pallet.cell);
  sim.scheduleOrder(2, [{ product: 1, quantity: 3 }]);
  sim.scheduleOrder(5, [{ product: 2, quantity: 3 }]);
  const step = (commands: SimCommand[] = []) => {
    const results = sim.beforeMovement(commands);
    sim.afterMovement(null);
    return results;
  };
  assert.deepEqual(step([order('A', 4), order('H', 5)]).map(result => result.ok), [true, false]);
  assert.equal(sim.parkingPopularity().ranking[0].product, 0);
  assert.equal(sim.parkingPopularity().ranking.find(row => row.product === 7)!.units, 0);
  const original = sim.orders.get(0)!.lines.map(({ product, requested }) => [product, requested]);
  step();
  step();
  const active = sim.parkingPopularity();
  assert.equal(active.toTick, 2);
  assert.equal(active.fromTick, 0);
  // A has more units, but B ranks ahead because there are two A pallets.
  assert.deepEqual(active.ranking.slice(0, 2).map(row => [row.product, row.units, row.pallets]), [[1, 3, 1], [0, 4, 2]]);
  assert.equal(active.ranking[0].zoneEnd - active.ranking[0].zoneStart, 1);
  assert.equal(active.ranking[1].zoneEnd - active.ranking[1].zoneStart, 3);
  assert.equal(active.ranking.at(-1)!.zoneEnd, slots.length);
  step();
  step();
  assert.equal(sim.parkingPopularity().fromTick, 1);
  assert.equal(sim.parkingPopularity().ranking.find(row => row.product === 0)!.units, 0);
  step();
  assert.deepEqual(sim.parkingPopularity().ranking.slice(0, 2).map(row => row.product), [1, 2], 'ties use product index');
  step();
  assert.equal(sim.parkingPopularity().ranking[0].product, 2);
  assert.deepEqual(sim.orders.get(0)!.lines.map(({ product, requested }) => [product, requested]), original);
  assert.deepEqual(sim.pallets.map(pallet => pallet.cell), layout, 'demand does not move unserved stock');
  sim.reset();
  assert.equal(sim.parkingPopularity().toTick, -1);
  assert.ok(sim.parkingPopularity().ranking.every(row => row.units === 0));
  assert.equal(sim.parkingChoices.size, 0);
  assert.equal(sim.parkingPopularity().coldInHotZones, 0);
}

function assertDecision(sim: Simulator, parking: ParkingDecision): void {
  assert.equal(parking.evaluated, parking.choices.length);
  assert.equal(new Set(parking.choices.map(row => row.locationId)).size, parking.choices.length);
  const trip = sim.trips.get(parking.tripId)!;
  assert.equal(parking.product, trip.product);
  assert.equal(parking.policy, sim.config.storagePolicy);
  assert.equal(trip.returnLocationId, parking.selected);
  assert.equal(trip.parking!.choices[0].locationId, parking.selected);
  assert.equal(trip.parking!.evaluated, parking.evaluated);
  assert.ok(trip.parking!.choices.length <= 5);
  assert.ok(sim.config.stationCells.includes(parking.sourceCell) || sim.config.reloadCells.includes(parking.sourceCell));
  const options = parking.popularity && parking.reason === 'preferred-zone'
    ? parking.choices.filter(row => row.zoneProduct === parking.product) : parking.choices;
  assert.equal([...options].sort((a, b) => a.cost - b.cost || a.locationId - b.locationId)[0].locationId, parking.selected);
  if (parking.policy === 'popularity') {
    assert.ok(parking.popularity);
    assert.equal(parking.popularity.toTick, parking.tick);
    assert.ok(parking.choices.every(choice => choice.stationDistance! >= 2 && choice.zoneProduct! >= 0));
    assert.equal(options.some(row => row.zoneProduct === parking.product), parking.reason === 'preferred-zone');
  }
}

function returns(Warehouse: Warehouse, policy: StoragePolicy, blocked = false): { sim: Simulator; first: ParkingDecision } {
  const wh = new Warehouse(fixture({ storagePolicy: policy }, blocked));
  const { sim } = wh;
  const b = sim.pallets.find(row => row.product === 1)!;
  const before = sim.pallets.map(row => row.cell);
  const pickups = new Map<number, Cell>();
  let sawCarriedBeforeReturn = false;
  function observe(): void {
    for (const trip of sim.trips.values()) {
      if (!pickups.has(trip.id)) pickups.set(trip.id, trip.goal);
      if (sim.pallets[trip.palletId].carrier >= 0 && !trip.parking && trip.stage !== 'done') {
        sawCarriedBeforeReturn = true;
        assert.equal(trip.returnLocationId, policy === 'original' ? b.homeLocationId : -1,
          'dynamic policies must not reserve at pickup/while waiting for reload');
      }
    }
  }
  wh.step([order('B', 4)]);
  observe();
  for (let tick = 0; tick < 300 && (sim.stats.tripsDone < 2 || sim.stats.ordersShipped < 1); tick++) { wh.step(); observe(); }
  assert.equal(sim.stats.tripsDone, 2);
  assert.equal(sim.stats.ordersShipped, 1);
  assert.equal(sim.stats.reloads, 1);
  assert.equal(b.remaining, 10);
  assert.ok(sawCarriedBeforeReturn);
  const decisions = [...sim.parkingChoices.values()];
  assert.equal(decisions.length, 2);
  for (const decision of decisions) assertDecision(sim, decision);
  const first = decisions[0];
  assert.ok(sim.config.reloadCells.includes(first.sourceCell), 'an emptied pallet chooses storage from the reload bench');
  assert.equal(pickups.get(first.tripId), bHome);
  assert.equal(pickups.get(decisions[1].tripId), sim.locations[first.selected].cell, 'second pickup uses the relocated physical cell');
  assert.equal(sim.locations[b.homeLocationId].cell, bHome, 'moving never rewrites the original home');
  for (const pallet of sim.pallets) if (pallet.id !== b.id) assert.equal(pallet.cell, before[pallet.id], 'unserved pallet moved');
  assert.equal(sim.journal.ordered().filter(event => event.kind === 'trip.parking').length, 2);
  assert.deepEqual(checkInvariants(sim), []);
  return { sim, first };
}

function permanentDistance(): void {
  const map = new GridMap(5, 4, new Set(), [7], [8, 2]);
  const locations = [{ id: 0, cell: 8, palletId: -1, reservedBy: -1, revision: 0 },
    { id: 1, cell: 2, palletId: -1, reservedBy: -1, revision: 0 }];
  const stock = [{ product: 0 }] as Pallet[];
  const fromWest = new ParkingPlanner(map, locations, stock, [7], new Map([[7, 6]]), 1, 5);
  const routes = new Int32Array(map.size).fill(1);
  const choices = fromWest.select(locations, routes, 0, fromWest.state(locations, stock)).choices;
  assert.equal(choices[0].stationDistance, 5, 'static cost uses the declared western approach even for an east-side slot');
  assert.equal(choices[1].stationDistance, 3, 'free storage cells are not through-routes for zone ranking');
  assert.equal(choices[0].cost, 1, 'real loaded return distance is a separate measure');
}

function concurrencyAndTies(Warehouse: Warehouse): void {
  const wh = new Warehouse(fixture({ storagePolicy: 'popularity' }));
  const { sim } = wh;
  const planner = new ParkingPlanner(sim.map, sim.locations, sim.pallets, sim.config.stationCells,
    sim.config.serviceApproaches, sim.config.productCount, 8);
  const vacant = sim.locations.filter(slot => slot.palletId < 0);
  const occupied = sim.locations.find(slot => slot.palletId >= 0)!;
  const copy = [occupied, ...vacant].map(row => ({ ...row, palletId: -1 }));
  const distances = new Int32Array(sim.map.size).fill(-1);
  for (const { cell } of copy) distances[cell] = 4;
  assert.equal(planner.select(copy.reverse(), distances, 0, undefined).selected!.locationId, Math.min(...copy.map(row => row.id)));
  const preferred = planner.state(sim.locations, sim.pallets);
  const scored = planner.select(copy, distances, 0, preferred);
  assert.equal(scored.choices.find(row => sim.locations[row.locationId].cell === closestSlot)!.stationDistance, 2);
  const firstCandidate = scored.selected!;
  copy.find(slot => slot.id === firstCandidate.locationId)!.reservedBy = 9;
  assert.notEqual(planner.select(copy, distances, 0, preferred).selected!.locationId, firstCandidate.locationId);
  distances.fill(-1);
  assert.equal(planner.select(copy, distances, 0, preferred).selected, undefined);

  wh.step([order('A', 1), order('B', 1)]);
  let overlap = false;
  let firstReturning: Trip | undefined;
  for (let tick = 0; tick < 250 && sim.stats.tripsDone < 2; tick++) {
    wh.step();
    const held = [...sim.trips.values()].filter(trip => trip.stage !== 'done' && trip.returnLocationId >= 0);
    if (held.length === 1 && !firstReturning && held[0].stage === 'toStorage') {
      firstReturning = held[0];
      // The first location is still free physically while the next return
      // evaluates candidates; pausing that mover cannot release its claim.
      wh.delay(firstReturning.robotId, sim.tick + 18);
    }
    if (held.length === 2) {
      overlap = true;
      if (firstReturning) {
        const second = held.find(trip => trip.id !== firstReturning!.id)!;
        assert.ok(!sim.parkingChoices.get(second.id)!.choices.some(row => row.locationId === firstReturning!.returnLocationId));
      }
    }
    assert.equal(new Set(held.map(trip => trip.returnLocationId)).size, held.length);
    assert.ok(held.every(trip => sim.locations[trip.returnLocationId].reservedBy === trip.id));
  }
  assert.equal(sim.stats.tripsDone, 2);
  assert.ok(overlap, 'the 90% fixture must exercise overlapping returns');
  assert.deepEqual(checkInvariants(sim), []);
}

function recentReceipt(Warehouse: Warehouse): void {
  const wh = new Warehouse(fixture({ storagePolicy: 'popularity' }), false);
  const { sim } = wh;
  for (let tick = 0; tick < 420; tick++) wh.step(tick < 180 && tick % 6 === 0 ? [order(tick % 12 ? 'A' : 'B', 1)] : []);
  assert.equal(sim.parkingChoices.size, 8);
  const removed = [...sim.trips.values()].find(trip => trip.parking && !sim.parkingChoices.has(trip.id));
  assert.ok(removed, 'old rich matrix should age out without erasing its trip receipt');
  assert.equal(removed.parking!.choices[0].locationId, removed.parking!.selected);
  assert.ok(sim.journal.summary().some(event => event.kind === 'trip.parking'));
  assert.equal(sim.journal.ordered().length, 0, 'detailed trace is opt-in');
  assert.deepEqual(checkInvariants(sim), []);
}

export function stage11Checks(Warehouse: Warehouse): void {
  validateDemandWindow();
  permanentDistance();
  const early = new Warehouse(fixture({ storagePolicy: 'popularity' }));
  early.step([order('B', 1)]);
  const unserved = early.sim.trips.get(0)!;
  assert.throws(() => early.sim.assignReturnLocation(unserved), /Parking requires a completed service/);
  assert.ok(early.sim.locations.every(place => place.reservedBy === -1), 'invalid call reserved a slot prematurely');
  const original = returns(Warehouse, 'original');
  assert.equal(original.first.reason, 'home');
  assert.equal(original.sim.locations[original.first.selected].cell, bHome);
  const nearest = returns(Warehouse, 'nearest');
  assert.equal(nearest.first.reason, 'nearest');
  assert.equal(nearest.sim.locations[nearest.first.selected].cell, bHome);
  const hot = returns(Warehouse, 'popularity');
  assert.equal(hot.first.reason, 'preferred-zone');
  assert.equal(hot.sim.locations[hot.first.selected].cell, closestSlot);
  assert.ok(hot.first.choices.find(row => row.locationId === hot.first.selected)!.cost > Math.min(...hot.first.choices.map(row => row.cost)),
    'the preferred-zone fixture must distinguish Popularity from Nearest');
  const blocked = returns(Warehouse, 'popularity', true);
  assert.equal(blocked.first.reason, 'nearest-fallback');
  assert.equal(blocked.first.popularity!.coldInHotZones, 1);
  concurrencyAndTies(Warehouse);
  recentReceipt(Warehouse);
}

function experimentTrace(config: SimConfig, ticks: number): TimedOrder[] {
  const source = new OrderGenerator(config, mulberry32(config.seed ^ 0x9e3779b9));
  assert.equal(source.weightsAt(config.demandSwitchTick! - 1)[0], 0.5);
  assert.equal(source.weightsAt(config.demandSwitchTick!)[1], 0.5);
  const trace: TimedOrder[] = [];
  for (let tick = 0; tick < ticks; tick++) {
    for (let i = 0, arrivals = source.arrivals(); i < arrivals; i++) {
      trace.push({ tick, source: 'generated', lines: source.next(tick) });
    }
  }
  return trace;
}

function phaseResult(sim: Simulator, baseline: readonly Cell[], fromTick: number, assembled: readonly number[]) {
  const totals = sim.measurements.report();
  const { activeTrips, movementDelays, assignmentErrors, lastUsefulTick, longestWithoutAdvance, sample } = sim.progress.current(sim);
  const stalled = sample.find(trip => trip.kind === 'movement-delay');
  const popularity = sim.parkingPopularity();
  const changed = [0, 0];
  for (const pallet of sim.pallets) {
    if (pallet.state === 'parked' && pallet.cell !== baseline[pallet.id] && pallet.product <= 1) changed[pallet.product]++;
  }
  return {
    ended: sim.tick, fromTick, accepted: sim.stats.ordersCreated,
    bestSku: popularity.ranking[0].product, demandA: popularity.ranking.find(row => row.product === 0)!.units,
    demandB: popularity.ranking.find(row => row.product === 1)!.units, coldInHotZones: popularity.coldInHotZones,
    relocatedParkedA: changed[0], relocatedParkedB: changed[1],
    travelCells: sim.stats.robotMoveTicks, loadedCells: sim.stats.robotLoadedMoveTicks,
    assembled: sim.stats.ordersAssembled, shipped: sim.stats.ordersShipped,
    meanAssemblyTicks: totals.total.meanAssemblyTicks, p95AssemblyTicks: totals.total.p95AssemblyTicks,
    phaseAssemblies: assembled.length,
    phaseMeanAssemblyTicks: assembled.length ? assembled.reduce((a, b) => a + b, 0) / assembled.length : null,
    pending: totals.pending, errors: sim.journal.errorCount,
    motion: { activeTrips, movementDelays, assignmentErrors, lastUsefulTick, longestWithoutAdvance,
      example: stalled && { trip: stalled.trip.id, robot: stalled.robot.id, cell: stalled.robot.cell, goal: stalled.robot.goal,
        routeLength: stalled.distance, withoutRouteAdvance: stalled.withoutRouteAdvance } },
  };
}

export function verifyDemandSwitch(Warehouse: Warehouse, big: (robots: number, settings: SimSettings) => SimConfig): void {
  const ticks = 1_200;
  const switchAt = 600;
  const config = big(24, { seed: 7, fillRatio: 0.9, orderRate: 60, demandPreset: 'switch', demandSwitchTick: switchAt,
    popularityWindowTicks: 200, maxTripsPerStation: 1 });
  const trace = experimentTrace(config, ticks);
  const hash = createHash('sha256').update(JSON.stringify(trace)).digest('hex');
  const expected = trace.map(row => ({ ...row, lines: row.lines.map(line => ({
    code: 'code' in line ? line.code : productCode(line.product), quantity: line.quantity,
  })) }));
  let commonHomes: number[] | undefined;
  const runs = [];
  for (const policy of ['original', 'nearest', 'popularity'] as const) {
    const wh = new Warehouse({ ...config, storagePolicy: policy, inputTrace: trace });
    const { sim } = wh;
    const homes = sim.pallets.map(pallet => pallet.cell);
    commonHomes ??= homes;
    assert.deepEqual(homes, commonHomes);
    const exposed = sim.orders;
    let preSwitch: Map<number, Array<[number, number]>> | undefined;
    let phase: ReturnType<typeof phaseResult> | undefined;
    let assembled: number[] = [];
    let afterSwitchDecision: Trip | undefined;
    for (let tick = 0; tick < ticks; tick++) {
      wh.step();
      for (const order of exposed.values()) if (order.assembledAt === tick) assembled.push(order.assembledAt - order.createdAt);
      if (sim.tick === switchAt) {
        phase = phaseResult(sim, homes, 0, assembled);
        preSwitch = new Map([...exposed.values()].map(row => [row.id, row.lines.map(line => [line.product, line.requested])]));
        assembled = [];
      }
      if (sim.tick === switchAt + 1) {
        for (const [id, lines] of preSwitch!) {
          const order = exposed.get(id);
          if (order) assert.deepEqual(order.lines.map(line => [line.product, line.requested]), lines, 'switch altered an existing order');
        }
      }
      if (policy === 'popularity' && tick > switchAt + config.popularityWindowTicks! && !afterSwitchDecision) {
        afterSwitchDecision = [...sim.trips.values()].find(trip => trip.parking && trip.parking.tick >= tick
          && trip.parking.popularity?.ranking[0].product === 1);
      }
    }
    const replay = sim.exportInputTrace();
    assert.deepEqual(replay, expected, 'accepted input differs from the shared trace');
    assert.equal(phase!.bestSku, 0, 'A must lead before the switch');
    const end = phaseResult(sim, homes, switchAt, assembled);
    assert.equal(end.bestSku, 1, 'B must lead after the old phase has expired');
    assert.ok(end.assembled > 0);
    assert.deepEqual(checkInvariants(sim), []);
    if (policy === 'popularity') assert.ok(afterSwitchDecision, 'no late return used the new B ranking');
    if (policy === 'original') assert.equal(sim.pallets.filter(pallet => pallet.state === 'parked' && pallet.cell !== homes[pallet.id]).length, 0);
    runs.push({ policy, beforeSwitch: phase, overall: end });
  }
  const report = {
    movement: 'production WASM PIBT with BFS preferences', seed: config.seed, robots: config.robotStarts.length, ticks, switchAt,
    rate: config.orderRate, windowTicks: config.popularityWindowTicks, fillRatio: config.fillRatio, maxTripsPerStation: config.maxTripsPerStation,
    layout: 'warehouse-lifelong-44x33', inputLength: trace.length, traceSha256: hash, runs,
  };
  console.log('  parking-switch ' + JSON.stringify(report));
  if (process.env.DEMO_STAGE11_REPORT) writeFileSync(process.env.DEMO_STAGE11_REPORT, JSON.stringify({ ...report, trace }, null, 2) + '\n');
}

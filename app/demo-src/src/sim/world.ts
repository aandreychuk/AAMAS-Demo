import { activeProducts, productCode, type ProductIndex } from './catalog.ts';
import { RoutedBelt } from './routed-belt.ts';
import { Belt } from './belt.ts';
import { DenseClearing } from './dense-storage.ts';
import { blocksStationEntry, canContinueAt, dispatch, endpointDistance, stationTripsInFlight } from './dispatch.ts';
import { availableCarrier, guideHandoffs } from './flow.ts';
import { revisableStorageTail } from './trip-planning.ts';
import { DEFAULT_CLEARING_POLICY, DEFAULT_TRIP_POLICY } from './types.ts';
import type { GridMap } from './grid.ts';
import { createWarehouseMap } from './layout.ts';
import { seededStock, type InitialStock, type RestartSettings } from './presets.ts';
import { RunMeasurements } from './statistics.ts';
import { Recovery } from './recovery.ts';
import { Operations } from './operations.ts';
import { Supply } from './inbound.ts';
import { checkInventory, checkInvariants } from './invariants.ts';
import { Journal } from './journal.ts';
import { ProgressDiagnostic } from './progress.ts';
import { validatePickTicks } from './scenario.ts';
import { ParkingPlanner, popularityWindow, stagingCapacity } from './parking.ts';
import { OrderGenerator, type LineSpec } from './orders.ts';
import { Arrivals, parseOrderLines } from './arrivals.ts';
import { advanceStations, restingArm, retryStalledTrips, serveWaitingStations, transferReadyBoxes } from './stations.ts';
import { mulberry32, type Random } from './rng.ts';
import type {
  Box, Cell, ClearingPolicy, DenseClearingView, Relocation, CommandResult, DemandSettings, DemandState, JournalEvent, MovementRequest, Order, OrderLine, Pallet, Robot, SimCommand, SimConfig, SimStats,
  ParkingChoice, ParkingDecision, ParkingPopularityState, Station, StorageLocation, TimedOrder, Trip, TripProposal, TripStage, TripPolicy, TripVisit, VisitProposal,
} from './types.ts';

export type { MovementRequest } from './types.ts';
export const SIM_PROTOCOL = 6;
/** Compact-frame stage codes shared with the classic renderer (see STAGE_INDEX). */
export const STAGE_INDEX: Record<TripStage, number> = {
  toPallet: 0, holding: 0, grab: 0, toStation: 1, service: 1, waitingReload: 2, toReload: 2, reload: 2, toStorage: 3, park: 3, done: 255,
};
const DWELL_STAGES: ReadonlySet<TripStage> = new Set(['holding', 'grab', 'reload', 'park', 'service', 'waitingReload']);
const PRUNE_HORIZON = 400;

export type SimDelta = {
  type: 'sim-delta';
  protocol: number;
  generation: number;
  tick: number;
  firstError: JournalEvent | null;
  demand: DemandState;
  orders: Order[];
  pallets: Pallet[];
  locations: StorageLocation[];
  stations: Station[];
  boxes: Box[];
  trips: Trip[];
  robots: Robot[];
  denseClearing: DenseClearingView;
  relocations: Relocation[];
  removedOrders: number[];
  removedBoxes: number[];
  removedTrips: number[];
};

export type SimSnapshot = Omit<SimDelta, 'type' | 'removedOrders' | 'removedBoxes' | 'removedTrips'> & {
  type: 'sim-snapshot';
  products: ReturnType<typeof activeProducts>;
  demandWeights: number[];
  config: {
    floor?: SimConfig['floor'];
    width: number; height: number; boxCapacity: number; palletCapacity: number; fillRatio: number;
    productCount: number;
    inbound?: SimConfig['inbound'];
    initialMix?: readonly number[];
    popularityWindowTicks: number;
    pickTicks: number;
    orderRate: number; demandPreset: SimConfig['demandPreset'];
    initialPallets: InitialStock | null;
    dispatchStrategy: SimConfig['dispatchStrategy'];
    tripPolicy: TripPolicy;
    stageNextPallet: boolean;
    denseStorage: boolean;
    clearingPolicy: ClearingPolicy;
    orderStrategy: SimConfig['orderStrategy'];
    palletStrategy: SimConfig['palletStrategy'];
    belt: { startZ: number; endZ: number; pitch: number; speed: number; slots: number };
    timings: Pick<SimConfig, 'setupTicks' | 'pickTicks' | 'boxFeedTicks' | 'boxReleaseTicks' | 'grabTicks' | 'parkTicks' | 'reloadDwellTicks'>;
  } & RestartSettings;
  stats: SimStats;
};

type EntityKind = 'orders' | 'pallets' | 'locations' | 'stations' | 'boxes' | 'trips' | 'robots';
type Dirty = Record<EntityKind, Set<number>>;
type Removals = Record<'orders' | 'boxes' | 'trips', number[]>;
type Retired = keyof Removals;
type ProductTotal = { initial: number; reloaded: number; onPallets: number; inHands: number; inBoxes: number; shipped: number };

/**
 * The warehouse simulator: the single owner of orders, pallets, locations,
 * trips, stations, boxes and the belt. It never touches the DOM, Babylon or
 * WASM; movement is supplied by the host between `beforeMovement` and
 * `afterMovement` (01.1). The tick order is fixed (01.4):
 * commands → order arrivals → belt movement → started operations → belt handoffs → stalled retries →
 * assignment → movement request → [host moves robots] → arrivals → service →
 * metrics.
 */
export class Simulator {
  readonly config: SimConfig & { readonly tripPolicy: TripPolicy; readonly denseStorage: boolean; readonly clearingPolicy: ClearingPolicy };
  readonly map: GridMap;
  readonly belt: Belt | RoutedBelt;
  readonly journal: Journal;
  readonly progress = new ProgressDiagnostic();
  readonly locations: StorageLocation[] = [];
  readonly pallets: Pallet[] = [];
  readonly orders = new Map<number, Order>();
  readonly trips = new Map<number, Trip>();
  readonly stations: Station[] = [];
  readonly boxes = new Map<number, Box>();
  readonly robots: Robot[] = [];
  readonly denseClearing: DenseClearing;
  get relocations(): ReadonlyMap<number, Relocation> { return this.denseClearing.relocations; }
  storageEpoch = 0;
  readonly locationByCell = new Map<Cell, StorageLocation>();
  /** Per cell: 1 when a parked pallet blocks loaded robots. */
  readonly parked: Uint8Array;
  /** Per reload cell: trip that holds the bay, or -1. */
  readonly reloadReserved: Int32Array;
  readonly reloadCells: ReadonlySet<Cell>;
  private arrivals: Arrivals;
  /** Reserved streams for stochastic dispatch and policy sampling, never consumed by demand. */
  dispatchRandom: Random;
  policyRandom: Random;
  readonly stats: SimStats = emptyStats();
  readonly measurements = new RunMeasurements();
  operations: Operations;
  recovery: Recovery;
  supply?: Supply;
  private readonly mix?: readonly number[];
  readonly parkingChoices = new Map<number, ParkingDecision>();
  private readonly parkingPlanner: ParkingPlanner;
  readonly popularityWindowTicks: number;
  lastDispatchMs = 0;
  readonly debug: boolean;
  generator: OrderGenerator;
  tick = 0;
  generation: number;

  private orderRandom: Random;
  private nextOrderId = 0;
  private nextTripId = 0;
  private nextBoxId = 0;
  private readonly dirty: Dirty = { orders: new Set(), pallets: new Set(), locations: new Set(), stations: new Set(), boxes: new Set(), trips: new Set(), robots: new Set() };
  private readonly removals: Removals = { orders: [], boxes: [], trips: [] };
  // A consumer needs removals only for IDs it could have seen before its last publication.
  private readonly publishedUntil: Record<Retired, number> = { orders: 0, boxes: 0, trips: 0 };
  private readonly initial: number[];
  private readonly reloaded: number[];
  private readonly shipped: number[];
  private readonly previousCells: Int32Array;
  // Debug-only transitions. A reset creates new robots and never inherits waits.
  private readonly waiting = new WeakMap<Robot, 'work' | 'movement' | 'service'>();

  constructor(config: SimConfig, options: { debug?: boolean; generation?: number } = {}) {
    if (config.storagePolicy !== 'original' && config.storagePolicy !== 'nearest' && config.storagePolicy !== 'station' && config.storagePolicy !== 'popularity') {
      throw new RangeError('Storage strategy unavailable.');
    }
    this.popularityWindowTicks = popularityWindow(config.popularityWindowTicks);
    // A world never switches parking policy under its existing reservations.
    const tripPolicy = config.tripPolicy === undefined ? DEFAULT_TRIP_POLICY : config.tripPolicy;
    if (tripPolicy !== 'single' && tripPolicy !== 'planned' && tripPolicy !== 'adaptive') throw new RangeError('Unknown trip policy');
    const denseStorage = config.denseStorage ?? false;
    if (typeof denseStorage !== 'boolean') throw new RangeError('Invalid dense storage setting');
    const clearingPolicy = config.clearingPolicy ?? DEFAULT_CLEARING_POLICY;
    if (clearingPolicy !== 'auto' && clearingPolicy !== 'serial' && clearingPolicy !== 'parallel') throw new RangeError('Unknown clearing policy');
    this.config = Object.freeze({ ...config, tripPolicy, denseStorage, clearingPolicy, popularityWindowTicks: this.popularityWindowTicks });
    this.denseClearing = new DenseClearing(clearingPolicy);
    this.generation = options.generation ?? 0;
    this.debug = options.debug ?? false;
    this.journal = new Journal(4000, this.debug);
    if (!Number.isSafeInteger(config.maxTripsPerStation) || config.maxTripsPerStation < 1) {
      throw new RangeError('K must be a positive integer');
    }
    validatePickTicks(config.pickTicks);
    for (const timing of ['grabTicks', 'parkTicks', 'setupTicks', 'reloadDwellTicks'] as const) {
      if (!Number.isSafeInteger(config[timing]) || config[timing] < 1) {
        throw new RangeError(timing + ' must be a positive integer');
      }
    }
    if (config.orderStrategy !== 'fifo' && config.orderStrategy !== 'distance' && config.orderStrategy !== 'flow'
      || config.palletStrategy !== 'greedy' && config.palletStrategy !== 'random'
      || config.dispatchStrategy !== 'greedy' && config.dispatchStrategy !== 'hungarian') {
      throw new RangeError('Unknown dispatch strategy');
    }
    this.map = createWarehouseMap(config);
    this.recovery = new Recovery(config.towDepot);
    this.initial = Array(config.productCount).fill(0);
    this.reloaded = Array(config.productCount).fill(0);
    this.shipped = Array(config.productCount).fill(0);
    this.belt = config.floor?.shipping === 'custom'
      ? new RoutedBelt({ width: config.width, height: config.height, floor: config.floor })
      : new Belt(config.beltStartZ, config.beltEndZ, config.beltPitch, config.beltSpeed);
    if (this.belt instanceof Belt) {
      for (const cell of config.stationCells) this.belt.validateStation(this.map.yOf(cell));
    }
    for (const key of ['boxFeedTicks', 'boxReleaseTicks', 'boxChangeTicks'] as const) {
      if (!Number.isSafeInteger(config[key]) || config[key] < 1) throw new RangeError(key + ' must be a positive integer');
    }
    this.reloadCells = new Set(config.reloadCells);
    this.parked = new Uint8Array(this.map.size);
    this.reloadReserved = new Int32Array(this.map.size).fill(-1);
    this.orderRandom = mulberry32(config.seed ^ 0x9e3779b9);
    this.dispatchRandom = mulberry32(config.seed ^ 0x243f6a88);
    this.policyRandom = mulberry32(config.seed ^ 0xb7e15162);
    this.arrivals = new Arrivals(config);
    this.generator = new OrderGenerator(config, this.orderRandom);
    this.operations = new Operations(config);
    this.previousCells = new Int32Array(config.robotStarts.length);
    if (config.inbound) this.mix = this.generator.expectedUnits(0);
    this.buildLayout();
    this.parkingPlanner = new ParkingPlanner(this.map, this.locations, this.pallets, config.stationCells,
      config.serviceApproaches, config.productCount, this.popularityWindowTicks, this.config.denseStorage,
      config.inbound ? config.reloadCells : undefined,
      this.adaptiveStaging && (config.storagePolicy === 'nearest' || config.storagePolicy === 'station'));
    this.journal.add(0, 'sim.reset', `Generation ${this.generation} started`, 'info', { seed: config.seed });
  }

  // ---------------------------------------------------------------- layout

  private buildLayout(): void {
    const sortedStorage = [...this.config.storageCells].sort((a, b) => a - b);
    this.locations.length = 0;
    this.locationByCell.clear();
    for (let index = 0; index < sortedStorage.length; index++) {
      const cell = sortedStorage[index];
      if (!Number.isInteger(cell) || cell < 0 || cell >= this.map.size || this.locationByCell.has(cell)) {
        throw new Error('Invalid or duplicate storage cell ' + cell);
      }
      const location = { id: index, cell, palletId: -1, reservedBy: -1, revision: 0 };
      this.locations.push(location);
      this.locationByCell.set(cell, location);
    }
    this.pallets.length = 0;
    const initialPallets = this.config.initialPallets
      ?? seededStock(sortedStorage, this.config.seed, this.config.fillRatio, this.config.productCount, this.mix);
    const placed = initialPallets.map(({ cell, product, remaining }) =>
      ({ location: this.locationByCell.get(cell)!, product, remaining }));
    for (let index = 0; index < placed.length; index++) {
      const entry = placed[index];
      if (entry.location.palletId >= 0) throw new Error('Duplicate pallet at cell ' + entry.location.cell);
      if (!Number.isInteger(entry.product) || entry.product < 0 || entry.product >= this.config.productCount
        || !Number.isInteger(entry.remaining) || entry.remaining < 1 || entry.remaining > this.config.palletCapacity) {
        throw new Error('Invalid stock at cell ' + entry.location.cell);
      }
      this.initial[entry.product] += entry.remaining;
      const pallet: Pallet = {
        id: index, product: entry.product, remaining: entry.remaining, cell: entry.location.cell,
        homeLocationId: entry.location.id, carrier: -1, state: 'parked', tripId: -1, revision: 0,
      };
      this.pallets.push(pallet);
      entry.location.palletId = pallet.id;
      this.parked[entry.location.cell] = 1;
    }
    if (this.config.inbound) {
      this.supply = new Supply(this.config, this.initial, this.mix!, (kind, batch) => {
        const sku = productCode(batch.product);
        this.journal.add(this.tick, 'supply.' + kind, `Inbound ${sku} × ${batch.units} ${kind}`, 'info',
          { product: sku, units: batch.units, ordered: batch.ordered, due: batch.due ?? -1 });
      });
    }
    this.stations.length = 0;
    for (let index = 0; index < this.config.stationCells.length; index++) {
      this.stations.push({
        id: index, cell: this.config.stationCells[index], state: 'idle', orderId: -1, boxId: -1, robotId: -1, tripId: -1,
        arm: restingArm(), countdown: 0,
        ordersDone: 0, busyTicks: 0, idleSince: 0, revision: 0,
      });
    }
    this.robots.length = 0;
    for (let index = 0; index < this.config.robotStarts.length; index++) {
      this.robots.push({ id: index, cell: this.config.robotStarts[index], goal: this.config.robotStarts[index], palletId: -1, tripId: -1, pinned: false, state: 'idle', revision: 0 });
      this.previousCells[index] = this.config.robotStarts[index];
    }
  }

  /** Full reset with fresh RNG streams; the same seed reproduces the same run (01.5). */
  reset(): void {
    this.generation++;
    this.tick = 0;
    this.storageEpoch = 0;
    this.denseClearing.reset();
    this.recovery = new Recovery(this.config.towDepot);
    Object.assign(this.stats, emptyStats());
    this.trips.clear();
    this.orders.clear();
    this.boxes.clear();
    this.nextOrderId = 0;
    this.nextTripId = 0;
    this.nextBoxId = 0;
    this.initial.fill(0);
    this.reloaded.fill(0);
    this.shipped.fill(0);
    for (const set of Object.values(this.dirty)) set.clear();
    for (const key of ['orders', 'boxes', 'trips'] as const) {
      this.removals[key].length = 0;
      this.publishedUntil[key] = 0;
    }
    this.parked.fill(0);
    this.reloadReserved.fill(-1);
    this.journal.clear();
    this.progress.reset();
    this.belt.reset();
    this.measurements.reset();
    this.parkingChoices.clear();
    this.parkingPlanner.reset();
    this.lastDispatchMs = 0;
    this.orderRandom = mulberry32(this.config.seed ^ 0x9e3779b9);
    this.dispatchRandom = mulberry32(this.config.seed ^ 0x243f6a88);
    this.policyRandom = mulberry32(this.config.seed ^ 0xb7e15162);
    this.arrivals = new Arrivals(this.config);
    this.generator = new OrderGenerator(this.config, this.orderRandom);
    this.operations = new Operations(this.config);
    this.buildLayout();
    if (this.supply) this.parkingPlanner.recount(this.pallets);
    this.journal.add(0, 'sim.reset', `Generation ${this.generation} started`, 'info', { seed: this.config.seed });
  }

  // ------------------------------------------------------------- step API

  /** Phases 1–9 of the tick. Returns what the host needs to run MAPF. */
  beforeMovement(commands: readonly SimCommand[] = []): CommandResult[] {
    const results: CommandResult[] = [];
    this.parkingPlanner.advance(this.tick);
    for (const command of commands) results.push(this.applyCommand(command));
    this.ingestOrders();
    this.supply?.review(this.tick, this.arrivals.units);
    this.advanceBelt();
    this.advanceDwells();
    if (this.config.denseStorage) this.denseClearing.beforeMovement(this);
    advanceStations(this);
    transferReadyBoxes(this);
    if (this.recovery.active) this.recovery.prepare(this);
    this.recovery.advancePickups(this);
    retryStalledTrips(this);
    this.releasePickupPermits();
    const start = globalThis.performance?.now() ?? 0;
    dispatch(this);
    this.lastDispatchMs = (globalThis.performance?.now() ?? 0) - start;
    return results;
  }

  /** Phases 10–12: apply the host's positions, start operations for arrivals, metrics. */
  afterMovement(nextCells: Int32Array | null): void {
    this.applyMovement(nextCells);
    this.recovery.advance(this);
    this.recovery.pickupLoads(this);
    this.registerArrivals();
    if (this.config.denseStorage) this.denseClearing.afterMovement(this);
    serveWaitingStations(this);
    this.updateMetrics();
    if (this.debug) this.progress.observe(this);
    const problems = this.debug ? checkInvariants(this) : checkInventory(this);
    for (const problem of problems) this.journal.add(this.tick, 'invariant', problem, 'error');
    this.tick++;
  }

  /** Goals and masks for the movement host, published after assignment. */
  movementRequest(): MovementRequest {
    const count = this.robots.length;
    const goals = new Int32Array(count);
    const loaded = new Uint8Array(count);
    const pinned = new Uint8Array(count);
    const serviceTargets = new Int32Array(count).fill(-1);
    const parked = this.recovery.palletMask(this.parked);
    for (const robot of this.robots) {
      goals[robot.id] = robot.goal;
      loaded[robot.id] = robot.palletId >= 0 ? 1 : 0;
      const trip = robot.tripId >= 0 ? this.trips.get(robot.tripId)! : undefined;
      const relocation = robot.relocationId === undefined ? undefined : this.relocations.get(robot.relocationId);
      pinned[robot.id] = relocation ? Number(relocation.stage === 'grab' || relocation.stage === 'park')
        : Number(!!trip && (DWELL_STAGES.has(trip.stage) || (trip.bufferLocationId !== undefined && trip.stage === 'toStation' && robot.cell === trip.goal)));
      if (robot.recovery || robot.pickupTicks !== undefined) pinned[robot.id] = 1;
      else if (trip && this.pallets[trip.palletId].state === 'stranded') pinned[robot.id] = 0;
      if (this.map.isService(robot.goal)) serviceTargets[robot.id] = robot.goal;
    }
    const request = { tick: this.tick, generation: this.generation, goals, loaded, pinned, serviceTargets, parked };
    if (this.flowDispatch) guideHandoffs(this, request);
    return request;
  }

  // ------------------------------------------------------------- commands

  private applyCommand(command: SimCommand): CommandResult {
    switch (command.type) {
      case 'order':
      case 'order-with-code': {
        if (this.arrivals.replay) return { ok: false, reason: 'Replay does not accept additional orders' };
        const normalized = parseOrderLines(command.lines, this.config);
        if (!normalized.ok) {
          this.stats.ordersRejected++;
          this.journal.add(this.tick, 'order.rejected', normalized.reason, 'warn');
          return { ok: false, reason: normalized.reason };
        }
        const order = this.createOrder(normalized.lines, 'manual');
        return { ok: true, orderId: order.id };
      }
      default:
        // Old UI messages and untyped callers must not mutate orders-mode state.
        return { ok: false, reason: 'Unsupported orders command' };
    }
  }

  /** Absolute simulation tick. Return a scheduling ticket; order IDs exist only on arrival. */
  scheduleOrder(atTick: number, lines: readonly LineSpec[]): number {
    return this.arrivals.schedule(atTick, lines, this.tick);
  }

  /** Demand edits affect future arrivals only. Changing a strategy remains a restart. */
  setDemand(settings: DemandSettings, duration = this.config.inbound?.interval ?? 0, at = this.tick): void {
    if (this.arrivals.replay) throw new RangeError('End replay before editing demand');
    if (this.generator.configure(settings, at, duration)) this.updateForecast(at);
  }

  private updateForecast(at: number): void {
    if (!this.supply) return;
    const transition = this.generator.transition(at);
    const settings = this.generator.settings(at);
    this.supply.reforecast(at, this.arrivals.units, this.generator.expectedUnits(at), settings.orderRate,
      transition && { start: at, end: transition.end }, settings.demandPreset === 'uniform');
  }

  get demandWeights(): number[] { return [...this.generator.weightsAt(this.tick)]; }
  demandState(): DemandState {
    return { ...this.generator.settings(this.tick), replay: this.arrivals.replay,
      transition: this.generator.transition(this.tick),
      effectiveRate: this.arrivals.replay ? undefined : this.generator.currentRate(this.tick),
      orders: this.stats.ordersCreated, units: this.arrivals.units.slice() };
  }
  exportInputTrace(): TimedOrder[] { return this.arrivals.export(); }

  parkingPopularity(): ParkingPopularityState { return this.parkingPlanner.state(this.locations, this.pallets); }

  private ingestOrders(): void {
    for (const row of this.arrivals.due(this.tick)) this.createOrder(row.lines, row.source);
    if (this.arrivals.replay) return;
    if (this.supply && this.tick && this.generator.weightsAt(this.tick) !== this.generator.weightsAt(this.tick - 1)) {
      this.updateForecast(this.tick);
    }
    const arrivals = this.generator.arrivals(this.tick);
    for (let index = 0; index < arrivals; index++) {
      const lines = this.generator.next(this.tick);
      if (lines.length) this.createOrder(lines, 'generated');
    }
  }

  private createOrder(lines: readonly LineSpec[], source: NonNullable<TimedOrder['source']>): Order {
    const createdAt = this.tick;
    this.arrivals.record(createdAt, lines, source);
    this.parkingPlanner.accept(lines);
    const orderLines: OrderLine[] = lines.map((line) => ({ product: line.product, requested: line.quantity, reserved: 0, packed: 0 }));
    const order: Order = {
      id: this.nextOrderId++, createdAt, lines: orderLines, state: 'queued', waitReason: 'noStation', stationId: -1, boxId: -1,
      assignedAt: -1, assembledAt: -1, shippedAt: -1, revision: 0,
    };
    this.orders.set(order.id, order);
    this.stats.ordersCreated++;
    this.markOrder(order.id);
    const summary = orderLines.map((line) => `${productCode(line.product)}×${line.requested}`).join(' ');
    this.journal.add(createdAt, 'order.created', `Order ${order.id}: ${summary}`, 'info',
      { order: order.id, orderId: order.id, units: orderLines.reduce((sum, line) => sum + line.requested, 0), source });
    return order;
  }

  // ------------------------------------------------------------ operations

  private advanceBelt(): void {
    if (!this.belt.running) return;
    const exited = this.belt.advance((id) => this.boxes.get(id));
    for (const id of this.belt.slotBox) if (id >= 0) this.markBox(id);
    for (const boxId of exited) {
      const box = this.boxes.get(boxId)!;
      const order = this.orders.get(box.orderId)!;
      if (box.state !== 'onBelt' || order.state !== 'onBelt' || box.shippedAt >= 0 || order.shippedAt >= 0) {
        throw new Error('Duplicate or unmatched exit for box ' + box.id);
      }
      box.state = 'shipped';
      box.shippedAt = this.tick;
      box.beltZ = -1;
      order.state = 'shipped';
      order.shippedAt = this.tick;
      this.stats.ordersShipped++;
      this.stats.unitsShipped += box.items.length;
      for (const product of box.items) this.shipped[product]++;
      const age = this.tick - order.createdAt;
      this.stats.orderAgeSum += age;
      this.stats.orderAgeMax = Math.max(this.stats.orderAgeMax, age);
      this.measurements.shipment({ orderId: order.id, boxId: box.id, createdAt: order.createdAt, assembledAt: order.assembledAt,
        releasedAt: box.releasedAt, shippedAt: order.shippedAt });
      this.markBox(box.id);
      this.markOrder(order.id);
      this.journal.add(this.tick, 'box.shipped', `Box ${box.id} left the belt; order ${order.id} shipped after ${age} ticks`, 'info',
        { box: box.id, order: order.id, orderId: order.id, age, units: box.items.length });
    }
  }

  /** Dwell stages started on earlier ticks: grab, reload, park. */
  private advanceDwells(): void {
    for (const trip of this.trips.values()) {
      if (trip.finishedAt >= 0) continue;
      if (trip.stage !== 'grab' && trip.stage !== 'reload' && trip.stage !== 'park') continue;
      trip.dwell--;
      if (trip.dwell > 0) continue;
      const robot = this.robots[trip.robotId];
      const pallet = this.pallets[trip.palletId];
      if (trip.stage === 'grab') {
        // Home never changes. Nearest may have parked the same pallet elsewhere.
        const location = this.locationByCell.get(pallet.cell);
        if (!location || location.palletId !== pallet.id || location.reservedBy !== -1
          || robot.cell !== pallet.cell || this.parked[pallet.cell] !== 1
          || (!this.config.denseStorage && this.config.storagePolicy === 'original' && location.id !== pallet.homeLocationId)) {
          this.tripError(trip, 'Invalid pickup for pallet ' + pallet.id + ' at cell ' + pallet.cell);
        }
        location.palletId = -1;
        this.markLocation(location.id);
        this.parked[pallet.cell] = 0;
        pallet.state = 'carried';
        pallet.carrier = robot.id;
        pallet.cell = -1;
        robot.palletId = pallet.id;
        this.measurements.palletLift();
        if (this.config.storagePolicy === 'original' || this.config.denseStorage) {
          // Dense relocations change actual pickup positions; static home remains metadata.
          this.reserveLocation(location, trip);
        }
        if (trip.restock) {
          trip.stage = 'toReload';
          trip.goal = trip.reloadCell;
          pallet.state = 'reloading';
        } else {
          trip.stage = 'toStation';
          trip.goal = trip.bufferLocationId === undefined ? this.stations[trip.stationId].cell : this.locations[trip.bufferLocationId].cell;
        }
        this.journal.add(this.tick, 'trip.grabbed', `Robot ${robot.id} picked up pallet ${pallet.id}`, 'info', { trip: trip.id, robot: robot.id, pallet: pallet.id });
      } else if (trip.stage === 'reload') {
        let units = this.config.palletCapacity - pallet.remaining;
        if (this.supply) {
          if (trip.refillProduct === undefined || trip.refillUnits === undefined || trip.refillUnits > units
            || (pallet.remaining > 0 && pallet.product !== trip.refillProduct)) this.tripError(trip, 'Invalid inbound stock claim');
          units = trip.refillUnits;
          this.supply.buffer.load(trip.refillProduct, this.tick, units);
          if (pallet.product !== trip.refillProduct) {
            pallet.product = trip.refillProduct;
            this.parkingPlanner.recount(this.pallets);
          }
          delete trip.refillProduct;
          delete trip.refillUnits;
        }
        this.reloaded[pallet.product] += units;
        pallet.remaining += units;
        pallet.state = 'carried';
        this.stats.reloads++;
        if (trip.reloadCell >= 0) this.reloadReserved[trip.reloadCell] = -1;
        trip.reloadCell = -1;
        this.assignReturnLocation(trip);
        trip.stage = 'toStorage';
        trip.goal = this.locations[trip.returnLocationId].cell;
        this.journal.add(this.tick, 'trip.reloaded', `Pallet ${pallet.id} received ${units} units of ${productCode(pallet.product)}`, 'info',
          { trip: trip.id, pallet: pallet.id, units, product: productCode(pallet.product) });
      } else {
        const location = this.locations[trip.returnLocationId];
        if (!location || location.palletId !== -1 || location.reservedBy !== trip.id
          || robot.cell !== location.cell || this.parked[location.cell] !== 0
          || pallet.carrier !== robot.id || robot.palletId !== pallet.id || pallet.tripId !== trip.id) {
          this.tripError(trip, 'Invalid parking reservation or owner for pallet ' + pallet.id);
        }
        pallet.state = 'parked';
        pallet.cell = location.cell;
        pallet.carrier = -1;
        location.palletId = pallet.id;
        location.reservedBy = -1;
        this.parked[location.cell] = 1;
        robot.palletId = -1;
        robot.tripId = -1;
        robot.goal = robot.cell;
        robot.pinned = false;
        robot.state = 'idle';
        pallet.tripId = -1;
        trip.stage = 'done';
        trip.finishedAt = this.tick;
        this.stats.tripsDone++;
        this.markLocation(location.id);
        this.journal.add(this.tick, 'trip.done', `Robot ${robot.id} parked pallet ${pallet.id} at location ${location.id}`, 'info',
          { trip: trip.id, robot: robot.id, pallet: pallet.id, location: location.id });
      }
      if (trip.stage !== 'done') {
        robot.state = 'moving';
        robot.goal = trip.goal;
      }
      this.markPallet(pallet.id);
      this.markRobot(robot.id);
      this.markTrip(trip.id);
    }
  }

  private applyMovement(nextCells: Int32Array | null): void {
    const movedFrom = this.debug && nextCells ? new Map<Cell, number>() : null;
    for (const robot of this.robots) {
      this.previousCells[robot.id] = robot.cell;
      if (!nextCells) continue;
      const next = nextCells[robot.id];
      if (next === robot.cell) continue;
      if (!Number.isInteger(next) || next < 0 || next >= this.map.size || this.map.isWall(next)
        || (this.map.isService(next) && next !== robot.goal) || (robot.palletId >= 0 && this.parked[next])) {
        this.journal.add(this.tick, 'movement.invalid', 'Invalid destination ' + next + ' for robot ' + robot.id, 'error');
        continue;
      }
      if (!this.map.neighbors(robot.cell).includes(next)) {
        this.journal.add(this.tick, 'movement.invalid', `Robot ${robot.id} cannot move from ${robot.cell} to ${next}`, 'error', { robot: robot.id, from: robot.cell, to: next });
        continue;
      }
      if (movedFrom) {
        const other = movedFrom.get(next);
        if (other !== undefined && this.robots[other].cell === robot.cell) {
          this.journal.add(this.tick, 'movement.swap', 'Head-on swap: robots ' + other + ' and ' + robot.id, 'error');
        }
        movedFrom.set(robot.cell, robot.id);
      }
      robot.cell = next;
      this.markRobot(robot.id);
    }
  }

  /** Robots reaching their trip goal start the next operation; its first dwell tick is consumed next tick. */
  private registerArrivals(): void {
    for (const robot of this.robots) {
      if (robot.recovery || robot.relocationId !== undefined) continue;
      const trip = robot.tripId >= 0 ? this.trips.get(robot.tripId)! : undefined;
      if (trip && this.pallets[trip.palletId].state === 'stranded') continue;
      const pinned = trip !== undefined && (DWELL_STAGES.has(trip.stage) || (trip.bufferLocationId !== undefined && trip.stage === 'toStation' && robot.cell === trip.goal));
      const state = pinned ? 'dwell' : trip ? 'moving' : 'idle';
      if (robot.pinned !== pinned || robot.state !== state) {
        robot.pinned = pinned;
        robot.state = state;
        this.markRobot(robot.id);
      }
      if (!trip || robot.cell !== trip.goal) continue;
      switch (trip.stage) {
        case 'toPallet':
          // The robot waits on the pallet cell until the station releases the next pickup (08.1).
          trip.stage = 'holding';
          robot.state = 'dwell';
          robot.pinned = true;
          this.journal.add(this.tick, 'trip.arrived-pallet', `Robot ${robot.id} arrived at pallet ${trip.palletId} and waits for the station`, 'info', { trip: trip.id, robot: robot.id, pallet: trip.palletId });
          break;
        case 'toReload':
          trip.stage = 'reload';
          trip.dwell = this.config.reloadDwellTicks;
          trip.reloadCell = robot.cell;
          robot.state = 'dwell';
          robot.pinned = true;
          this.pallets[trip.palletId].state = 'reloading';
          this.markPallet(trip.palletId);
          this.journal.add(this.tick, 'trip.arrived-reload', `Robot ${robot.id} arrived at reload bay with pallet ${trip.palletId}`, 'info', { trip: trip.id, robot: robot.id, pallet: trip.palletId });
          break;
        case 'toStorage':
          trip.stage = 'park';
          trip.dwell = this.config.parkTicks;
          robot.state = 'dwell';
          robot.pinned = true;
          this.journal.add(this.tick, 'trip.arrived-storage', `Robot ${robot.id} arrived at location ${trip.returnLocationId} with pallet ${trip.palletId}`, 'info',
            { trip: trip.id, robot: robot.id, pallet: trip.palletId, location: trip.returnLocationId });
          break;
        default:
          break;
      }
      this.markTrip(trip.id);
      this.markRobot(robot.id);
    }
  }

  /** Only report a change of cause, never a line per robot per tick. */
  private logRobotWait(robot: Robot): void {
    const trip = this.trips.get(robot.tripId);
    let reason: 'work' | 'movement' | 'service' | undefined;
    if (!trip) reason = 'work';
    else if (trip.stage === 'holding' || trip.stage === 'waitingReload' || trip.stage === 'service'
      || (trip.stage === 'toStation' && robot.cell === trip.goal)) reason = 'service';
    else if (robot.state === 'moving' && robot.cell !== robot.goal && robot.cell === this.previousCells[robot.id]) reason = 'movement';
    if (!reason) {
      this.waiting.delete(robot);
    } else if (this.waiting.get(robot) !== reason) {
      this.waiting.set(robot, reason);
      this.journal.add(this.tick, trip ? 'trip.wait' : 'robot.wait', 'Robot ' + robot.id + ' waits: ' + reason, 'info',
        { reason, robot: robot.id, cell: robot.cell, goal: robot.goal, trip: robot.tripId, orderId: trip?.orderId ?? -1 });
    }
  }

  private updateMetrics(): void {
    let queued = 0, waitingStock = 0, late = 0, blocked = 0;
    const pending = { count: 0, sum: 0, oldest: 0 };
    const unshipped = { count: 0, sum: 0, oldest: 0 };
    for (const order of this.orders.values()) {
      if (order.createdAt > this.tick || order.state === 'rejected') continue;
      const age = this.tick + 1 - order.createdAt;
      if (order.shippedAt < 0) {
        if (age > this.operations.settings.deadline) late++;
        unshipped.count++;
        unshipped.sum += age;
        unshipped.oldest = Math.max(unshipped.oldest, age);
      }
      if (order.assembledAt >= 0) continue;
      if (order.state === 'queued') {
        queued++;
        if (order.waitReason === 'noStock') waitingStock++;
      }
      pending.count++;
      pending.sum += age;
      pending.oldest = Math.max(pending.oldest, age);
    }
    this.stats.ordersQueued = queued;
    this.stats.ordersWaitingStock = waitingStock;
    this.stats.ticks = this.tick + 1;
    for (const robot of this.robots) {
      if (robot.recovery) continue;
      if (this.journal.trace) this.logRobotWait(robot);
      // Clearing a service approach is empty travel, not a stationary idle tick.
      if (robot.cell !== this.previousCells[robot.id]) {
        this.stats.robotMoveTicks++;
        if (robot.palletId >= 0) this.stats.robotLoadedMoveTicks++;
      } else if (robot.tripId < 0 && robot.relocationId === undefined) {
        this.stats.robotIdleTicks++;
      } else if (robot.state === 'moving' && robot.goal !== robot.cell && !robot.pinned) {
        blocked++;
      }
    }
    let armTicks = 0;
    for (const station of this.stations) {
      if (station.arm.phase !== 'rest') armTicks++;
      if (station.state === 'transferring' || station.state === 'releasing') {
        this.stats.stationBusyTicks++;
        station.busyTicks++;
        this.markStation(station.id);
      } else if (station.state === 'waitingPallet') {
        this.stats.stationWaitingPalletTicks++;
      }
    }
    this.measurements.endTick(this.stats, armTicks, this.stations.length, pending, unshipped);
    this.operations.observe(this, armTicks, late, unshipped.oldest, blocked);
    this.prune();
  }

  /** Keep a short inspection window, not sparse arrays and tombstones for the whole run. */
  private prune(): void {
    const horizon = this.tick - PRUNE_HORIZON;
    if (horizon <= 0) return;
    for (const order of this.orders.values()) {
      if (order.state !== 'shipped' || order.shippedAt >= horizon) continue;
      this.retire('orders', order.id);
      this.retire('boxes', order.boxId);
    }
    for (const trip of this.trips.values()) {
      if (trip.stage === 'done' && trip.finishedAt < horizon) this.retire('trips', trip.id);
    }
  }

  private retire(kind: Retired, id: number): void {
    this[kind].delete(id);
    this.dirty[kind].delete(id);
    if (id < this.publishedUntil[kind]) this.removals[kind].push(id);
  }

  /** Only a trip without a buffer lease may approach the service cell. */
  stagedFor(station: number): Trip | undefined {
    for (const trip of this.trips.values()) if (trip.stationId === station && trip.bufferLocationId !== undefined) return trip;
    return undefined;
  }

  get flowDispatch(): boolean {
    return this.config.orderStrategy === 'flow' && this.adaptiveStaging && this.config.palletStrategy === 'greedy';
  }

  get adaptiveStaging(): boolean {
    return !!this.config.stageNextPallet && this.config.tripPolicy === 'adaptive'
      && !this.config.denseStorage && this.config.maxTripsPerStation === 1;
  }

  get stagingDepth(): number { return this.flowDispatch ? 2 : 1; }

  stagingBuffer(station: Station, excluded: ReadonlySet<number>): StorageLocation | undefined {
    if (!this.config.stageNextPallet || this.config.denseStorage || this.config.maxTripsPerStation !== 1) return undefined;
    const early = this.adaptiveStaging;
    if (station.state !== 'transferring' && !(early && station.state === 'waitingPallet')
      && !(this.flowDispatch && station.state === 'feedingBox')) return undefined;
    // A buffer lease takes a storage cell out of circulation. Keep most spare
    // cells available for returns and passing, including during a refill wave.
    const spare = this.locations.length - this.pallets.length;
    const limit = this.flowDispatch ? Math.min(this.operations.settings.arms * this.stagingDepth, Math.floor(spare * .35))
      : early ? Math.min(this.operations.settings.arms, stagingCapacity(spare)) : Math.min(4, spare);
    let staged = 0;
    let occupied = excluded.size;
    for (const t of this.trips.values()) {
      if (t.bufferLocationId === undefined) continue;
      occupied++;
      if (t.stationId === station.id) staged++;
    }
    if (occupied >= limit || staged >= this.stagingDepth || (staged && station.state !== 'transferring')) return undefined;
    // Only an active pickup for this order qualifies. A future visit in
    // another robot's chain cannot trigger a provisional delivery.
    let ready = false;
    for (const trip of this.trips.values()) {
      if (trip.stationId !== station.id || trip.orderId !== station.orderId) continue;
      if (trip.stage === 'service' || (early && trip.stage === 'toStation')
        || (this.flowDispatch && (trip.stage === 'toPallet' || trip.stage === 'holding' || trip.stage === 'grab'))) {
        ready = true;
        break;
      }
    }
    if (!ready) return undefined;
    const distances = this.loadedDistancesFrom(station.cell, new Set([station.cell]));
    let best: StorageLocation | undefined;
    for (const slot of this.locations) {
      const d = distances[slot.cell];
      if (d < 2 || d > (this.flowDispatch ? 12 : 8) || excluded.has(slot.id) || !this.freeStageSlot(slot)) continue;
      if (!best || d < distances[best.cell]) best = slot;
    }
    return best;
  }

  private freeStageSlot(slot: StorageLocation): boolean {
    return slot.palletId < 0 && slot.reservedBy < 0 && slot.bufferBy === undefined && slot.relocationReservedBy === undefined
      && !this.map.neighbors(slot.cell).some(cell => this.map.isService(cell) || [...this.config.serviceApproaches?.values() ?? []].includes(cell))
      && !this.robots.some(robot => robot.cell === slot.cell || robot.goal === slot.cell);
  }

  loadedStagingDistance(pallet: Pallet, cell: Cell): number {
    return endpointDistance(this, this.loadedDistancesFrom(cell, new Set()), pallet.cell);
  }

  private releasePickupPermits(): void {
    const holding = new Map<number, Trip[]>();
    const bayBusy = new Set<number>();
    for (const trip of this.trips.values()) {
      if (trip.finishedAt >= 0) continue;
      const stationId = trip.stationId;
      if (trip.restock || trip.bufferLocationId !== undefined) {
        if (trip.stage === 'holding') {
          trip.stage = 'grab';
          trip.dwell = this.config.grabTicks;
          this.markTrip(trip.id);
        }
        continue;
      }
      if (blocksStationEntry(trip.stage)) bayBusy.add(stationId);
      for (const visit of trip.visits) {
        if (visit.state === 'reserved' && visit.id !== trip.activeVisitIndex) bayBusy.add(visit.stationId);
      }
      if (trip.stage === 'holding') {
        const list = holding.get(stationId);
        if (list) list.push(trip); else holding.set(stationId, [trip]);
      }
    }
    // Only the nearest ready carrier gets the single door permit.
    const staged = [...this.trips.values()].filter(t => t.bufferLocationId !== undefined && t.stage === 'toStation');
    if (this.flowDispatch) {
      const distance = (trip: Trip) => {
        const cell = this.robots[trip.robotId].cell, goal = this.stations[trip.stationId].cell;
        return Math.abs(this.map.xOf(cell) - this.map.xOf(goal)) + Math.abs(this.map.yOf(cell) - this.map.yOf(goal));
      };
      staged.sort((a, b) => distance(a) - distance(b));
    }
    for (const trip of staged) {
      const buffer = trip.bufferLocationId;
      if (buffer === undefined || trip.stage !== 'toStation' || bayBusy.has(trip.stationId)
        || stationTripsInFlight(this, trip.stationId) >= this.config.maxTripsPerStation) continue;
      const robot = this.robots[trip.robotId];
      const station = this.stations[trip.stationId];
      const slot = this.locations[buffer];
      if (robot.palletId !== trip.palletId || slot.bufferBy !== trip.id || station.state !== 'waitingPallet'
        || (!this.flowDispatch && this.robots.some(r => r.cell === station.cell))
        || this.loadedDistancesFrom(robot.cell, new Set([station.cell]))[station.cell] < 0) continue;
      delete slot.bufferBy;
      delete trip.bufferLocationId;
      robot.pinned = false;
      robot.state = 'moving';
      trip.goal = robot.goal = station.cell;
      bayBusy.add(station.id);
      this.markTrip(trip.id); this.markLocation(slot.id); this.markRobot(robot.id);
      this.journal.add(this.tick, 'trip.staging-release', 'Staged pallet may approach its station', 'info', { trip: trip.id, station: station.id, robot: robot.id, cell: slot.cell });
    }
    for (const [stationId, trips] of holding) {
      if (bayBusy.has(stationId)) continue;
      const trip = trips.sort((a, b) => a.id - b.id)[0];
      const robot = this.robots[trip.robotId];
      if (robot.cell !== trip.goal) continue;
      trip.stage = 'grab';
      trip.dwell = this.config.grabTicks;
      this.markTrip(trip.id);
      this.journal.add(this.tick, 'trip.permit', `Trip ${trip.id} may grab pallet ${trip.palletId} for station ${stationId}`, 'info', { trip: trip.id, station: stationId });
    }
  }

  // ---------------------------------------------------- dispatch helpers

  createBox(orderId: number, stationId: number): number {
    const box: Box = {
      id: this.nextBoxId++, orderId, stationId, items: [], state: 'feeding', beltSlot: -1, beltZ: -1,
      createdAt: this.tick, closedAt: -1, releasedAt: -1, shippedAt: -1, revision: 0,
    };
    this.boxes.set(box.id, box);
    this.markBox(box.id);
    return box.id;
  }

  /** A rejected proposal batch changes no counters, goals, reserves or IDs. */
  createTrips(proposals: readonly TripProposal[]): Trip[] | null {
    const pallets = new Set<number>();
    const robots = new Set<number>();
    const stationCounts = new Map<number, number>();
    const lineClaims = new Map<OrderLine, number>();
    const futureStationOwners = new Set<number>();
    const lines: OrderLine[][] = [];
    const buffers = new Set<number>();
    const stagedStations = new Set<number>();
    // Preflight against the same snapshot with local overlays for same-batch claims.
    for (const { order, product, quantity, pallet, robot, stationId, followups = [], bufferLocationId } of proposals) {
      if (this.pallets[pallet.id] !== pallet || this.robots[robot.id] !== robot || robot.state !== 'idle' || robot.pinned
        || pallet.tripId >= 0 || robot.tripId >= 0 || robot.palletId >= 0 || pallet.state !== 'parked'
        || pallet.relocationId !== undefined || robot.relocationId !== undefined
        || pallet.product !== product || pallets.has(pallet.id) || robots.has(robot.id)
        || (followups.length > 0 && this.config.tripPolicy === 'single')) return null;
      const staged = bufferLocationId !== undefined;
      if (staged) {
        const slot = this.locations[bufferLocationId];
        if (followups.length || !slot || stagedStations.has(stationId)
          || this.stagingBuffer(this.stations[stationId], buffers)?.id !== bufferLocationId
          || this.loadedStagingDistance(pallet, slot.cell) < 0) return null;
        stagedStations.add(stationId); buffers.add(bufferLocationId);
      }
      const claims: OrderLine[] = [];
      let available = pallet.remaining;
      const candidates = [{ order, quantity, stationId }, ...followups];
      for (const [index, candidate] of candidates.entries()) {
        const { order: target, stationId: station, quantity: units } = candidate;
        if (this.orders.get(target.id) !== target || (target.state !== 'assigned' && target.state !== 'assembling')
          || target.createdAt > this.tick || target.stationId !== station || this.stations[station]?.orderId !== target.id
          || !Number.isInteger(units) || units <= 0) return null;
        const count = stationCounts.get(station) ?? stationTripsInFlight(this, station);
        if (!staged && count >= this.config.maxTripsPerStation) return null;
        if (index > 0) {
          const decision = followups[index - 1].decision;
          if (count !== 0 || futureStationOwners.has(station)
            || !canContinueAt(this, this.stations[station])
            || decision.tick !== this.tick || decision.reason !== 'chain-at-issue' || !(decision.score > 0) || !Number.isFinite(decision.score)
            || decision.visitId !== index || decision.orderId !== target.id || decision.stationId !== station
            || decision.fromGoal !== this.stations[candidates[index - 1].stationId]?.cell
            || decision.toGoal !== this.stations[station].cell) return null;
          futureStationOwners.add(station);
        }
        const line = target.lines.find(entry => entry.product === product);
        if (!line) return null;
        const claimed = lineClaims.get(line) ?? 0;
        if (Math.min(available, line.requested - line.packed - line.reserved - claimed) !== units) return null;
        if (!staged) stationCounts.set(station, count + 1);
        lineClaims.set(line, claimed + units);
        claims.push(line);
        available -= units;
      }
      pallets.add(pallet.id);
      robots.add(robot.id);
      lines.push(claims);
    }
    return proposals.map((proposal, i) => this.commitTrip(proposal, lines[i]));
  }

  /** Single-row API uses the very same atomic path as the joint matcher. */
  createTrip(order: Order, product: ProductIndex, quantity: number, pallet: Pallet, robot: Robot, stationId: number): Trip | null {
    return this.createTrips([{ order, product, quantity, pallet, robot, stationId }])?.[0] ?? null;
  }

  private reserveVisit(trip: Trip, order: Order, stationId: number, quantity: number,
    line: OrderLine, decision?: VisitProposal['decision']): TripVisit {
    const visit: TripVisit = {
      id: trip.visits.length, orderId: order.id, stationId, quantity, remaining: quantity,
      state: 'reserved', plannedAt: this.tick, startedAt: -1, finishedAt: -1, ...(decision && { decision: { ...decision } }),
    };
    trip.visits.push(visit);
    line.reserved += quantity;
    if (visit.decision) trip.planDecision = visit.decision;
    this.markOrder(order.id);
    return visit;
  }

  private leaseBuffer(trip: Trip, id: number): void {
    trip.bufferLocationId = id;
    this.locations[id].bufferBy = trip.id;
    this.markLocation(id);
    this.journal.add(this.tick, 'trip.staging-start', 'Reserved a buffer for the next pallet', 'info',
      { trip: trip.id, station: trip.stationId, robot: trip.robotId, pallet: trip.palletId, cell: this.locations[id].cell });
  }

  private commitTrip({ order, product, quantity, pallet, robot, stationId, followups = [], bufferLocationId }: TripProposal, lines: OrderLine[]): Trip {
    const trip: Trip = {
      id: this.nextTripId++, robotId: robot.id, palletId: pallet.id, orderId: order.id, stationId, product, quantity,
      stage: 'toPallet', activeVisitIndex: 0, visits: [], goal: pallet.cell, dwell: 0,
      returnLocationId: -1, reloadCell: -1, startedAt: this.tick, finishedAt: -1, revision: 0,
    };
    if (bufferLocationId !== undefined) this.leaseBuffer(trip, bufferLocationId);
    this.reserveVisit(trip, order, stationId, quantity, lines[0]);
    for (const [i, proposal] of followups.entries()) {
      this.reserveVisit(trip, proposal.order, proposal.stationId, proposal.quantity, lines[i + 1], proposal.decision);
    }
    pallet.tripId = trip.id;
    robot.tripId = trip.id;
    robot.goal = pallet.cell;
    robot.state = 'moving';
    this.trips.set(trip.id, trip);
    this.stats.tripsCreated++;
    this.markPallet(pallet.id);
    this.markRobot(robot.id);
    this.markTrip(trip.id);
    return trip;
  }

  /** Called after retraction, while the robot still stands at the completed visit. */
  finishVisit(trip: Trip): boolean {
    const visit = trip.visits[trip.activeVisitIndex];
    if (!visit || visit.state !== 'serving' || visit.remaining !== 0 || trip.stage !== 'service') {
      this.tripError(trip, 'Cannot finish a visit with unsettled commitments');
    }
    visit.state = 'done';
    visit.finishedAt = this.tick;
    const next = trip.visits[visit.id + 1];
    if (next) {
      this.activateVisit(trip, next);
      return true;
    }
    trip.activeVisitIndex = -1;
    this.markTrip(trip.id);
    return false;
  }

  private activateVisit(trip: Trip, next: TripVisit): void {
    const robot = this.robots[trip.robotId];
    trip.activeVisitIndex = next.id;
    trip.orderId = next.orderId;
    trip.stationId = next.stationId;
    trip.quantity = next.quantity;
    trip.stage = 'toStation';
    trip.goal = this.stations[next.stationId].cell;
    robot.goal = trip.goal;
    robot.state = 'moving';
    robot.pinned = false;
    this.markTrip(trip.id);
    this.markRobot(robot.id);
  }

  /** Validate everything, then convert the current storage tail into a service goal. */
  redirectReturningTrip(trip: Trip, { order, stationId, quantity, decision }: VisitProposal, buffer?: StorageLocation): boolean {
    const pallet = this.pallets[trip.palletId];
    const robot = this.robots[trip.robotId];
    const location = this.locations[trip.returnLocationId];
    const station = this.stations[stationId];
    const line = order.lines.find(entry => entry.product === trip.product);
    if (this.config.tripPolicy !== 'adaptive' || this.trips.get(trip.id) !== trip
      || !(this.flowDispatch ? availableCarrier(this, trip) : revisableStorageTail(this, trip))
      || trip.activeVisitIndex !== -1 || trip.visits.some(v => v.state !== 'done')
      || !pallet || pallet.carrier !== robot?.id || pallet.tripId !== trip.id || pallet.state !== 'carried'
      || pallet.product !== trip.product || !robot || robot.palletId !== pallet.id || robot.tripId !== trip.id || robot.pinned
      || !location || location.reservedBy !== trip.id || location.palletId !== -1 || robot.cell === location.cell
      || trip.goal !== location.cell || robot.goal !== trip.goal
      || (!this.config.denseStorage && this.config.storagePolicy === 'original' && location.id !== pallet.homeLocationId)
      || this.orders.get(order.id) !== order || order.createdAt > this.tick
      || (order.state !== 'assigned' && order.state !== 'assembling')
      || (!this.flowDispatch && order.assignedAt !== this.tick)
      || !station || station.orderId !== order.id || order.stationId !== stationId
      || (buffer ? !this.flowDispatch || this.stagingBuffer(station, new Set()) !== buffer
        : !canContinueAt(this, station))
      || !line || !Number.isInteger(quantity) || quantity <= 0
      || Math.min(pallet.remaining, line.requested - line.packed - line.reserved) !== quantity
      || decision.tick !== this.tick || decision.reason !== 'reuse-carried-pallet' || !(decision.score > 0) || !Number.isFinite(decision.score)
      || decision.visitId !== trip.visits.length || decision.orderId !== order.id || decision.stationId !== stationId
      || decision.fromGoal !== trip.goal || decision.toGoal !== station.cell) return false;
    if (this.config.storagePolicy !== 'original' && !this.config.denseStorage) {
      location.reservedBy = -1;
      trip.returnLocationId = -1;
      this.markLocation(location.id);
    }
    trip.parking = undefined;
    this.parkingChoices.delete(trip.id);
    const visit = this.reserveVisit(trip, order, stationId, quantity, line, decision);
    this.activateVisit(trip, visit);
    if (buffer) {
      this.leaseBuffer(trip, buffer.id);
      robot.goal = trip.goal = buffer.cell;
    }
    this.measurements.rerouteAccepted();
    this.journal.add(this.tick, 'trip.retarget',
      'Trip ' + trip.id + ' replaces parking ' + location.id + ' with station ' + stationId + ' for order ' + order.id,
      'info', { ...decision, trip: trip.id, robot: robot.id, pallet: pallet.id, station: stationId, quantity,
        fromCell: robot.cell, fromParkingLocationId: location.id, triggerOrderId: order.id });
    return true;
  }

  /** Fail closed: never fabricate a parking location or drop a carried pallet on a bad map. */
  private tripError(trip: Trip, reason: string): never {
    this.journal.add(this.tick, 'trip.error', reason, 'error', { trip: trip.id, pallet: trip.palletId });
    throw new Error(reason);
  }

  private recordParking(trip: Trip, source: Cell, selected: ParkingChoice, choices: readonly ParkingChoice[],
    reason: ParkingDecision['reason'], popularity?: ParkingPopularityState): void {
    const policy = this.config.storagePolicy;
    const product = this.pallets[trip.palletId].product;
    const decision: ParkingDecision = {
      tripId: trip.id, tick: this.tick, selected: selected.locationId, policy, reason, sourceCell: source,
      product, evaluated: choices.length, choices, popularity,
    };
    this.parkingChoices.set(trip.id, decision);
    if (this.parkingChoices.size > 8) this.parkingChoices.delete(this.parkingChoices.keys().next().value!);
    // Keep an explainable receipt with every retained trip. Only the recent
    // matrices contain every legal cell; do not keep O(trips × slots) history.
    const alternatives: ParkingChoice[] = [];
    const inZone = (choice: ParkingChoice) => Number(choice.zoneProduct === product);
    const compare = (a: ParkingChoice, b: ParkingChoice) => inZone(b) - inZone(a) || a.cost - b.cost || a.locationId - b.locationId;
    for (const choice of choices) {
      if (choice.locationId === selected.locationId) continue;
      const index = alternatives.findIndex(old => compare(choice, old) < 0);
      if (index >= 0) alternatives.splice(index, 0, choice);
      else if (alternatives.length < 4) alternatives.push(choice);
      if (alternatives.length > 4) alternatives.pop();
    }
    trip.parking = { ...decision, choices: [selected, ...alternatives] };
    this.markTrip(trip.id);
    this.journal.add(this.tick, 'trip.parking',
      `Trip ${trip.id} parks at ${selected.locationId}: ${policy}/${reason}, ${selected.cost} loaded cells from ${source}`,
      'info', { trip: trip.id, orderId: trip.orderId, pallet: trip.palletId, location: selected.locationId, sourceCell: source,
        cost: selected.cost, policy, reason, evaluated: choices.length, product: productCode(product),
        ...(popularity ? { fromTick: popularity.fromTick, toTick: popularity.toTick, coldInHotZones: popularity.coldInHotZones } : {}) });
  }

  /** Called after unloading or mandatory reload, never at dispatch. The Original slot is already held. */
  assignReturnLocation(trip: Trip): void {
    const robot = this.robots[trip.robotId];
    const pallet = this.pallets[trip.palletId];
    const station = this.stations[trip.stationId];
    const afterService = trip.stage === 'service' && station?.robotId === -1 && station.tripId === -1 && station.cell === robot?.cell;
    const afterReload = trip.stage === 'reload' && robot && this.reloadCells.has(robot.cell) && trip.reloadCell < 0;
    if ((!afterService && !afterReload) || this.trips.get(trip.id) !== trip || trip.parking || !pallet || !robot
      || trip.activeVisitIndex >= 0 || trip.visits.some(v => v.state !== 'done')
      || pallet.tripId !== trip.id || robot.tripId !== trip.id || pallet.carrier !== robot.id || robot.palletId !== pallet.id
      || (pallet.remaining <= 0 && !(this.supply && afterService && pallet.remaining === 0))) {
      this.tripError(trip, 'Parking requires a completed service or reload with the trip pallet still carried');
    }
    const source = robot.cell;
    if (this.config.storagePolicy === 'original') {
      const home = this.locations[this.config.denseStorage ? trip.returnLocationId : pallet.homeLocationId];
      if (trip.returnLocationId !== home.id || home.reservedBy !== trip.id || home.palletId >= 0) {
        this.tripError(trip, 'Lost home reservation for trip ' + trip.id);
      }
      const cost = this.loadedDistancesFrom(source, new Set([source]))[home.cell];
      const selected = { locationId: home.id, cost };
      this.recordParking(trip, source, selected, [selected], 'home');
      return;
    }
    const fallback = this.config.denseStorage ? this.locations[trip.returnLocationId] : undefined;
    const distances = fallback ? this.projectedLoadedDistancesFrom(source, new Set([source]), fallback.cell)
      : this.loadedDistancesFrom(source, new Set([source]));
    const popularity = this.config.storagePolicy === 'popularity' ? this.parkingPopularity() : undefined;
    // A new destination must not create a new bottleneck while the reserved pickup
    // fallback is already included in other trips' projected maps.
    const locations = fallback ? this.locations.map(location => location === fallback
      ? { ...location, reservedBy: -1 } : location) : this.locations;
    if (fallback) {
      for (const location of locations) {
        if (location.id === fallback.id || location.palletId >= 0 || location.reservedBy >= 0 || distances[location.cell] < 0) continue;
        if (location.relocationReservedBy !== undefined || !this.denseParkingSafe(source, location.cell)) distances[location.cell] = -1;
      }
      if (distances[fallback.cell] < 0) distances[fallback.cell] = this.loadedDistancesFrom(source, new Set([source]))[fallback.cell];
    }
    const next = this.supply && !popularity ? !pallet.remaining ? 'inbound' : afterReload ? 'packing' : undefined : undefined;
    const stationFirst = this.config.storagePolicy === 'station' && next === 'packing';
    const { selected, preferred, choices } = this.parkingPlanner.select(locations, distances, pallet.product, popularity, next, stationFirst);
    if (!selected) this.tripError(trip, 'No reachable storage cell for trip ' + trip.id);
    if (!fallback || selected.locationId !== fallback.id) {
      if (fallback) {
        fallback.reservedBy = -1;
        trip.returnLocationId = -1;
        this.markLocation(fallback.id);
      }
      this.reserveLocation(this.locations[selected.locationId], trip);
    }
    this.recordParking(trip, source, selected, choices, popularity ? preferred ? 'preferred-zone' : 'nearest-fallback' : next ?? 'nearest', popularity);
  }

  private reserveLocation(location: StorageLocation, trip: Trip): void {
    if (location.palletId >= 0 || location.reservedBy >= 0 || location.relocationReservedBy !== undefined || location.bufferBy !== undefined || trip.returnLocationId >= 0) {
      this.tripError(trip, 'Duplicate parking reservation at location ' + location.id);
    }
    location.reservedBy = trip.id;
    trip.returnLocationId = location.id;
    this.markLocation(location.id);
  }

  /** Fill free pallets after dispatching all possible customer visits. */
  dispatchRestocks(): void {
    const supply = this.supply;
    if (!supply?.buffer.hasStock) return;
    const bays = [...this.reloadCells].filter(c => this.reloadReserved[c] < 0);
    if (!bays.length) return;
    // A large delivery should not draw the entire fleet into the reload aisle.
    // Only dedicated trips count here. A returning robot can still refill its own pallet.
    // A queued batch cannot start its lead time until an entire lot fits.
    // Temporarily lend idle robots to putaway after customer trips are issued.
    const blocked = supply.buffer.waitingForSpace;
    const share = this.adaptiveStaging && blocked ? .30 : .15;
    let budget = Math.ceil(this.operations.settings.robots * share);
    for (const t of this.trips.values()) if (t.restock && t.stage !== 'done') budget--;
    if (budget <= 0) return;
    const idle = this.robots.filter(r => this.operations.robot(r.id) && r.tripId < 0 && r.palletId < 0
      && r.relocationId === undefined && !r.pinned && r.state === 'idle');
    if (!idle.length) return;
    // When packing is behind, keep dedicated trips for the biggest loads.
    // A shortage or blocked inbound delivery still takes precedence.
    const busy = !blocked && this.stats.ordersQueued > this.stats.ordersWaitingStock + this.operations.settings.arms;
    const candidates = this.pallets.filter(p => {
      if (p.state !== 'parked' || p.tripId >= 0 || p.relocationId !== undefined) return false;
      if (busy && p.remaining > 2) return false;
      return !p.remaining || supply.refillUnits(p, p.product, blocked) > 0;
    });
    const none = new Set<Cell>();
    const handling = this.config.grabTicks + this.config.reloadDwellTicks + this.config.parkTicks;
    while (bays.length && idle.length && candidates.length && budget > 0) {
      const next = supply.nextProduct();
      if (next === undefined && !candidates.some(p => supply.refillUnits(p, p.product, blocked))) break;
      // Compare the nearest free inlet and nearest idle robot for each
      // candidate. Starting the searches at every endpoint avoids a bias
      // toward the first dock in the layout, even on split or custom floors.
      const toBay = this.projectedLoadedDistancesFrom(bays, none);
      const pickup = this.map.bfs(idle.map(r => r.cell), cell => this.map.passableEmpty(cell, none));
      let best = Infinity, slot = -1, refillUnits = 0, product = -1;
      for (const [i, p] of candidates.entries()) {
        const sku = p.remaining ? p.product : next;
        if (sku === undefined || pickup[p.cell] < 0) continue;
        const units = supply.refillUnits(p, sku, blocked);
        if (!units) continue;
        const loaded = endpointDistance(this, toBay, p.cell);
        if (loaded < 0) continue;
        const cost = (pickup[p.cell] + loaded + handling) / units;
        if (cost < best) {
          slot = i; best = cost; refillUnits = units; product = sku;
        }
      }
      if (slot < 0) break;
      const [pallet] = candidates.splice(slot, 1);
      const distances = this.emptyDistancesFrom(pallet.cell);
      const nearest = idle.findIndex(r => (this.map.isService(r.cell)
        ? endpointDistance(this, distances, r.cell) : distances[r.cell]) === pickup[pallet.cell]);
      const loaded = this.projectedLoadedDistancesFrom(pallet.cell, none);
      const distance = endpointDistance(this, toBay, pallet.cell);
      const dock = bays.findIndex(c => endpointDistance(this, loaded, c) === distance);
      if (nearest < 0 || dock < 0) continue;
      const [robot] = idle.splice(nearest, 1);
      const [bay] = bays.splice(dock, 1);
      supply.buffer.claim(product, refillUnits);
      const id = this.nextTripId++;
      this.reloadReserved[bay] = id;
      this.trips.set(id, { id, restock: true, robotId: robot.id, palletId: pallet.id, product, refillProduct: product, refillUnits,
        orderId: -1, stationId: -1, quantity: 0, activeVisitIndex: -1, visits: [], stage: 'toPallet', goal: pallet.cell,
        dwell: 0, returnLocationId: -1, reloadCell: bay, startedAt: this.tick, finishedAt: -1, revision: 0 });
      robot.tripId = pallet.tripId = id;
      robot.goal = pallet.cell;
      robot.state = 'moving';
      this.stats.tripsCreated++;
      this.markPallet(pallet.id);
      this.markRobot(robot.id);
      this.markTrip(id);
      this.journal.add(this.tick, 'trip.restock', `Collect pallet ${pallet.id} for ${refillUnits} units of ${productCode(product)}`, 'info',
        { trip: id, robot: robot.id, pallet: pallet.id, product: productCode(product), units: refillUnits });
      budget--;
    }
  }

  /** Nearest free reload bay for a loaded robot standing on `fromCell`. */
  claimReloadCell(fromCell: Cell, tripId: number): Cell {
    // No other service cell is transit-passable. Reach the candidate bay
    // via its last approach step, not via a possibly occupied adjacent bay.
    const distances = this.loadedDistancesFrom(fromCell, new Set());
    let best: Cell = -1;
    let bestDistance = -1;
    for (const cell of this.reloadCells) {
      if (this.reloadReserved[cell] >= 0) continue;
      const distance = endpointDistance(this, distances, cell);
      if (distance < 0) continue;
      if (bestDistance < 0 || distance < bestDistance) {
        best = cell;
        bestDistance = distance;
      }
    }
    if (best >= 0) this.reloadReserved[best] = tripId;
    return best;
  }

  // --------------------------------------------------------------- queries

  loadedDistancesFrom(source: Cell | readonly Cell[], allowedService: ReadonlySet<Cell>): Int32Array {
    const parked = this.parked;
    const map = this.map;
    return map.bfs(typeof source === 'number' ? [source] : source, cell => map.passableLoaded(cell, parked, allowedService));
  }

  /** Score routes with committed parked destinations already obstructing through travel. */
  projectedLoadedDistancesFrom(source: Cell | readonly Cell[], allowedService: ReadonlySet<Cell>, ownCell = -1): Int32Array {
    if (!this.config.denseStorage) return this.loadedDistancesFrom(source, allowedService);
    const sources = typeof source === 'number' ? [source] : source;
    return this.map.bfs(sources, cell => this.map.passableLoaded(cell, this.parked, allowedService)
      && (cell === ownCell || ((this.locationByCell.get(cell)?.reservedBy ?? -1) < 0
        && this.locationByCell.get(cell)?.relocationReservedBy === undefined)));
  }

  loadedPickupQuotes(station: Cell): (palletCell: Cell) => number {
    const approach = this.config.denseStorage ? this.config.serviceApproaches?.get(station) : undefined;
    const distances = this.projectedLoadedDistancesFrom(approach ?? station, new Set([station]));
    return palletCell => {
      if (approach === palletCell) return 1; // obstacle itself is lifted before the last step
      if (approach !== undefined && (this.parked[approach] || (this.locationByCell.get(approach)?.reservedBy ?? -1) >= 0
        || this.locationByCell.get(approach)?.relocationReservedBy !== undefined)) return -1;
      const cost = endpointDistance(this, distances, palletCell);
      return cost < 0 ? -1 : cost + Number(approach !== undefined);
    };
  }

  private denseParkingSafe(source: Cell, target: Cell): boolean {
    const before = this.projectedLoadedDistancesFrom(source, new Set());
    if ([...this.config.serviceApproaches?.values() ?? []].some(cell => cell === target)) return false;
    const neighbors = this.map.neighbors(target).filter(cell => before[cell] >= 0 && !this.map.isService(cell));
    if (neighbors.length <= 1) return true;
    const reachable = this.map.bfs([neighbors[0]], cell => cell !== target && before[cell] >= 0 && !this.map.isService(cell));
    return neighbors.every(cell => reachable[cell] >= 0);
  }

  emptyDistancesFrom(source: Cell): Int32Array {
    const map = this.map;
    const none = new Set<Cell>();
    return map.bfs([source], (cell) => map.passableEmpty(cell, none));
  }

  productCode(product: ProductIndex): string {
    return productCode(product);
  }

  // ------------------------------------------------------------- protocol

  private mark(kind: EntityKind, id: number): void { this.dirty[kind].add(id); }
  markOrder(id: number): void { this.mark('orders', id); this.orders.get(id)!.revision++; }
  markPallet(id: number): void { this.mark('pallets', id); this.pallets[id].revision++; }
  markLocation(id: number): void { this.dirty.locations.add(id); this.locations[id].revision++; this.storageEpoch++; }
  markStation(id: number): void { this.mark('stations', id); this.stations[id].revision++; }
  markBox(id: number): void { this.mark('boxes', id); this.boxes.get(id)!.revision++; }
  markTrip(id: number): void { this.mark('trips', id); this.trips.get(id)!.revision++; }
  markRobot(id: number): void { this.mark('robots', id); this.robots[id].revision++; }

  private copyOrder(order: Order): Order { return { ...order, lines: order.lines.map((line) => ({ ...line })) }; }
  private copyStation(station: Station): Station { return { ...station, arm: { ...station.arm } }; }
  private copyBox(box: Box): Box { return { ...box, items: box.items.slice() }; }
  private copyTrip(trip: Trip): Trip {
    return { ...trip, visits: trip.visits.map(v => ({ ...v, ...(v.decision && { decision: { ...v.decision } }) })),
      ...(trip.planDecision && { planDecision: { ...trip.planDecision } }) };
  }
  private copyEntity<T extends object>(entity: T): T { return { ...entity }; }

  /** Changes since the previous delta. Copies are shallow except for nested mutable fields. */
  collectDelta(): SimDelta {
    const ids = (kind: EntityKind): number[] => [...this.dirty[kind]];
    const delta: SimDelta = {
      type: 'sim-delta', protocol: SIM_PROTOCOL, generation: this.generation, tick: this.tick, firstError: this.journal.firstError,
      demand: this.demandState(),
      denseClearing: this.denseClearing.view,
      relocations: [...this.relocations.values()].map(move => ({ ...move })),
      orders: ids('orders').map((id) => this.copyOrder(this.orders.get(id)!)),
      pallets: ids('pallets').map((id) => this.copyEntity(this.pallets[id])),
      locations: ids('locations').map((id) => this.copyEntity(this.locations[id])),
      stations: ids('stations').map((id) => this.copyStation(this.stations[id])),
      boxes: ids('boxes').map((id) => this.copyBox(this.boxes.get(id)!)),
      trips: ids('trips').map((id) => this.copyTrip(this.trips.get(id)!)),
      robots: ids('robots').map((id) => this.copyEntity(this.robots[id])),
      removedOrders: this.removals.orders.slice(),
      removedBoxes: this.removals.boxes.slice(),
      removedTrips: this.removals.trips.slice(),
    };
    this.published();
    return delta;
  }

  /** Full state for a (re)connecting UI; pruned entities are not included. */
  snapshot(): SimSnapshot {
    const demand = this.demandState();
    const snapshot: SimSnapshot = {
      type: 'sim-snapshot', protocol: SIM_PROTOCOL, generation: this.generation, tick: this.tick, firstError: this.journal.firstError,
      demand,
      denseClearing: this.denseClearing.view,
      relocations: [...this.relocations.values()].map(move => ({ ...move })),
      orders: Array.from(this.orders.values(), (order) => this.copyOrder(order)),
      pallets: this.pallets.map((pallet) => this.copyEntity(pallet)),
      locations: this.locations.map((location) => this.copyEntity(location)),
      stations: this.stations.map((station) => this.copyStation(station)),
      boxes: Array.from(this.boxes.values(), (box) => this.copyBox(box)),
      trips: Array.from(this.trips.values(), (trip) => this.copyTrip(trip)),
      robots: this.robots.map((robot) => this.copyEntity(robot)),
      products: activeProducts(this.config.productCount),
      demandWeights: this.demandWeights,
      config: {
        ...(this.config.floor && { floor: this.config.floor }),
        width: this.config.width, height: this.config.height, boxCapacity: this.config.boxCapacity, palletCapacity: this.config.palletCapacity,
        popularityWindowTicks: this.popularityWindowTicks, pickTicks: this.config.pickTicks,
        inbound: this.config.inbound, initialMix: this.mix,
        fillRatio: this.config.fillRatio, orderRate: demand.orderRate, storagePolicy: this.config.storagePolicy, demandPreset: demand.demandPreset,
        seed: this.config.seed, maxTripsPerStation: this.config.maxTripsPerStation, productCount: this.config.productCount, initialPallets: this.config.initialPallets?.map(row => ({ ...row })) ?? null,
        orderStrategy: this.config.orderStrategy, palletStrategy: this.config.palletStrategy, dispatchStrategy: this.config.dispatchStrategy,
        stageNextPallet: !!this.config.stageNextPallet, tripPolicy: this.config.tripPolicy, denseStorage: this.config.denseStorage, clearingPolicy: this.config.clearingPolicy,
        belt: { startZ: this.belt.startZ, endZ: this.belt.endZ, pitch: this.config.beltPitch, speed: this.config.beltSpeed, slots: this.belt.slotCount },
        timings: {
          setupTicks: this.config.setupTicks, pickTicks: this.config.pickTicks,
          boxFeedTicks: this.config.boxFeedTicks, boxReleaseTicks: this.config.boxReleaseTicks,
          grabTicks: this.config.grabTicks, parkTicks: this.config.parkTicks, reloadDwellTicks: this.config.reloadDwellTicks,
        },
      },
      stats: { ...this.stats },
    };
    this.published();
    return snapshot;
  }

  private published(): void {
    this.publishedUntil.orders = this.nextOrderId;
    this.publishedUntil.boxes = this.nextBoxId;
    this.publishedUntil.trips = this.nextTripId;
    for (const set of Object.values(this.dirty)) set.clear();
    for (const ids of Object.values(this.removals)) ids.length = 0;
  }

  // ------------------------------------------------------------- invariants

  /** Physical inventory by SKU. Reservations are promises, not additional units. */
  inventoryByProduct(): ProductTotal[] {
    const totals = this.initial.map((initial, product) => ({
      initial, reloaded: this.reloaded[product], shipped: this.shipped[product],
      onPallets: 0, inHands: 0, inBoxes: 0,
    }));
    for (const pallet of this.pallets) totals[pallet.product].onPallets += pallet.remaining;
    for (const station of this.stations) if (station.arm.hand >= 0) totals[station.arm.hand].inHands++;
    for (const box of this.boxes.values()) {
      if (box.state !== 'shipped') for (const product of box.items) totals[product].inBoxes++;
    }
    return totals;
  }

  inventoryTotals(): ProductTotal {
    const sum = { initial: 0, reloaded: 0, onPallets: 0, inHands: 0, inBoxes: 0, shipped: 0 };
    for (const row of this.inventoryByProduct()) {
      for (const key of Object.keys(sum) as (keyof ProductTotal)[]) sum[key] += row[key];
    }
    return sum;
  }
}

function emptyStats(): SimStats {
  return {
    ticks: 0, ordersCreated: 0, ordersAssigned: 0, ordersAssembled: 0, ordersShipped: 0, ordersRejected: 0, unitsShipped: 0, unitsPacked: 0,
    tripsCreated: 0, tripsDone: 0, reloads: 0, robotMoveTicks: 0, robotLoadedMoveTicks: 0, robotIdleTicks: 0,
    stationBusyTicks: 0, stationWaitingPalletTicks: 0, stationWaitingWindowTicks: 0, ordersQueued: 0, ordersWaitingStock: 0, orderAgeSum: 0, orderAgeMax: 0, densePlans: 0, denseMovesStarted: 0, denseMovesDone: 0, denseMovesCancelled: 0, denseUnresolved: 0, denseMaxConcurrent: 0,
  };
}

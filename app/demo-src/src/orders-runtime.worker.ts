import { floorLayout, type FloorSpec, presetLayout } from './sim/floor.ts';
import { OrdersMovementYield } from './sim/orders-movement-yield.ts';
import { DEFAULT_INBOUND } from './sim/inbound.ts';
import { configureMovementGrid, WAREHOUSE_CORE_PATH, ManualDrive, syncFleet, type FleetCore } from './sim/wasm-grid.ts';
import type { StartupUpdate } from './warehouse-startup';
import { WAREHOUSE_TICK_RATE } from './sim/belt.ts';
import { browserRuntimeEnabled, isPolicyModel, legacyModelRuntime, prepareMlx, runMlx, type PolicyModel } from './local-mlx';
import { browserPolicySlots } from './browser-policy';
import { parseScenarioStarts, warehouseConfig, warehouseStarts, type SimSettings, type WarehouseLayout } from './sim/scenario.ts';
import { SIM_PROTOCOL, STAGE_INDEX, Simulator, type SimDelta, type SimSnapshot } from './sim/world.ts';
import type { Pallet, SimCommand } from './sim/types.ts';
import { parseOrderLines } from './sim/arrivals.ts';
import { decodePreset, presetSettings, type InitialStock } from './sim/presets.ts';
import { decodeDispatchDemo, type DispatchExample } from './sim/dispatch-demo.ts';
import { TickTimings, type DashboardTelemetry } from './sim/statistics.ts';
import { TrialMeter } from './sim/trial.ts';
import { validateStaffing } from './sim/operations.ts';
import type { LiveCheck, Verification } from './sim/capacity.ts';
import scenarioText from '../runtime/scenarios/warehouse-lifelong-44x33.scen?raw';
import initialLayout from '../runtime/scenarios/warehouse-lifelong-44x33.layout.json';

/**
 * Worker host for the "Orders" warehouse mode. The simulator (src/sim) owns
 * all state; this file only boots WASM/MLX, runs the fixed tick, and publishes
 * compact robot frames (protocol 6) plus simulator snapshots and deltas (01.6).
 */

const MAX_AGENTS = 1000;
const SMALL_POLICY_SLOTS = 100;
const POLICY_BATCH_SIZES = [SMALL_POLICY_SLOTS, 150, 200, 300, MAX_AGENTS];
const OBS_TOKENS = 256;
const CHAT_SLOTS = 13;
const ACTIONS = 5;
const PALLET_CAPACITY = 12;
const TICK_RATE = WAREHOUSE_TICK_RATE;
const FRAME_MAGIC = 0x4d415046;

type WasmCore = FleetCore & {
  memory: WebAssembly.Memory;
  buildInputs: () => void;
  plan: () => void;
  observationsPointer: () => number;
  chatPointer: () => number;
  probabilitiesPointer: () => number;
  nextPositionsPointer: () => number;
};

type ControlMessage = {
  type: 'control';
  action: string;
  active?: boolean;
  agent?: number;
  agents?: number;
  value?: number;
  model?: PolicyModel;
  storageLocations?: Array<{ x: number; y: number }>;
  pallets?: Array<{ x: number; y: number }>; // Legacy layout controls.
  initialStock?: InitialStock | null;
  denseStorage?: boolean;
  preset?: unknown;
  floorSpec?: FloorSpec;
  dispatchDemo?: unknown;
  keepReplay?: boolean;
  choice?: Verification;
  transitionTicks?: number;
  lines?: Array<{ code: string; quantity: number }>;
  settings?: Partial<SimSettings> & { debug?: boolean };
};

const workerScope = self as unknown as {
  postMessage: (message: unknown, transfer?: Transferable[]) => void;
  onmessage: ((event: MessageEvent<ControlMessage>) => void) | null;
  setTimeout: (handler: () => void, timeout?: number) => number;
  clearTimeout: (id: number) => void;
};

let layout = structuredClone(initialLayout) as WarehouseLayout;
const scenarioStarts = parseScenarioStarts(scenarioText, layout.width);
// The interactive run starts below the measured 32-SKU saturation region.
let settings: SimSettings = { seed: 7, productCount: 32, orderStrategy: 'flow', storagePolicy: 'nearest', tripPolicy: 'adaptive', stageNextPallet: true,
  orderRate: 200, demandPreset: 'overlap-high', inbound: DEFAULT_INBOUND };
let debug = false;
let sim: Simulator;
const drive = new ManualDrive();
const movementYield = new OrdersMovementYield();
let core: WasmCore;
let booted = false;
let bootStarted = false;
let requestedAgentCount = SMALL_POLICY_SLOTS;
let model: PolicyModel = 'dmm';
let requestedModel: PolicyModel = 'dmm';
let switchingModel = false;
let modelRuntime = legacyModelRuntime(model);
let agentCount = SMALL_POLICY_SLOTS;
let speed = 1;
let paused = false;
let active = false;
let timer: number | null = null;
let stepping = false;
let pendingSteps = 0;
let snapshotRequested = false;
let reconfiguring = false;
let modelSlots = SMALL_POLICY_SLOTS;
let lastInferenceMs = 0;
const INFERENCE_WINDOW_SIZE = 32;
const inferenceWindow = new Float64Array(INFERENCE_WINDOW_SIZE);
const timings = new TickTimings();
let inferenceWindowIndex = 0;
let inferenceWindowCount = 0;
let inferenceWindowTotal = 0;
let coreConfigured = false;
const pendingCommands: SimCommand[] = [];
let previousFrame: { tick: number; positions: Int32Array; stages: Uint8Array; trips: Int32Array; statuses: Uint8Array } | null = null;
let journalCursor = 0;
let traceRequested = false;
let demandRequested = false;
let pendingStaffing: SimSettings['staffing'];
let pendingCheck: Verification | undefined;
let meter: TrialMeter | undefined;
let liveCheck: LiveCheck | undefined;

function post(message: object, transfer?: Transferable[]): void {
  // Stamp control replies, too, without copying already-stamped snapshots or frames.
  const reply = sim && !('generation' in message) ? { ...message, generation: sim.generation, tick: sim.tick } : message;
  workerScope.postMessage(reply, transfer);
}

function reportInitialization(task: StartupUpdate['task'], detail: string, done = false, values?: StartupUpdate['values']): void {
  post({ type: 'initialization', task, detail, done, values } satisfies StartupUpdate);
}

function warehousePolicySlots(count: number): number {
  if (browserRuntimeEnabled()) return browserPolicySlots(count);
  return POLICY_BATCH_SIZES.find((slots) => count <= slots) ?? MAX_AGENTS;
}

async function loadWasm(): Promise<WasmCore> {
  reportInitialization('core', 'Downloading the WebAssembly core…');
  const response = await fetch(new URL(import.meta.env.BASE_URL + WAREHOUSE_CORE_PATH, self.location.origin));
  if (!response.ok) throw new Error(`WASM core download failed: ${response.status}`);
  const bytes = await response.arrayBuffer();
  reportInitialization('core', 'Compiling the WebAssembly core…');
  const result = await WebAssembly.instantiate(bytes, { env: { abort: (): never => { throw new Error('MAPF WASM core aborted'); } } });
  reportInitialization('core', 'Ready', true);
  return result.instance.exports as unknown as WasmCore;
}

function resetInferenceTiming(): void {
  lastInferenceMs = 0;
  inferenceWindowIndex = 0;
  inferenceWindowCount = 0;
  inferenceWindowTotal = 0;
}

function createSimulator(count: number, map = layout, options = settings, trace = debug): Simulator {
  return new Simulator(warehouseConfig(map, warehouseStarts(map, scenarioStarts, count), options), {
    debug: trace,
    generation: (sim?.generation ?? 0) + 1,
  });
}

/** Swap whole worlds only after validation. Previously awaited calls own the old world. */
function resetSimulation(next: Simulator): void {
  sim = next;
  drive.select(-1);
  agentCount = sim.robots.length;
  pendingCommands.length = 0;
  previousFrame = null;
  journalCursor = 0;
  traceRequested = demandRequested = false;
  pendingStaffing = undefined;
  pendingCheck = meter = liveCheck = undefined;
  snapshotRequested = false;
  stepping = switchingModel = reconfiguring = false;
  pendingSteps = 0;
  coreConfigured = false; // configure resets WASM history, reservations and priorities even at the same size
  resetInferenceTiming();
  timings.clear();
}

/** Publish pallet obstacles, robot states and goals to the PIBT core exactly as the simulator sees them. */
function syncCore(request: ReturnType<Simulator['movementRequest']>): void {
  const map = sim!.map;
  if (!coreConfigured) {
    configureMovementGrid(core, map, agentCount);
    coreConfigured = true;
  }
  syncFleet(core, sim, request);
}

function hello(): void {
  post({
    type: 'hello', protocol: SIM_PROTOCOL, mode: 'orders', generation: sim.generation, tick: sim.tick, paused,
    map: { width: sim.map.width, height: sim.map.height, cellSize: 1 },
    layout: {
      ...layout,
      storageLocations: sim.locations.map(({ cell }) => ({ x: cell % layout.width, y: Math.floor(cell / layout.width) })),
      pallets: sim.pallets.map((pallet: Pallet) => ({
        id: pallet.id, x: pallet.cell % layout.width, y: Math.floor(pallet.cell / layout.width),
        cargoType: pallet.product, product: pallet.product,
      })),
    },
    lifelong: true, simulator: true, streaming: true, browserRuntime: true,
    model, backend: modelRuntime.backend, backendAdapter: modelRuntime.device, agents: agentCount, tickRate: TICK_RATE, inferenceMs: lastInferenceMs,
    summary: { status: 'running' },
  });
}

/** Compact robot frame, same layout as classic protocol 5 (36-byte records) so the renderer keeps working. */
function encodeFrame(): ArrayBuffer {
  const recordSize = 36;
  const robots = sim.robots;
  const buffer = new ArrayBuffer(16 + recordSize * robots.length + 16);
  const view = new DataView(buffer);
  view.setUint32(0, FRAME_MAGIC, true);
  view.setUint16(4, SIM_PROTOCOL, true);
  view.setUint16(6, Math.min(65535, sim.stats.ordersShipped), true);
  view.setUint32(8, sim.tick, true);
  view.setUint32(12, robots.length, true);
  const positions = new Int32Array(robots.length);
  const stages = new Uint8Array(robots.length);
  const trips = new Int32Array(robots.length);
  const statuses = new Uint8Array(robots.length);
  for (const robot of robots) {
    const trip = sim.trips.get(robot.tripId);
    const relocation = robot.relocationId === undefined ? undefined : sim.relocations.get(robot.relocationId);
    const pallet = trip ? sim.pallets[trip.palletId] : relocation ? sim.pallets[relocation.palletId] : undefined;
    const station = trip ? sim.stations[trip.stationId] : undefined;
    const waiting = previousFrame !== null && previousFrame.positions[robot.id] === robot.cell;
    const stageCode = trip ? STAGE_INDEX[trip.stage] : relocation ? STAGE_INDEX[relocation.stage] : 255;
    const transitioned = previousFrame !== null && (previousFrame.stages[robot.id] !== stageCode || previousFrame.trips[robot.id] !== robot.tripId);
    // A snapshot can republish a completed tick; never synthesize waits or erase transitions.
    const status = previousFrame?.tick === sim.tick ? previousFrame.statuses[robot.id]
      : (waiting ? 1 : 0) | (robot.palletId >= 0 ? 2 : 0) | (transitioned ? 4 : 0) | (robot.recovery ? 16 : 0)
        | (trip && (trip.stage === 'waitingReload' || trip.stage === 'toReload' || trip.stage === 'reload') ? 8 : 0);
    statuses[robot.id] = status;
    const offset = 16 + robot.id * recordSize;
    view.setUint32(offset, robot.id, true);
    view.setFloat32(offset + 4, robot.cell % layout.width, true);
    view.setFloat32(offset + 8, Math.floor(robot.cell / layout.width), true);
    view.setUint8(offset + 12, status);
    view.setUint8(offset + 13, stageCode === 255 ? 0 : stageCode);
    view.setUint16(offset + 14, pallet?.id ?? 0xffff, true);
    view.setUint32(offset + 16, robot.tripId < 0 ? 0xffffffff : robot.tripId, true);
    view.setInt16(offset + 20, station ? station.cell % layout.width : -1, true);
    view.setInt16(offset + 22, station ? Math.floor(station.cell / layout.width) : -1, true);
    view.setInt16(offset + 24, trip && trip.reloadCell >= 0 ? trip.reloadCell % layout.width : -1, true);
    view.setInt16(offset + 26, trip && trip.reloadCell >= 0 ? Math.floor(trip.reloadCell / layout.width) : -1, true);
    view.setUint8(offset + 28, pallet ? pallet.remaining : 0);
    view.setUint8(offset + 29, PALLET_CAPACITY);
    view.setUint8(offset + 30, robot.recovery === 'waiting' ? 1 : robot.recovery === 'towed' ? 2
      : robot.recovery === 'repair' ? 3 : pallet?.state === 'stranded' ? 4 : 0);
    view.setUint8(offset + 31, 0);
    const parkedCell = pallet && pallet.state !== 'carried' ? pallet.cell : -1;
    view.setInt16(offset + 32, parkedCell >= 0 ? parkedCell % layout.width : -1, true);
    view.setInt16(offset + 34, parkedCell >= 0 ? Math.floor(parkedCell / layout.width) : -1, true);
    positions[robot.id] = robot.cell;
    stages[robot.id] = stageCode;
    trips[robot.id] = robot.tripId;
  }
  const towOffset = 16 + recordSize * robots.length;
  const tow = sim.recovery;
  view.setFloat32(towOffset, tow.cell % layout.width, true);
  view.setFloat32(towOffset + 4, Math.floor(tow.cell / layout.width), true);
  view.setUint8(towOffset + 8, tow.state);
  view.setUint16(towOffset + 10, tow.target < 0 ? 0xffff : tow.target, true);
  view.setUint16(towOffset + 12, tow.queue.length, true);
  previousFrame = { tick: sim.tick, positions, stages, trips, statuses };
  return buffer;
}

function emitFrame(): void {
  const buffer = encodeFrame();
  post({ type: 'orders-frame', generation: sim.generation, tick: sim.tick, frame: buffer }, [buffer]);
}

/** Journal events since the last frame, bounded per tick (01.7). */
function emitJournal(): void {
  if (!debug) return;
  const events = sim.journal.since(journalCursor);
  if (!events.length) return;
  journalCursor = events[events.length - 1].seq + 1;
  post({ type: 'sim-journal', generation: sim.generation, tick: sim.tick, events: events.slice(-400) });
}

function emitBoxVisuals(): void {
  const boxes = [...sim.boxes.values()]
    .filter((box) => box.state !== 'shipped')
    .map((box) => ({ id: box.id, stationId: box.stationId, state: box.state, items: box.items.slice(), beltSlot: box.beltSlot, beltZ: box.beltZ }));
  post({ type: 'boxes', generation: sim.generation, tick: sim.tick, beltTick: sim.belt.beltTick, boxes });
}

async function tick(single = false): Promise<void> {
  if (stepping || switchingModel || reconfiguring || (paused && !single) || !active || !sim) return;
  stepping = true;
  const generation = sim.generation;
  try {
    const tickStarted = globalThis.performance?.now() ?? 0;
    const results = sim.beforeMovement(pendingCommands.splice(0));
    const request = sim.movementRequest();
    syncCore(request);
    core.buildInputs();
    const memory = core.memory.buffer;
    const obs32 = new Int32Array(memory, core.observationsPointer(), modelSlots * OBS_TOKENS);
    const chat32 = new Int32Array(memory, core.chatPointer(), modelSlots * CHAT_SLOTS);
    const result = await runMlx('warehouse', modelSlots, model, obs32, chat32);
    const { values, nativeMs: elapsed } = result;
    // Browser inference may downgrade a model from WebGPU to WASM after the
    // first run if the graph contains an operator unsupported by WebGPU.
    // Publish the effective provider so the UI does not claim the wrong device.
    if (browserRuntimeEnabled() && 'provider' in result && result.provider) {
      const device = result.provider === 'webgpu' ? 'WebGPU' : 'WebAssembly';
      if (modelRuntime.device !== device) {
        modelRuntime = { backend: 'ONNX Runtime Web', device };
        post({ type: 'model', model, backend: modelRuntime.backend, backendAdapter: modelRuntime.device });
      }
    }
    // A late answer from a previous generation must not touch the new warehouse (01.5).
    if (generation !== sim.generation) return;
    if (sim.tick >= 5) {
      if (inferenceWindowCount === INFERENCE_WINDOW_SIZE) inferenceWindowTotal -= inferenceWindow[inferenceWindowIndex];
      else inferenceWindowCount++;
      inferenceWindow[inferenceWindowIndex] = elapsed;
      inferenceWindowTotal += elapsed;
      inferenceWindowIndex = (inferenceWindowIndex + 1) % INFERENCE_WINDOW_SIZE;
      lastInferenceMs = inferenceWindowTotal / inferenceWindowCount;
    } else {
      lastInferenceMs = elapsed;
    }
    const scores = new Float32Array(core.memory.buffer, core.probabilitiesPointer(), modelSlots * ACTIONS);
    scores.set(values);
    const guidance = movementYield.adjust(sim, request, scores);
    drive.apply(core, sim);
    core.plan();
    sim.recovery.acceptPlan(core.getTowNext());
    const next = new Int32Array(core.memory.buffer, core.nextPositionsPointer(), agentCount).slice();
    movementYield.observe(sim, request, next, guidance);
    sim.afterMovement(next);
    const finishing = meter?.until === sim.tick;
    if (meter && liveCheck) {
      meter.observe(sim);
      if (finishing) {
        liveCheck.result = meter.finish(sim);
        meter = undefined;
      }
    }
    const staffingChanged = !!pendingStaffing || !!pendingCheck || finishing;
    if (pendingCheck) beginVerification(pendingCheck);
    if (pendingStaffing) applyStaffing(pendingStaffing);
    timings.add(sim.lastDispatchMs, elapsed, (globalThis.performance?.now() ?? 0) - tickStarted);
    const delta: SimDelta = sim.collectDelta();
    post(delta); // The UI accepts visuals only for a complete state at the same tick.
    if (snapshotRequested) publishSnapshot();
    else {
      emitFrame();
      emitBoxVisuals();
      if (single || paused || staffingChanged || sim.tick === 1 || sim.tick % 10 === 0 || sim.stats.ordersAssembled !== lastAssembled
        || sim.stats.ordersShipped !== lastShipped || Array.from(sim.parkingChoices.values()).some(decision => decision.tick === sim.tick - 1)) emitMetrics();
    }
    if (results.some((result) => !result.ok)) {
      post({ type: 'command-results', generation, tick: sim.tick, results });
    }
    emitJournal();
    if (traceRequested) emitInputTrace();
    if (demandRequested) emitDemand();
  } catch (error) {
    if (generation !== sim.generation) return;
    paused = true;
    pendingSteps = 0;
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (generation === sim.generation) {
      stepping = false;
      schedule();
    }
  }
}

function schedule(): void {
  if (timer !== null) workerScope.clearTimeout(timer);
  timer = null;
  if (!booted || stepping || switchingModel || reconfiguring) return;
  if (model !== requestedModel) void switchPolicy();
  else if (active && paused && pendingSteps > 0) {
    // A click can arrive while the previous inference is still running.
    pendingSteps--;
    void tick(true);
  } else if (active && !paused) timer = workerScope.setTimeout(() => void tick(), 1000 / (TICK_RATE * speed));
}

async function switchPolicy(): Promise<void> {
  switchingModel = true;
  const generation = sim.generation;
  const next = requestedModel;
  try {
    const ready = await prepareMlx('warehouse', modelSlots, next, true);
    if (generation !== sim.generation || reconfiguring || next !== requestedModel) return;
    model = next;
    interruptVerification('Movement model changed');
    modelRuntime = ready;
    resetInferenceTiming();
    post({ type: 'model', model, backend: modelRuntime.backend, backendAdapter: modelRuntime.device });
  } catch (error) {
    if (generation !== sim.generation || reconfiguring || next !== requestedModel) return;
    requestedModel = model;
    post({ type: 'model-error', model: next, message: error instanceof Error ? error.message : String(error) });
  } finally {
    if (generation === sim.generation) {
      switchingModel = false;
      schedule();
    }
  }
}

function emitInputTrace(): void {
  traceRequested = false;
  post({ type: 'input-trace', trace: sim.exportInputTrace() });
}

function emitDemand(): void {
  demandRequested = false;
  post({ type: 'demand-applied', demand: sim.demandState() });
}

/** Change only future arrivals. Never use a full simulator reset for a rate/preset edit. */
function updateDemand(changes: SimSettings, transitionTicks?: number): void {
  const {
    orderRate = sim.config.orderRate, demandPreset = sim.config.demandPreset,
    demandWeights = sim.config.demandWeights, demandSwitchTick = sim.config.demandSwitchTick,
  } = { ...settings, ...changes };
  const demand = { orderRate, demandPreset, demandWeights, demandSwitchTick, flow: { ...settings, ...changes }.flow };
  try {
    sim.setDemand(demand, transitionTicks, sim.tick + Number(stepping));
    interruptVerification('Incoming demand changed');
    settings = { ...settings, ...demand };
    if (stepping) demandRequested = true;
    else emitDemand();
  } catch (error) {
    post({ type: 'demand-error', message: error instanceof Error ? error.message : String(error) });
  }
}

function interruptVerification(reason: string): void {
  pendingCheck = undefined;
  if (meter && liveCheck) liveCheck.interrupted = reason;
  meter = undefined;
}

function beginVerification(choice: Verification): void {
  pendingCheck = undefined;
  try {
    if (sim.recovery.active || drive.agent >= 0) throw new Error('Release manual control and finish recovery before verifying.');
    if (sim.demandState().replay || pendingCommands.length) throw new Error('Use a live stream with no pending manual orders.');
    const staffing = validateStaffing({ robots: choice.robots, arms: choice.arms, automatic: false,
      deadline: choice.window.deadline }, sim.robots.length, sim.stations.length);
    const next = new TrialMeter(sim, choice.window);
    sim.setDemand({ ...sim.generator.settings(sim.tick), orderRate: choice.rate }, 0);
    sim.operations.configure(staffing, sim.tick);
    settings = { ...settings, staffing, orderRate: choice.rate };
    liveCheck = { start: sim.tick, until: next.until, model, choice };
    meter = next;
    emitDemand();
    if (paused) {
      paused = false;
      pendingSteps = 0;
      post({ type: 'status', state: 'running' });
      schedule();
    }
  } catch (error) {
    post({ type: 'verify-error', message: error instanceof Error ? error.message : String(error) });
  }
}

function applyStaffing(staffing: NonNullable<SimSettings['staffing']>): void {
  pendingStaffing = undefined;
  try {
    sim.operations.configure(staffing, sim.tick);
    interruptVerification('Resource limits changed');
    settings = { ...settings, staffing };
  } catch (error) {
    post({ type: 'staffing-error', message: error instanceof Error ? error.message : String(error) });
  }
}

let lastAssembled = -1;
let lastShipped = -1;
function emitMetrics(): void {
  lastAssembled = sim.stats.ordersAssembled;
  lastShipped = sim.stats.ordersShipped;
  const telemetry: DashboardTelemetry = {
    operations: sim.operations.report(sim),
    liveCheck,
    report: sim.measurements.report(), timings: timings.report(), journal: sim.journal.summary(),
    parkingChoices: [...sim.parkingChoices.values()], popularity: sim.parkingPopularity(),
  };
  post({ type: 'metrics', generation: sim.generation, tick: sim.tick, inferenceMs: lastInferenceMs, stats: { ...sim.stats }, telemetry });
}

function publishSnapshot(): void {
  snapshotRequested = false;
  const snapshot: SimSnapshot = sim.snapshot();
  post(snapshot);
  emitBoxVisuals();
  emitFrame();
  emitMetrics();
}

async function reconfigure(count: number | null, pallets: ControlMessage['pallets'] | null,
  changes?: ControlMessage['settings'], preset = false, dispatchExample?: DispatchExample, replacement?: WarehouseLayout): Promise<void> {
  const generation = sim.generation;
  reconfiguring = true;
  schedule();
  const target = count !== null && Number.isFinite(count) ? Math.max(1, Math.min(MAX_AGENTS, Math.floor(count))) : agentCount;
  const slots = warehousePolicySlots(target);
  try {
    // No deduplication: malformed imports must fail, not silently lose slots.
    const base = replacement ?? layout;
    const nextLayout = pallets ? { ...base, storageLocations: pallets } : base;
    const { debug: trace = debug, ...options } = changes ?? {};
    const nextSettings = { ...settings, ...options };
    if (preset) nextSettings.flow = options.flow;
    if (preset || target !== agentCount || pallets) nextSettings.staffing = options.staffing;
    const next = createSimulator(target, nextLayout, nextSettings, trace);
    if (slots !== modelSlots) {
      const ready = await prepareMlx('warehouse', slots, model, true);
      if (generation !== sim.generation) return; // stopped while preparing another batch
      modelRuntime = ready;
    }
    settings = nextSettings;
    debug = trace;
    layout = nextLayout;
    modelSlots = slots;
    resetSimulation(next);
    post({ type: 'status', state: 'planning', agents: target, loadingModel: false });
    if (preset) post({ type: 'preset-applied', dispatchExample });
    else if (pallets) post({ type: 'layout-applied', locations: sim.locations.length, pallets: sim.pallets.length });
    hello();
    publishSnapshot();
    schedule();
  } catch (error) {
    if (generation !== sim.generation) return;
    reconfiguring = false;
    post({ type: preset ? 'preset-error' : pallets ? 'layout-error' : changes?.inputTrace !== undefined ? 'demand-error' : 'error', dispatchExample, message: error instanceof Error ? error.message : String(error) });
    schedule();
  }
}

workerScope.onmessage = (event): void => {
  const message = event.data;
  if (message.type !== 'control') return;
  if (message.action === 'activity') {
    active = message.active === true;
    schedule();
    return;
  }
  if (message.action === 'model' && isPolicyModel(message.model)) {
    requestedModel = message.model;
    schedule();
    return;
  }
  if (message.action === 'start' && !bootStarted && isPolicyModel(message.model)) {
    bootStarted = true;
    model = requestedModel = message.model;
    void boot();
    return;
  }
  if (!booted) {
    if (message.action === 'load') requestedAgentCount = Math.max(1, Math.min(MAX_AGENTS, Math.floor(Number(message.agents)) || MAX_AGENTS));
    else if (message.action === 'speed') speed = Math.max(0.25, Math.min(5, Number(message.value) || 1));
    else if (message.action === 'pause' || message.action === 'stop') paused = true;
    else if (message.action === 'run') paused = false;
    return;
  }
  if (reconfiguring && !['stop', 'pause', 'run', 'speed', 'snapshot'].includes(message.action)) return;
  switch (message.action) {
    case 'pause': paused = true; schedule(); break;
    case 'run': paused = false; pendingSteps = 0; schedule(); break;
    case 'speed': speed = Math.max(0.25, Math.min(5, Number(message.value) || 1)); schedule(); break;
    case 'step':
      if (active && paused) { pendingSteps++; schedule(); }
      break;
    case 'stop':
      paused = true;
      resetSimulation(createSimulator(agentCount));
      publishSnapshot();
      post({ type: 'status', state: 'stopped' });
      schedule();
      break;
    case 'control-agent': {
      const id = message.agent;
      if (id === -1) drive.select(-1);
      else if (id !== undefined && Number.isInteger(id) && sim.robots[id] && !sim.robots[id].recovery) {
        interruptVerification('Manual robot control');
        drive.select(id);
      }
      break;
    }
    case 'drive-agent': drive.steer(message.agent ?? -1, message.value ?? 0); break;
    case 'fail':
      if (sim.recovery.request(sim, message.agent ?? -1)) {
        interruptVerification('Robot failure');
        if (drive.agent === message.agent) drive.select(-1);
      }
      break;
    case 'order': {
      const parsed = parseOrderLines(message.lines, sim.config);
      if (!parsed.ok || sim.config.inputTrace !== undefined) {
        post({ type: 'demand-error', message: !parsed.ok ? parsed.reason : 'Replay does not accept additional orders' });
      } else {
        interruptVerification('Manual order added');
        pendingCommands.push({ type: 'order', lines: parsed.lines });
        post({ type: 'order-queued', arrivalTick: sim.tick + Number(stepping) });
      }
      break;
    }
    case 'verify':
      if (message.choice) {
        if (stepping) { pendingStaffing = undefined; pendingCheck = message.choice; }
        else { beginVerification(message.choice); emitMetrics(); }
      }
      break;
    case 'staffing':
      if (message.settings?.staffing) {
        if (stepping) { pendingCheck = undefined; pendingStaffing = message.settings.staffing; }
        else { applyStaffing(message.settings.staffing); emitMetrics(); }
      }
      break;
    case 'demand':
      if (message.settings) updateDemand(message.settings, message.transitionTicks);
      break;
    case 'trace-export':
      if (stepping) traceRequested = true;
      else emitInputTrace();
      break;
    case 'trace-replay':
      if (Array.isArray(message.settings?.inputTrace)) void reconfigure(null, null, { inputTrace: message.settings.inputTrace });
      else post({ type: 'demand-error', message: 'Expected an array of timed orders' });
      break;
    case 'trace-live': void reconfigure(null, null, { inputTrace: undefined }); break;
    case 'settings':
      if (message.settings) {
        const keys = Object.keys(message.settings);
        if (keys.length && keys.every((key) => ['orderRate', 'demandWeights', 'demandPreset', 'demandSwitchTick', 'flow'].includes(key))) {
          updateDemand(message.settings);
        } else void reconfigure(null, null, message.settings);
      }
      break;
    case 'snapshot':
      // snapshot() clears dirty sets; never call it between before/afterMovement.
      if (stepping) snapshotRequested = true;
      else publishSnapshot();
      break;
    case 'load': void reconfigure(Number(message.agents), null); break;
    case 'preset': {
      try {
        const demo = message.dispatchDemo === undefined ? undefined : decodeDispatchDemo(message.dispatchDemo);
        const preset = demo?.preset ?? decodePreset(message.preset);
        const replacement = presetLayout(preset, initialLayout);
        // Examples install the initial preset and immutable input atomically. Ingest still advances by tick.
        // Ordinary strategy-only restarts can keep a previously loaded trace.
        const inputTrace = demo?.inputTrace ?? (message.keepReplay === true ? sim.config.inputTrace : undefined);
        void reconfigure(preset.agents, null, { ...presetSettings(preset), inputTrace }, true, demo?.example, replacement);
      } catch (error) {
        post({ type: 'preset-error', dispatchExample: message.dispatchDemo === undefined ? undefined : null,
          message: error instanceof Error ? error.message : String(error) });
      }
      break;
    }
    case 'layout': {
      const cells = message.storageLocations ?? message.pallets;
      const count = message.agents ?? agentCount;
      if (!Array.isArray(cells)) post({ type: 'layout-error', message: 'Expected a list of storage cells.' });
      else if (!Number.isInteger(count) || count < 1 || count > MAX_AGENTS) {
        post({ type: 'layout-error', message: 'Choose 1–1000 agents.' });
      } else if (message.initialStock != null && !Array.isArray(message.initialStock)) {
        post({ type: 'layout-error', message: 'Expected a list of initial pallets.' });
      } else if (message.denseStorage !== undefined && typeof message.denseStorage !== 'boolean') {
        post({ type: 'layout-error', message: 'Dense storage must be on or off.' });
      } else try {
        const replacement = message.floorSpec ? floorLayout(message.floorSpec) : undefined;
        void reconfigure(count, cells, {
          ...('initialStock' in message ? { initialPallets: message.initialStock ?? undefined } : {}),
          ...(message.denseStorage === undefined ? {} : { denseStorage: message.denseStorage }),
        }, false, undefined, replacement);
      } catch (error) {
        post({ type: 'layout-error', message: error instanceof Error ? error.message : String(error) });
      }
      break;
    }
    default: break;
  }
};

async function boot(): Promise<void> {
  try {
    post({ type: 'status', state: 'planning', agents: requestedAgentCount });
    let slots = warehousePolicySlots(requestedAgentCount);
    [core, modelRuntime] = await Promise.all([loadWasm(), prepareMlx('warehouse', slots, model, true)]);
    // The count selector is live during initialization, before the first world exists.
    while (slots !== warehousePolicySlots(requestedAgentCount)) {
      slots = warehousePolicySlots(requestedAgentCount);
      modelRuntime = await prepareMlx('warehouse', slots, model, true);
    }
    modelSlots = slots;
    reportInitialization('model', 'Ready', true);
    reportInitialization('warehouse', 'Preparing the map, agents, and orders…');
    resetSimulation(createSimulator(requestedAgentCount));
    booted = true;
    hello();
    publishSnapshot();
    schedule();
  } catch (error) {
    post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

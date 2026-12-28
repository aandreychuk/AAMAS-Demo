import { createFloorEditor } from './orders-floor-editor';
import type { WarehouseLayout } from './sim/scenario.ts';
import { beltGraph } from './sim/routed-belt.ts';
import { beltColumn, beltStart, floorLayout, MAX_HEIGHT, MAX_WIDTH, storageAllowed, type FloorSpec, type FloorDraft, presetLayout } from './sim/floor.ts';
import '@babylonjs/core/Engines/Extensions/engine.query';
import '@babylonjs/core/Meshes/thinInstanceMesh';
import '@babylonjs/core/Culling/ray';
import { ArcRotateCamera } from '@babylonjs/core/Cameras/arcRotateCamera';
import { Engine } from '@babylonjs/core/Engines/engine';
import { PointerEventTypes } from '@babylonjs/core/Events/pointerEvents';
import { GlowLayer } from '@babylonjs/core/Layers/glowLayer';
import { DirectionalLight } from '@babylonjs/core/Lights/directionalLight';
import { HemisphericLight } from '@babylonjs/core/Lights/hemisphericLight';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3, Color4 } from '@babylonjs/core/Maths/math.color';
import { Matrix, Quaternion, Vector3 } from '@babylonjs/core/Maths/math.vector';
import { Mesh } from '@babylonjs/core/Meshes/mesh';
import { VertexData } from '@babylonjs/core/Meshes/mesh.vertexData';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import { Scene } from '@babylonjs/core/scene';
import { TransformNode } from '@babylonjs/core/Meshes/transformNode';
import BrowserRuntimeWorker from './browser-runtime.worker?worker';
import OrdersRuntimeWorker from './orders-runtime.worker?worker';
import { SimStore } from './sim/store';
import type { SimDelta, SimSnapshot } from './sim/world';
import {
  armPose as orderArmPose, attachItem, cargoCenter, cartonPose, clamp01, OrdersSceneHistory, packedItemSlot,
  palletItemOffset, PALLET_LIFT_Y, PACKING_BOX_HEIGHT, stationSignal, type ScenePoint, type SceneSample,
} from './orders-visuals';
import { cloneSkuMesh } from './orders-item-geometry';
import './orders-visuals.css';

/** The public entry uses Orders; the opt-in legacy server transport still serves Classic. */
const ORDERS_MODE = import.meta.env.VITE_MAPF_RUNTIME !== 'server';
import { cameraStick, GamepadButton, gamepadMoveKey, gamepadSpeedModifier, getActiveGamepad, pressedGamepadButtons, type MoveKey } from './gamepad';
import { createGamepadDiagram } from './gamepad-diagram';
import { countLabel, fmt, formatFixed, formatNumber, tr, translateMessage, type CountLabel } from './i18n';
import { warehouseStartup, type StartupUpdate } from './warehouse-startup';
import { onViewActivityChange } from './demo-view';
import { chooseModel, selectedModel } from './demo-model';
import { isPolicyModel, setControllerLight, type PolicyModel } from './local-mlx';
import defaultLayout from '../runtime/scenarios/warehouse-lifelong-44x33.layout.json';
import scenarioText from '../runtime/scenarios/warehouse-lifelong-44x33.scen?raw';
import { PRODUCTS } from './sim/catalog';
import { DEFAULT_BELT_SPEED, ORDER_BOX_DEPTH, ORDER_CELL_SIZE, warehouseBeltEnd } from './sim/belt';
import { cellSummary, createWarehouseMap, LayoutError } from './sim/layout';
import type { RestartSettings, ScenarioPreset } from './sim/presets';
import type { DashboardTelemetry } from './sim/statistics';
import { createOrdersWorkspace } from './orders-dashboard';
import { createOrdersInspector } from './orders-inspector';
import { createInventoryEditor, type SavedStock } from './orders-editor';
import { DEFAULT_SIM_SETTINGS, parseScenarioStarts, warehouseConfig, warehouseStarts } from './sim/scenario';

let MAP_WIDTH = 44, MAP_DEPTH = 33;
const CELL_SIZE = ORDER_CELL_SIZE;
const PALLET_FOOTPRINT = 0.792;
const MAX_AGENTS = 1000;
let currentLayout: WarehouseLayout = defaultLayout;
let currentFloor: FloorSpec | undefined;
const UNLOAD_X = MAP_WIDTH - 3; // Classic mode only.
function stationFixtures(layout: WarehouseLayout) {
  return layout.stations.map(({ x: dock, y: z, accessSide }) => {
    const dz = accessSide === 'north' ? 1 : accessSide === 'south' ? -1 : 0;
    const dir = dz ? 0 : accessSide === 'east' ? -1 : 1;
    return { dock, z, dir, dz, angle: -Math.atan2(dz, dir), arm: dock + dir, armZ: z + dz,
      box: dock + 2 * dir, boxZ: z + 2 * dz };
  });
}
let fixtures = stationFixtures(currentLayout);
const UNLOAD_MIN_Z = 1;
let UNLOAD_MAX_Z = MAP_DEPTH - 2;
let UNLOAD_STATION_COUNT = currentLayout.stations.length;
let RELOAD_X = 2;
const RELOAD_MIN_Z = 0;
let RELOAD_MAX_Z = MAP_DEPTH - 3;
let RELOAD_STATION_COUNT = currentLayout.reloadStations.length;
let REPAIR_X = RELOAD_X, REPAIR_Z = MAP_DEPTH - 1;
let TOW_DEPOT_X = RELOAD_X, TOW_DEPOT_Z = MAP_DEPTH - 2;
let RECOVERY_APPROACH_X = REPAIR_X + 1;
const STORAGE_MIN_X = 4;
const STORAGE_MAX_X = MAP_WIDTH - 5;
const STORAGE_MIN_Z = 0;
const STORAGE_MAX_Z = MAP_DEPTH - 1;
const STORAGE_CELL_COUNT = (STORAGE_MAX_X - STORAGE_MIN_X + 1)
  * (STORAGE_MAX_Z - STORAGE_MIN_Z + 1);
const PALLET_CAPACITY = 12;
const PALLET_DWELL_TICKS = 2;
const TOW_LOADING_TICKS = 3;
const UNLOAD_DWELL_TICKS = 5;
const RELOAD_DWELL_TICKS = 5;
const GOODS_BASE_Y = 1.04;
const GOODS_SLOT_X = [-0.27, -0.09, 0.09, 0.27];
const GOODS_SLOT_Z = [-0.22, 0, 0.22];
let CONVEYOR_X = ORDERS_MODE ? MAP_WIDTH : MAP_WIDTH - 1;
const CONVEYOR_BOX_CAPACITY = 18;
const CONVEYOR_BOX_COUNT = 28;
let ORDERS_BELT_END_Z = warehouseBeltEnd(MAP_DEPTH, DEFAULT_BELT_SPEED);
const MAX_BOXES = ORDERS_MODE
  ? 2 * MAX_HEIGHT + Math.ceil(warehouseBeltEnd(MAX_HEIGHT, DEFAULT_BELT_SPEED) / (ORDER_BOX_DEPTH / CELL_SIZE)) + 1
  : CONVEYOR_BOX_COUNT;
const CONVEYOR_START_Z = 0.25;
const CONVEYOR_END_Z = MAP_DEPTH - 1.25;
const CONVEYOR_HORIZONTAL_TICKS = 305;
const CONVEYOR_DESCENT_TICKS = 10;
const CONVEYOR_CYCLE_TICKS = CONVEYOR_HORIZONTAL_TICKS + CONVEYOR_DESCENT_TICKS;
const CONVEYOR_BOX_BASE_Y = 0.18;
const MAX_RENDERED_GOODS = MAX_AGENTS * PALLET_CAPACITY
  + MAX_BOXES * CONVEYOR_BOX_CAPACITY
  + 4 * MAX_HEIGHT + 2 * MAX_WIDTH;
const FRAME_MAGIC = 0x4d415046;
const WS_URL = import.meta.env.VITE_MAPF_WS_URL ?? 'ws://127.0.0.1:18765';
const USE_SERVER_RUNTIME = !ORDERS_MODE;
const DEFAULT_CAMERA_ALPHA = -Math.PI / 2;
const DEFAULT_CAMERA_BETA = 0.34;
const DEFAULT_CAMERA_RADIUS = 46;
const AGENT_CYCLE_DELAY_MS = 320;
const AGENT_CYCLE_SLOW_MS = 180;
const AGENT_CYCLE_FAST_MS = 60;
const AGENT_CYCLE_ACCELERATION_MS = 1200;
const ARROW_REPEAT_DELAY_MS = 320;
const ARROW_REPEAT_INTERVAL_MS = 125;
const SPEED_ARROWS = GamepadButton.up | GamepadButton.down;
const EDITOR_COUNT_ARROWS = SPEED_ARROWS | GamepadButton.left | GamepadButton.right;

type ArrowRepeat = { nextAt: number | null };

type LiveFrame = {
  positions: Float32Array;
  statuses: Uint8Array;
  stages: Uint8Array;
  palletIds: Uint16Array;
  taskIds: Uint32Array;
  stationPositions: Int16Array;
  reloadPositions: Int16Array;
  palletItems: Uint8Array;
  recoveryStates: Uint8Array;
  palletPositions: Int16Array;
  tow: TowFrame;
  completedTasks: number;
  step: number;
  receivedAt: number;
};

type TowFrame = {
  x: number;
  z: number;
  state: number;
  targetAgent: number;
};

type PalletCell = { id: number; x: number; z: number; cargoType: number };
type GoodsTransfer = { cargoType: number } & ({ gridX: number; gridZ: number; worldY: number } | { world: ScenePoint });
type ConveyorPlacement = { boxId: number; generation: number; slot: number };
type ConveyorController = {
  reserve: (stationZ: number, cargoType: number, startedStep: number) => ConveyorPlacement;
  slotTarget: (placement: ConveyorPlacement, simulationStep: number) => Vector3;
  update: (simulationStep: number, sample?: SceneSample) => GoodsTransfer[];
  reset: () => void;
};
type PendingHandoff = {
  taskId: number;
  palletId: number;
  stationZ: number;
  itemsBefore: number;
};
type PendingReload = {
  taskId: number;
  stationZ: number;
};
type PalletMotion = {
  kind: 'pickup' | 'drop';
  taskId: number;
  palletId: number;
  startedStep: number;
};
type PendingPalletMotion = Omit<PalletMotion, 'startedStep'>;
type AgentStats = {
  distance: number;
  moveTicks: number;
  waitTicks: number;
  handoffs: number;
  completedTasks: number;
};

const canvas = document.querySelector<HTMLCanvasElement>('#scene')!;
const applePlatform = /Macintosh|Mac OS X/.test(navigator.userAgent);
const engine = new Engine(canvas, true, {
  preserveDrawingBuffer: false,
  stencil: false,
  // Retina rendering at the full 2x device ratio keeps the shared Apple GPU
  // busy even between policy runs. Cap it without changing the CSS viewport.
  limitDeviceRatio: applePlatform ? 1.5 : undefined,
}, true);
// The neural policy and Babylon share the same GPU. Rendering above the
// display-friendly 60 FPS only steals GPU time from WebGPU inference.
engine.maxFPS = applePlatform ? 30 : 60;
const scene = new Scene(engine);
scene.clearColor = new Color4(0.018, 0.035, 0.055, 1);
scene.ambientColor = new Color3(0.09, 0.15, 0.2);

const camera = new ArcRotateCamera(
  'camera', DEFAULT_CAMERA_ALPHA, DEFAULT_CAMERA_BETA,
  DEFAULT_CAMERA_RADIUS, new Vector3(0, 0, 0), scene,
);
camera.attachControl(canvas, true);
camera.lowerRadiusLimit = ORDERS_MODE ? 8 : 12;
camera.upperRadiusLimit = ORDERS_MODE ? 150 : 84;
camera.lowerBetaLimit = ORDERS_MODE ? 0.10 : 0.28;
camera.upperBetaLimit = ORDERS_MODE ? 1.54 : 1.38;
camera.wheelPrecision = 28;
camera.panningSensibility = 72;
camera.inertia = 0.82;
camera.fov = 0.68;

// Keep the warehouse readable under close camera angles without washing out
// the pallet rows. The former ambient/key balance pushed pale goods into
// clipped highlights in the center of the view.
new HemisphericLight('ambient', new Vector3(0, 1, 0), scene).intensity = 0.58;
const keyLight = new DirectionalLight('key', new Vector3(-0.45, -1, 0.32), scene);
keyLight.position = new Vector3(20, 38, -18);
keyLight.intensity = 1.18;
keyLight.specular = Color3.FromHexString('#6f8994');

const floor = MeshBuilder.CreateGround('operations-floor', {
  width: MAP_WIDTH * CELL_SIZE + (ORDERS_MODE ? 9 : 7),
  height: MAP_DEPTH * CELL_SIZE + 7,
}, scene);
const floorMaterial = new StandardMaterial('floor-material', scene);
floorMaterial.diffuseColor = Color3.FromHexString('#071521');
floorMaterial.specularColor = Color3.FromHexString('#1c4658');
floorMaterial.specularPower = 48;
floor.material = floorMaterial;
floor.position.y = -0.05;

const orderStore = new SimStore();
const ordersSceneHistory = new OrdersSceneHistory();

const stationCallout = ORDERS_MODE ? createStationCallout() : null;
const scenarioStarts = ORDERS_MODE ? parseScenarioStarts(scenarioText, MAP_WIDTH) : [];
const slotOverlay = ORDERS_MODE ? createStorageOverlay('storage', '#2d8098', 0.02) : null;
const clearingTargetOverlay = ORDERS_MODE ? createStorageOverlay('clearing-target', '#ffc268', 0.06, 0.8) : null;
const clearingBufferOverlay = ORDERS_MODE ? createStorageOverlay('clearing-buffer', '#5debb3', 0.065, 0.68) : null;
let clearingOverlayKey = '';
function renderClearingOverlay(): void {
  if (!ORDERS_MODE) return;
  const store = ordersBridge.store;
  const state = store.denseClearing;
  const show = !editorActive && store.config?.denseStorage && (state?.status === 'waiting' || state?.status === 'moving');
  const target = show && state?.request ? [state.request.from, state.request.to] : [];
  const buffers = show ? [...new Set(store.relocations.map(move => move.to))] : [];
  const key = target.join(',') + '|' + buffers.join(',');
  if (key === clearingOverlayKey) return;
  clearingOverlayKey = key;
  clearingTargetOverlay!(target);
  clearingBufferOverlay!(buffers);
}
const blockedOverlay = ORDERS_MODE ? createStorageOverlay('blocked', '#ff475c', 0.05) : null;
const stockOverlays = ORDERS_MODE ? PRODUCTS.map(({ code, color }) =>
  createStorageOverlay('stock-' + code, color, 0.034, 0.62)) : [];
const palletCells: PalletCell[] = ORDERS_MODE ? [] : defaultLayout.pallets.map(({ id, x, y, cargoType }) => ({ id, x, z: y, cargoType }));
let palletInventory = new Uint8Array(palletCells.length);
palletInventory.fill(PALLET_CAPACITY);
const palletScene = createWarehousePallets(palletCells);
const editorCursor = createEditorCursor();
const renderedCartons = new Map<number, { x: number; z: number; y: number }>();
function buildFacilities() {
  const meshStart = scene.meshes.length, materialStart = scene.materials.length;
  const multiStart = scene.multiMaterials.length;
  createGrid();
  const vacantBays = ORDERS_MODE ? createVacantBays() : null;
  const packingPlatforms = ORDERS_MODE ? createPackingPlatforms() : null;
  const conveyorScene = createConveyor();
  const unloadingScene = createUnloadingZone(conveyorScene);
  const reloadingScene = createReloadingZone();
  const repairGlow = createRepairStation();
  const glow = createBoundaryLights();
  const meshes = scene.meshes.slice(meshStart);
  const materials = [...scene.materials.slice(materialStart), ...scene.multiMaterials.slice(multiStart)];
  return { vacantBays, packingPlatforms, conveyorScene, unloadingScene, reloadingScene,
    disposeFacilities() {
      repairGlow.dispose();
      glow.dispose();
      for (const mesh of meshes) mesh.dispose();
      for (const material of materials) if (material !== scene.defaultMaterial) material.dispose();
    } };
}
let { vacantBays, packingPlatforms, conveyorScene, unloadingScene, reloadingScene, disposeFacilities } = buildFacilities();
const towTruckScene = createTowTruck();

function setFloor(spec?: FloorSpec) {
  if (JSON.stringify(currentFloor) === JSON.stringify(spec)) return;
  const layout = spec ? floorLayout(spec) : defaultLayout;
  disposeFacilities();
  currentFloor = spec;
  currentLayout = layout;
  MAP_WIDTH = layout.width;
  MAP_DEPTH = layout.height;
  fixtures = stationFixtures(layout);
  UNLOAD_MAX_Z = MAP_DEPTH - 2;
  UNLOAD_STATION_COUNT = layout.stations.length;
  CONVEYOR_X = spec ? beltColumn(MAP_WIDTH, spec.floor) : MAP_WIDTH;
  ORDERS_BELT_END_Z = warehouseBeltEnd(MAP_DEPTH, DEFAULT_BELT_SPEED);
  RELOAD_X = REPAIR_X = layout.repairStation.x;
  REPAIR_Z = layout.repairStation.y;
  RELOAD_MAX_Z = MAP_DEPTH - 3;
  RELOAD_STATION_COUNT = layout.reloadStations.length;
  TOW_DEPOT_X = layout.towDepot.x;
  TOW_DEPOT_Z = layout.towDepot.y;
  RECOVERY_APPROACH_X = REPAIR_X + (layout.repairStation.accessSide === 'east' ? 1 : -1);
  denseEditorForbidden = fixedEditorCells();
  floor.scaling.set((MAP_WIDTH * CELL_SIZE + 9) / (44 * CELL_SIZE + 9), 1,
    (MAP_DEPTH * CELL_SIZE + 7) / (33 * CELL_SIZE + 7));
  renderedCartons.clear();
  clearingOverlayKey = '';
  ({ vacantBays, packingPlatforms, conveyorScene, unloadingScene, reloadingScene, disposeFacilities } = buildFacilities());
  if (editorActive) {
    fitEditorCamera();
    unloadingScene.update(0);
    reloadingScene.update(0);
    conveyorScene.reset();
    packingPlatforms?.();
    towTruckScene.update(TOW_DEPOT_X, TOW_DEPOT_Z, 0, 0, performance.now());
  } else resetCamera();
}


const robotMesh = createRobotMesh();
const robotLoad = createCarriedPalletMeshes();
const agentPicker = createAgentPicker();
const selectionHalo = createSelectionHalo();
const taskMarkers = createTaskMarkers();
const taskMarkersByStage = [taskMarkers.pallet, taskMarkers.station, taskMarkers.reload, taskMarkers.returnCell];
const matrices = new Float32Array(MAX_AGENTS * 16);
const loadMatrices = new Float32Array(MAX_AGENTS * 16);
const cargoMatrices = robotLoad.cargo.map(() => new Float32Array(MAX_RENDERED_GOODS * 16));
const loadAgentIds = new Int16Array(MAX_AGENTS);
const cargoAgentIds = robotLoad.cargo.map(() => new Int16Array(MAX_RENDERED_GOODS));
const colors = new Float32Array(MAX_AGENTS * 4);
let agentCount = 100;
let paused = false;
let speed = 1;
let socket: WebSocket | null = null;
let browserWorker: Worker | null = null;
/**
 * Orders-mode bridge (01.6). The dedicated UI arrives in stage 09; until then the
 * latest simulator snapshot/delta and a control sender are exposed for checks.
 */
const ordersBridge = {
  store: orderStore,
  journal: [] as unknown[],
  send: (_action: string, _extra?: Record<string, unknown>): void => {},
  /** Shares the rendering camera, so an inspector can frame a real station without synthetic positions. */
  focusStation: (id: number, top = false): boolean => {
    const station = orderStore.station(id);
    if (!ORDERS_MODE || !station || editorActive) return false;
    camera.inertialAlphaOffset = camera.inertialBetaOffset = camera.inertialRadiusOffset = 0;
    camera.inertialPanningX = camera.inertialPanningY = 0;
    const bay = fixtures[id];
    camera.setTarget(worldAt(bay.box - bay.dir * 0.6, bay.boxZ - bay.dz * 0.6, 0.28));
    camera.alpha = top ? -Math.PI / 2 : -Math.PI * 0.76;
    camera.beta = top ? 0.11 : 0.93;
    camera.radius = top ? 11 : 9;
    return true;
  },
};
if (ORDERS_MODE) (window as unknown as { demoOrders: typeof ordersBridge }).demoOrders = ordersBridge;
const ordersWorkspace = ORDERS_MODE ? createOrdersWorkspace(ordersBridge, validateRunPreset, inspectRecordedObject) : null;
function inspectRecordedObject(kind: 'order' | 'box' | 'pallet' | 'station' | 'robot', id: number): void {
  ordersWorkspace?.openObjectPopup();
  ordersInspector?.select(kind, id, true);
}
const ordersInspector = ordersWorkspace ? createOrdersInspector({
  container: ordersWorkspace.popupContent, store: orderStore, scene, worldAt,
  boxPoint: (id) => renderedCartons.get(id),
  focus: (x, z) => {
    camera.target.copyFrom(worldAt(x, z, 0));
    camera.radius = Math.min(camera.radius, 24);
    camera.inertialPanningX = camera.inertialPanningY = camera.inertialRadiusOffset = 0;
  },
  onSelect: (kind, id) => {
    ordersWorkspace.openObjectPopup();
    const popup = document.querySelector<HTMLElement>('#object-popup');
    if (popup) popup.dataset.kind = kind;
    const agentCard = document.querySelector<HTMLElement>('#object-popup .agent-inspector');
    if (agentCard) agentCard.hidden = kind !== 'robot';
    if (kind !== 'robot') clearAgentSelection();
    else if (selectedAgentId !== id) selectAgent(id);
  },
  onClear: clearAgentSelection,
}) : null;
const ordersEditor = ORDERS_MODE ? createInventoryEditor(document.querySelector('#layout-editor')!, {
  changed: updateEditorPanel,
  regenerate: () => { pushEditorHistory(); ordersEditor!.regenerate(); updateEditorPanel(); },
  setDense: (value) => {
    if (!editorActive || editorAwaitingApply || value === editorDenseStorage) return;
    pushEditorHistory();
    editorDenseStorage = value;
    ordersEditor!.setDense(value);
    updateEditorPanel();
  },
  editCell: (x, z) => {
    if (!editorActive || editorAwaitingApply) return;
    if (!isEditablePalletCell(x, z)) {
      setEditorMessage('That cell is outside editable storage or reserved for walls and services.', true);
      return;
    }
    setEditorMessage('Changes are applied to the local simulator.');
    pushEditorHistory();
    setEditorPallet({ x, z }, !editorLayout.has(palletCellKey(x, z)));
  },
}) : null;
let runtimeBackend = 'WASM';
let runtimeModel: PolicyModel = 'dmm';
let runtimeAdapter = '';
let live = false;
let warehouseActive = false;
let warehouseSelected = false;
let liveTickRate = 5;
let livePrevious: LiveFrame | null = null;
let liveCurrent: LiveFrame | null = null;
let towLoadingStartedStep = 0;
let hiddenPalletKey = '';
let palletInventoryRevision = 0;
let selectedAgentId = -1;
let controlledAgentId = -1;
let activeControlledAgentId = -1;
let editorActive = false;
let editorAwaitingApply = false;
let editorWasPaused = false;
let editorOriginal = new Set<string>();
let editorLayout = new Set<string>();
let editorAgentCount = agentCount;
let editorDenseStorage = false;
let editorOriginalDense = false;
let fitted = camera.radius;
let originalFloor: FloorSpec | undefined;
let editorHistory: Array<{ layout: Set<string>; stock: SavedStock; dense: boolean; floor?: FloorSpec }> = [];
const floorEditor = ORDERS_MODE ? createFloorEditor(document.querySelector('#layout-editor')!, () => ({
  width: MAP_WIDTH, height: MAP_DEPTH, floor: currentFloor?.floor,
  storage: [...editorCells()], stock: ordersEditor!.initialStock(),
}), draft => {
  if (editorAwaitingApply || !editorActive) return;
  pushEditorHistory();
  const { width, height, floor, storage, stock } = draft;
  setFloor({ width, height, floor });
  editorLayout = new Set(storage.map(cell => palletCellKey(cell % width, Math.floor(cell / width))));
  ordersEditor!.restore(stock && new Map(stock.map(row => [row.cell, row])));
  updateEditorPanel();
}, cancelLayoutEditor, previewFloor) : null;
let editorPaintMode: 'add' | 'remove' | null = null;
let editorLastPainted = '';
let editorCameraState = {
  alpha: camera.alpha,
  beta: camera.beta,
  radius: camera.radius,
  target: camera.target.clone(),
};
const pendingHandoffs: Array<PendingHandoff | null> = Array.from(
  { length: MAX_AGENTS },
  () => null,
);
const pendingReloads: Array<PendingReload | null> = Array.from(
  { length: MAX_AGENTS },
  () => null,
);
const pendingPalletMotions: Array<PendingPalletMotion | null> = Array.from(
  { length: MAX_AGENTS },
  () => null,
);
const palletMotions: Array<PalletMotion | null> = Array.from(
  { length: MAX_AGENTS },
  () => null,
);
const agentStats: AgentStats[] = Array.from({ length: MAX_AGENTS }, () => createAgentStats());
const cameraKeys = new Set<MoveKey>();
const driveKeys = new Set<MoveKey>();
const driveTurnByKey: Readonly<Record<MoveKey, number>> = { w: 2, a: -1, s: 0, d: 1 };
const gridActionsByTurn = [4, 2, 3, 1]; // East, south, west, north in world space.
let sentDriveDirection = 0;
let gamepadIndex = -1;
let gamepadButtonState: number | null = null;
let agentCycleHold: { direction: number; firstRepeatAt: number; nextAt: number } | null = null;
const editorCountRepeat: ArrowRepeat = { nextAt: null };
const warehouseSpeedRepeat: ArrowRepeat = { nextAt: null };
let gamepadDriveKey: MoveKey | null = null;
let gamepadDriveArmed = false;
let gamepadDpadSuppressed = false;
let followGamepadAgent = false;
let gamepadEditorAiming = false;
const gamepadReticle = document.querySelector<HTMLElement>('#gamepad-reticle')!;
const gamepadHelp = document.querySelector<HTMLDetailsElement>('#gamepad-help')!;
const updateGamepadDiagram = createGamepadDiagram(gamepadHelp, ORDERS_MODE);
const cameraKeyByCode: Readonly<Record<string, MoveKey | undefined>> = {
  KeyW: 'w',
  KeyA: 'a',
  KeyS: 's',
  KeyD: 'd',
};

for (let i = 0; i < MAX_AGENTS; i++) setAgentColor(i, 0);
robotMesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
robotMesh.thinInstanceSetBuffer('color', colors, 4, false);
setThinInstanceCount(robotMesh, 0);
agentPicker.thinInstanceSetBuffer('matrix', matrices, 16, false);
setThinInstanceCount(agentPicker, 0);
robotLoad.frame.thinInstanceSetBuffer('matrix', loadMatrices, 16, false);
robotLoad.deck.thinInstanceSetBuffer('matrix', loadMatrices, 16, false);
for (let type = 0; type < robotLoad.cargo.length; type++) {
  robotLoad.cargo[type].thinInstanceSetBuffer('matrix', cargoMatrices[type], 16, false);
  setThinInstanceCount(robotLoad.cargo[type], 0);
}
setThinInstanceCount(robotLoad.frame, 0);
setThinInstanceCount(robotLoad.deck, 0);
robotMesh.thinInstanceEnablePicking = true;
agentPicker.thinInstanceEnablePicking = true;
robotLoad.frame.thinInstanceEnablePicking = true;
robotLoad.deck.thinInstanceEnablePicking = true;
for (const cargo of robotLoad.cargo) cargo.thinInstanceEnablePicking = true;

scene.onPointerObservable.add((pointerInfo) => {
  if (editorActive) return;
  const pickInfo = pointerInfo.pickInfo;
  if (pointerInfo.type !== PointerEventTypes.POINTERDOWN || !pickInfo) return;
  const instance = pickInfo.thinInstanceIndex;
  let agent = -1;
  if (instance >= 0 && (pickInfo.pickedMesh === robotMesh || pickInfo.pickedMesh === agentPicker)) {
    agent = instance;
  } else if (instance >= 0 && (pickInfo.pickedMesh === robotLoad.frame || pickInfo.pickedMesh === robotLoad.deck)) {
    agent = loadAgentIds[instance] ?? -1;
  } else if (instance >= 0 && pickInfo.pickedMesh) {
    const cargoType = robotLoad.cargo.indexOf(pickInfo.pickedMesh as Mesh);
    if (cargoType >= 0) agent = cargoAgentIds[cargoType][instance] ?? -1;
  }
  if (ordersInspector && agent < 0 && pickInfo.pickedPoint) {
    const { x, z } = pickInfo.pickedPoint;
    if (ordersInspector.pick(x / CELL_SIZE + (MAP_WIDTH - 1) / 2, z / CELL_SIZE + (MAP_DEPTH - 1) / 2)) return;
  }
  if (agent < 0 && pickInfo.pickedPoint) {
    let nearestDistance = (CELL_SIZE * 0.72) ** 2;
    for (let id = 0; id < agentCount; id++) {
      const dx = matrices[id * 16 + 12] - pickInfo.pickedPoint.x;
      const dz = matrices[id * 16 + 14] - pickInfo.pickedPoint.z;
      const distance = dx * dx + dz * dz;
      if (distance < nearestDistance) {
        nearestDistance = distance;
        agent = id;
      }
    }
  }
  if (agent >= 0 && agent < agentCount) selectAgent(agent);
}, PointerEventTypes.POINTERDOWN);

scene.onPointerObservable.add((pointerInfo) => {
  if (!editorActive) return;
  const cell = pickEditorCell();
  if (pointerInfo.type === PointerEventTypes.POINTERMOVE) {
    gamepadEditorAiming = false;
    updateEditorCursor(cell);
    const event = pointerInfo.event as PointerEvent;
    if (editorPaintMode && (event.buttons & 1) !== 0 && cell) paintEditorCell(cell);
    return;
  }
  if (pointerInfo.type === PointerEventTypes.POINTERDOWN) {
    gamepadEditorAiming = false;
    if (editorAwaitingApply) return;
    if (!cell) return;
    pushEditorHistory();
    const key = palletCellKey(cell.x, cell.z);
    editorPaintMode = editorLayout.has(key) ? 'remove' : 'add';
    editorLastPainted = '';
    paintEditorCell(cell);
    return;
  }
  if (pointerInfo.type === PointerEventTypes.POINTERUP) {
    editorPaintMode = null;
    editorLastPainted = '';
  }
}, PointerEventTypes.POINTERDOWN | PointerEventTypes.POINTERMOVE | PointerEventTypes.POINTERUP);

function createRobotMesh(): Mesh {
  const base = MeshBuilder.CreateCylinder('agent-base', {
    height: 0.12,
    diameter: 0.64,
    tessellation: 16,
  }, scene);
  base.position.y = 0.1;
  const bumper = MeshBuilder.CreateTorus('agent-bumper', {
    diameter: 0.58,
    thickness: 0.055,
    tessellation: 20,
  }, scene);
  bumper.position.y = 0.16;
  const body = MeshBuilder.CreateCylinder('agent-body', {
    height: 0.3,
    diameterTop: 0.47,
    diameterBottom: 0.56,
    tessellation: 16,
  }, scene);
  body.position.y = 0.3;
  const shoulder = MeshBuilder.CreateTorus('agent-shoulder', {
    diameter: 0.44,
    thickness: 0.045,
    tessellation: 20,
  }, scene);
  shoulder.position.y = 0.44;
  const dome = MeshBuilder.CreateSphere('agent-dome', { diameter: 0.34, segments: 10 }, scene);
  dome.scaling.y = 0.48;
  dome.position.y = 0.49;
  const lidar = MeshBuilder.CreateCylinder('agent-lidar', {
    height: 0.1,
    diameter: 0.16,
    tessellation: 12,
  }, scene);
  lidar.position.y = 0.59;
  const sensorPods: Mesh[] = [];
  for (let i = 0; i < 4; i++) {
    const angle = i * Math.PI / 2 + Math.PI / 4;
    const pod = MeshBuilder.CreateSphere(`agent-sensor-${i}`, { diameter: 0.085, segments: 6 }, scene);
    pod.position.set(Math.sin(angle) * 0.2, 0.45, Math.cos(angle) * 0.2);
    sensorPods.push(pod);
  }
  const merged = Mesh.MergeMeshes(
    [base, bumper, body, shoulder, dome, lidar, ...sensorPods],
    true,
    true,
    undefined,
    false,
    true,
  )!;
  merged.name = 'agents';
  const material = new StandardMaterial('agent-material', scene);
  material.diffuseColor = Color3.White();
  material.emissiveColor = new Color3(0.045, 0.19, 0.27);
  material.specularColor = new Color3(0.75, 0.92, 1);
  material.specularPower = 72;
  merged.material = material;
  merged.alwaysSelectAsActiveMesh = true;
  return merged;
}

function setThinInstanceCount(mesh: Mesh, count: number): void {
  mesh.thinInstanceCount = count;
  mesh.setEnabled(count > 0);
}

function createSelectionHalo(): Mesh {
  const halo = MeshBuilder.CreateTorus('selected-agent-halo', {
    diameter: 0.82,
    thickness: 0.035,
    tessellation: 36,
  }, scene);
  const material = new StandardMaterial('selected-agent-halo-material', scene);
  material.diffuseColor = Color3.FromHexString('#fff176');
  material.emissiveColor = Color3.FromHexString('#e3b92f');
  material.disableLighting = true;
  halo.material = material;
  halo.position.y = 0.045;
  halo.isPickable = false;
  halo.isVisible = false;
  halo.alwaysSelectAsActiveMesh = true;
  return halo;
}

function createTaskMarkers() {
  const pallet = MeshBuilder.CreateTorus('selected-task-pallet', {
    diameter: CELL_SIZE * 1.08,
    thickness: 0.055,
    tessellation: 40,
  }, scene);
  const palletMaterial = new StandardMaterial('selected-task-pallet-material', scene);
  palletMaterial.diffuseColor = Color3.FromHexString('#ffc247');
  palletMaterial.emissiveColor = Color3.FromHexString('#ff9f1c');
  palletMaterial.disableLighting = true;
  pallet.material = palletMaterial;
  pallet.isPickable = false;
  pallet.isVisible = false;
  pallet.alwaysSelectAsActiveMesh = true;

  const station = MeshBuilder.CreateBox('selected-task-station', {
    width: CELL_SIZE * 0.88,
    height: 0.045,
    depth: CELL_SIZE * 0.88,
  }, scene);
  const stationMaterial = new StandardMaterial('selected-task-station-material', scene);
  stationMaterial.diffuseColor = Color3.FromHexString('#b572ff');
  stationMaterial.emissiveColor = Color3.FromHexString('#7e35df');
  stationMaterial.alpha = 0.58;
  stationMaterial.disableLighting = true;
  station.material = stationMaterial;
  station.isPickable = false;
  station.isVisible = false;
  station.alwaysSelectAsActiveMesh = true;

  const reload = MeshBuilder.CreateBox('selected-task-reload', {
    width: CELL_SIZE * 0.88,
    height: 0.045,
    depth: CELL_SIZE * 0.88,
  }, scene);
  const reloadMaterial = new StandardMaterial('selected-task-reload-material', scene);
  reloadMaterial.diffuseColor = Color3.FromHexString('#5bffa4');
  reloadMaterial.emissiveColor = Color3.FromHexString('#20b86b');
  reloadMaterial.alpha = 0.58;
  reloadMaterial.disableLighting = true;
  reload.material = reloadMaterial;
  reload.isPickable = false;
  reload.isVisible = false;
  reload.alwaysSelectAsActiveMesh = true;

  const returnCell = MeshBuilder.CreateBox('selected-task-return', {
    width: CELL_SIZE * 0.88,
    height: 0.045,
    depth: CELL_SIZE * 0.88,
  }, scene);
  const returnMaterial = new StandardMaterial('selected-task-return-material', scene);
  returnMaterial.diffuseColor = Color3.FromHexString('#58dcff');
  returnMaterial.emissiveColor = Color3.FromHexString('#21a8dd');
  returnMaterial.alpha = 0.64;
  returnMaterial.disableLighting = true;
  returnCell.material = returnMaterial;
  returnCell.isPickable = false;
  returnCell.isVisible = false;
  returnCell.alwaysSelectAsActiveMesh = true;

  const direction = new Mesh('selected-task-direction', scene);
  const arrow = new VertexData();
  arrow.positions = [
    -0.075, 0, -0.36, 0.075, 0, -0.36, 0.075, 0, 0.06, -0.075, 0, 0.06,
    -0.23, 0, 0.06, 0.23, 0, 0.06, 0, 0, 0.42,
  ];
  arrow.indices = [0, 1, 2, 0, 2, 3, 4, 5, 6];
  arrow.applyToMesh(direction);
  const directionMaterial = new StandardMaterial('selected-task-direction-material', scene);
  directionMaterial.emissiveColor = Color3.FromHexString('#9af3ff');
  directionMaterial.disableLighting = true;
  directionMaterial.backFaceCulling = false;
  direction.material = directionMaterial;
  direction.isPickable = false;
  direction.isVisible = false;

  const markerGlow = new GlowLayer('task-marker-glow', scene, { blurKernelSize: 22 });
  markerGlow.intensity = 0.72;
  markerGlow.addIncludedOnlyMesh(pallet);
  markerGlow.addIncludedOnlyMesh(station);
  markerGlow.addIncludedOnlyMesh(reload);
  markerGlow.addIncludedOnlyMesh(returnCell);
  markerGlow.addIncludedOnlyMesh(direction);
  return { pallet, station, reload, returnCell, direction };
}

function hideTaskMarkers(): void {
  for (const marker of taskMarkersByStage) marker.isVisible = false;
  taskMarkers.direction.isVisible = false;
}

function isAgentOperational(frame: LiveFrame, agent: number): boolean {
  const recovery = frame.recoveryStates[agent];
  return (frame.statuses[agent] & 16) === 0 && (recovery === 0 || recovery === 4);
}

function getManualTaskGoal(frame: LiveFrame, agent: number): { stage: number; x: number; z: number } | null {
  if (ORDERS_MODE) {
    const unit = orderStore.robots.get(agent);
    if (!unit || !isAgentOperational(frame, agent) || unit.goal < 0
      || (unit.tripId < 0 && unit.relocationId === undefined)) return null;
    return { stage: frame.recoveryStates[agent] === 4 ? 0 : frame.stages[agent],
      x: unit.goal % MAP_WIDTH, z: Math.floor(unit.goal / MAP_WIDTH) };
  }
  const pallet = palletCells[frame.palletIds[agent]];
  if (!pallet || !isAgentOperational(frame, agent)) return null;
  const stage = frame.recoveryStates[agent] === 4 ? 0 : frame.stages[agent];
  const offset = agent * 2;
  let { x, z } = pallet;
  // The simulator publishes the next goal as soon as it accounts for the unload.
  if (stage === 1 || stage === 2) {
    const station = stage === 1 ? frame.stationPositions : frame.reloadPositions;
    x = station[offset];
    z = station[offset + 1];
  } else if (stage === 0 && frame.palletPositions[offset] >= 0 && frame.palletPositions[offset + 1] >= 0) {
    x = frame.palletPositions[offset];
    z = frame.palletPositions[offset + 1];
  }
  return stage <= 3 && x >= 0 && z >= 0 ? { stage, x, z } : null;
}

function updateManualTaskMarkers(frame: LiveFrame, agent: number): void {
  const goal = getManualTaskGoal(frame, agent);
  if (!goal) {
    hideTaskMarkers();
    return;
  }

  const marker = taskMarkersByStage[goal.stage];
  for (const entry of taskMarkersByStage) entry.isVisible = entry === marker;
  marker.position.copyFrom(worldAt(goal.x, goal.z, goal.stage === 0 ? 1.02 : 0.065));
  marker.scaling.setAll(1);

  const offset = agent * 16;
  const agentX = matrices[offset + 12];
  const agentZ = matrices[offset + 14];
  const dx = marker.position.x - agentX;
  const dz = marker.position.z - agentZ;
  const distance = Math.hypot(dx, dz);
  const arrow = taskMarkers.direction;
  arrow.isVisible = distance > 0.08;
  if (!arrow.isVisible) return;
  const lead = Math.min(0.64, distance) / distance;
  arrow.position.set(agentX + dx * lead, matrices[offset + 13] + 1.64, agentZ + dz * lead);
  arrow.rotation.y = Math.atan2(dx, dz);
}

// A nearest/popularity trip does not own its destination until after unloading.
function returnCell(frame: LiveFrame, id: number, pallet: PalletCell): [number, number] {
  if (!ORDERS_MODE) return [pallet.x, pallet.z];
  const store = ordersBridge.store;
  const destination = store.locations.get(store.trip(frame.taskIds[id])?.returnLocationId ?? -1);
  return destination ? [destination.cell % MAP_WIDTH, Math.floor(destination.cell / MAP_WIDTH)] : [-1, -1];
}

function updateTaskMarkers(now: number): void {
  const frame = liveCurrent;
  const id = selectedAgentId;
  if (!frame || id < 0 || id >= frame.statuses.length) {
    hideTaskMarkers();
    return;
  }
  if (id === controlledAgentId) {
    updateManualTaskMarkers(frame, id);
    return;
  }
  taskMarkers.direction.isVisible = false;
  const palletId = frame.palletIds[id];
  const pallet = palletId < palletCells.length ? palletCells[palletId] : null;
  const palletX = frame.palletPositions[id * 2];
  const palletZ = frame.palletPositions[id * 2 + 1];
  const stationX = frame.stationPositions[id * 2];
  const stationZ = frame.stationPositions[id * 2 + 1];
  const reloadX = frame.reloadPositions[id * 2];
  const reloadZ = frame.reloadPositions[id * 2 + 1];
  if (!pallet || stationX < 0 || stationZ < 0) {
    hideTaskMarkers();
    return;
  }

  const loaded = (frame.statuses[id] & 2) !== 0;
  const [returnX, returnZ] = returnCell(frame, id, pallet);
  if (loaded) {
    taskMarkers.pallet.position.set(matrices[id * 16 + 12], 1.02, matrices[id * 16 + 14]);
    taskMarkers.returnCell.position.copyFrom(worldAt(returnX, returnZ, 0.065));
  } else {
    taskMarkers.pallet.position.copyFrom(worldAt(
      palletX >= 0 ? palletX : pallet.x,
      palletZ >= 0 ? palletZ : pallet.z,
      1.02,
    ));
  }
  taskMarkers.station.position.copyFrom(worldAt(stationX, stationZ, 0.065));
  if (reloadX >= 0 && reloadZ >= 0) {
    taskMarkers.reload.position.copyFrom(worldAt(reloadX, reloadZ, 0.065));
  }
  const palletPulse = 1 + Math.sin(now * 0.009) * 0.07;
  const stationPulse = 1 + Math.sin(now * 0.007 + Math.PI / 2) * 0.055;
  taskMarkers.pallet.scaling.set(palletPulse, palletPulse, palletPulse);
  taskMarkers.station.scaling.set(stationPulse, 1, stationPulse);
  taskMarkers.reload.scaling.set(stationPulse, 1, stationPulse);
  taskMarkers.pallet.isVisible = true;
  taskMarkers.station.isVisible = true;
  taskMarkers.reload.isVisible = reloadX >= 0 && reloadZ >= 0
    && (((frame.statuses[id] & 8) !== 0) || frame.palletItems[id] <= 1);
  taskMarkers.returnCell.isVisible = loaded && returnX >= 0;
}

function createAgentPicker(): Mesh {
  const picker = MeshBuilder.CreateCylinder('agent-pick-target', {
    height: 1.65,
    diameter: CELL_SIZE * 0.9,
    tessellation: 12,
  }, scene);
  const material = new StandardMaterial('agent-pick-target-material', scene);
  material.alpha = 0;
  material.disableLighting = true;
  picker.material = material;
  picker.position.y = 0.78;
  picker.isPickable = true;
  picker.alwaysSelectAsActiveMesh = true;
  return picker;
}

function createGrid(): void {
  const points: Vector3[][] = [];
  const halfW = MAP_WIDTH * CELL_SIZE / 2;
  const halfD = MAP_DEPTH * CELL_SIZE / 2;
  const first = ORDERS_MODE && !currentFloor ? 2 : 0;
  const last = ORDERS_MODE && !currentFloor ? MAP_WIDTH + 1 : MAP_WIDTH;
  for (let x = first; x <= last; x++) {
    const px = x * CELL_SIZE - halfW;
    points.push([new Vector3(px, 0.004, -halfD), new Vector3(px, 0.004, halfD)]);
  }
  for (let z = 0; z <= MAP_DEPTH; z++) {
    const pz = z * CELL_SIZE - halfD;
    points.push([new Vector3(first * CELL_SIZE - halfW, 0.004, pz), new Vector3(last * CELL_SIZE - halfW, 0.004, pz)]);
  }
  const grid = MeshBuilder.CreateLineSystem('navigation-grid', { lines: points }, scene);
  grid.color = Color3.FromHexString('#14506b');
  grid.alpha = 0.24;
}

function isRecoveryServiceCell(x: number, z: number): boolean {
  return (x === REPAIR_X && z === REPAIR_Z)
    || (x === TOW_DEPOT_X && z === TOW_DEPOT_Z);
}

function isRecoveryApproachCell(x: number, z: number): boolean {
  return x === RECOVERY_APPROACH_X && (z === REPAIR_Z || z === TOW_DEPOT_Z);
}

function isRecoveryReservedCell(x: number, z: number): boolean {
  return isRecoveryServiceCell(x, z) || isRecoveryApproachCell(x, z);
}

function createEditorCursor(): Mesh {
  const cursor = MeshBuilder.CreateBox('layout-editor-cursor', {
    width: CELL_SIZE * 0.92,
    height: 0.035,
    depth: CELL_SIZE * 0.92,
  }, scene);
  const material = new StandardMaterial('layout-editor-cursor-material', scene);
  material.diffuseColor = Color3.FromHexString('#58f2ad');
  material.emissiveColor = Color3.FromHexString('#1b8f69');
  material.alpha = 0.58;
  material.disableLighting = true;
  cursor.material = material;
  cursor.isPickable = false;
  cursor.isVisible = false;
  cursor.alwaysSelectAsActiveMesh = true;
  return cursor;
}

function palletCellKey(x: number, z: number): string {
  return `${x},${z}`;
}

function parsePalletCellKey(key: string): { x: number; z: number } {
  const [x, z] = key.split(',').map(Number);
  return { x, z };
}

function fixedEditorCells() {
  const fixtures = warehouseConfig(currentLayout, []);
  return new Set([...fixtures.walls, ...fixtures.stationCells, ...fixtures.reloadCells,
    ...fixtures.serviceApproaches?.values() ?? [], fixtures.repairCell, fixtures.towDepot]);
}
let denseEditorForbidden = ORDERS_MODE ? fixedEditorCells() : null;

function isEditablePalletCell(x: number, z: number): boolean {
  if (!Number.isInteger(x) || !Number.isInteger(z)) return false;
  if (ORDERS_MODE && editorActive && (editorDenseStorage || currentFloor?.floor.shipping === 'custom' || editorLayout.has(palletCellKey(x, z)))) {
    return x >= 0 && x < MAP_WIDTH && z >= 0 && z < MAP_DEPTH
      && !denseEditorForbidden!.has(z * MAP_WIDTH + x);
  }
  if (currentFloor) return x >= 0 && x < MAP_WIDTH && storageAllowed(currentFloor, z * MAP_WIDTH + x);
  if (x < STORAGE_MIN_X || x > STORAGE_MAX_X) return false;
  if (z < STORAGE_MIN_Z || z > STORAGE_MAX_Z) return false;
  return !isRecoveryReservedCell(x, z);
}

function isEditorMapCellPassable(x: number, z: number): boolean {
  if (z < STORAGE_MIN_Z || z > STORAGE_MAX_Z) return false;
  if (z === 0 || z === MAP_DEPTH - 1) {
    const storageEdge = x >= STORAGE_MIN_X && x <= STORAGE_MAX_X;
    if (!storageEdge && !isRecoveryApproachCell(x, z)) return false;
  } else if (x < STORAGE_MIN_X - 1 || x > STORAGE_MAX_X + 1) {
    return false;
  }
  return !isRecoveryServiceCell(x, z);
}

function palletRecordsFromKeys(keys: Set<string>): PalletCell[] {
  return [...keys]
    .map(parsePalletCellKey)
    .sort((a, b) => a.x - b.x || a.z - b.z)
    .map(({ x, z }, id) => ({ id, x, z, cargoType: (x * 31 + z * 17) % 3 }));
}

function replacePalletCells(records: Array<{ x: number; z: number; cargoType?: number }>): void {
  const sorted = records
    .filter(({ x, z }) => isEditablePalletCell(x, z))
    .sort((a, b) => a.x - b.x || a.z - b.z)
    .map(({ x, z, cargoType }, id) => ({
      id,
      x,
      z,
      cargoType: cargoType ?? (x * 31 + z * 17) % 3,
    }));
  palletCells.splice(0, palletCells.length, ...sorted);
  palletInventory = new Uint8Array(palletCells.length);
  palletInventory.fill(PALLET_CAPACITY);
  palletInventoryRevision += 1;
  palletScene.update(new Set(), palletInventory);
  hiddenPalletKey = '';
}

// Two instance buffers, independent of the live pallets: cancel never rewrites inventory.
function createStorageOverlay(name: string, color: string, y: number, size = 0.91): (cells: readonly number[]) => void {
  const mesh = MeshBuilder.CreateBox('editor-' + name, { width: size, depth: size, height: 0.01 }, scene);
  const material = new StandardMaterial('editor-' + name + '-material', scene);
  material.emissiveColor = Color3.FromHexString(color);
  material.disableLighting = true;
  mesh.material = material;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.isPickable = false;
  const transforms = new Float32Array(MAX_WIDTH * MAX_HEIGHT * 16);
  mesh.thinInstanceSetBuffer('matrix', transforms, 16, false);
  setThinInstanceCount(mesh, 0);
  return (cells) => {
    cells.forEach((cell, index) => writeTransform(transforms, index, cell % MAP_WIDTH, Math.floor(cell / MAP_WIDTH), y));
    setThinInstanceCount(mesh, cells.length);
    if (cells.length) mesh.thinInstanceBufferUpdated('matrix');
  };
}

function editorStorage(): { x: number; y: number }[] {
  return [...editorLayout].map(parsePalletCellKey).map(({ x, z }) => ({ x, y: z }));
}

function editorConfig(): RestartSettings {
  return { ...(ordersBridge.store.config ?? DEFAULT_SIM_SETTINGS), denseStorage: editorDenseStorage };
}
function editorCells(): Set<number> {
  return new Set(editorStorage().map(({ x, y }) => y * MAP_WIDTH + x));
}
function validateRunPreset(preset: ScenarioPreset): void {
  const layout = presetLayout(preset, defaultLayout);
  try {
    createWarehouseMap(warehouseConfig(layout, warehouseStarts(layout, scenarioStarts, preset.agents), {
      ...preset.run, initialPallets: preset.stock ?? undefined,
    }));
  } catch (error) {
    if (error instanceof LayoutError) throw new RangeError(tr(error.reason) + cellSummary(error.cells, layout.width));
    throw error;
  }
}

function pickEditorCell(viewX = scene.pointerX, viewY = scene.pointerY): { x: number; z: number } | null {
  const pick = scene.pick(viewX, viewY, (mesh) => mesh === floor);
  if (!pick?.hit || !pick.pickedPoint) return null;
  const x = Math.floor((pick.pickedPoint.x + MAP_WIDTH * CELL_SIZE / 2) / CELL_SIZE);
  const z = Math.floor((pick.pickedPoint.z + MAP_DEPTH * CELL_SIZE / 2) / CELL_SIZE);
  return isEditablePalletCell(x, z) ? { x, z } : null;
}

function updateEditorCursor(cell: { x: number; z: number } | null): void {
  editorCursor.isVisible = editorActive && cell !== null;
  if (!cell) return;
  const occupied = editorLayout.has(palletCellKey(cell.x, cell.z));
  editorCursor.position.copyFrom(worldAt(cell.x, cell.z, ORDERS_MODE ? 0.08 : occupied ? 1.48 : 0.025));
  const material = editorCursor.material as StandardMaterial;
  material.diffuseColor = Color3.FromHexString(occupied ? '#ff9d56' : '#58f2ad');
  material.emissiveColor = Color3.FromHexString(occupied ? '#b9471e' : '#1b8f69');
}

function pushEditorHistory(): void {
  editorHistory.push({ layout: new Set(editorLayout), stock: ordersEditor?.snapshot() ?? null, dense: editorDenseStorage, floor: currentFloor });
  if (editorHistory.length > 50) editorHistory.shift();
  updateEditorPanel();
}

function paintEditorCell(cell: { x: number; z: number }): void {
  if (!editorPaintMode || editorAwaitingApply) return;
  const key = palletCellKey(cell.x, cell.z);
  if (key === editorLastPainted) return;
  editorLastPainted = key;
  setEditorPallet(cell, editorPaintMode === 'add');
}

function setEditorPallet(cell: { x: number; z: number }, present: boolean): void {
  const key = palletCellKey(cell.x, cell.z);
  if (ordersEditor && ordersEditor.tool() !== 'storage') {
    const cells = editorCells();
    const id = cell.z * MAP_WIDTH + cell.x;
    if (ordersEditor.canPaint(id, cells, editorDenseStorage)) {
      ordersEditor.edit(id, cells, editorConfig());
      if (editorDenseStorage && ordersEditor.tool() === 'stock') editorLayout.add(key);
    }
  } else {
    if (present) editorLayout.add(key);
    else editorLayout.delete(key);
    ordersEditor?.setSlots(editorCells());
  }
  if (!ORDERS_MODE) replacePalletCells(palletRecordsFromKeys(editorLayout));
  updateEditorCursor(cell);
  updateEditorPanel();
}

function checkOrderLayout(layout: WarehouseLayout, agents: number, stock: FloorDraft['stock'], mode: 'run' | 'preview') {
  const starts = warehouseStarts(layout, scenarioStarts, agents);
  createWarehouseMap(warehouseConfig(layout, starts, {
    ...editorConfig(), initialPallets: stock ?? undefined,
  }), mode);
}

function previewFloor(plan: FloorDraft & FloorSpec) {
  const storageLocations = plan.storage.map(c => ({ x: c % plan.width, y: Math.floor(c / plan.width) }));
  checkOrderLayout({ ...floorLayout(plan), storageLocations }, editorAgentCount, plan.stock, 'preview');
}

function validateEditorLayout(): { valid: boolean; advisory?: boolean; message: string; cells?: readonly number[] } {
  const agentInput = document.querySelector<HTMLInputElement>('#editor-agent-number')!;
  const requestedAgents = Number(agentInput.value);
  if (!agentInput.validity.valid || !Number.isInteger(requestedAgents) || requestedAgents < 1 || requestedAgents > MAX_AGENTS) {
    return { valid: false, message: 'Enter a whole number of agents from 1 to ' + MAX_AGENTS + '.' };
  }
  if (ORDERS_MODE) {
    try {
      const layout = { ...currentLayout, storageLocations: editorStorage() };
      if (!ordersEditor!.validStockInput()) return { valid: false, message: 'Enter 1–12 units per pallet.' };
      checkOrderLayout(layout, requestedAgents, ordersEditor!.initialStock(), 'run');
      return editorDenseStorage
        ? { valid: true, advisory: true, message: 'Fixed floor and service approaches are valid. Pallets may block a live route; clearing is checked when an order needs it.' }
        : { valid: true, message: 'All slots and stations connect to permanent aisles.' };
    } catch (error) {
      if (error instanceof LayoutError) {
        return { valid: false, message: tr(error.reason) + cellSummary(error.cells, MAP_WIDTH), cells: error.cells };
      }
      return { valid: false, message: error instanceof Error ? error.message : String(error) };
    }
  }
  if (editorLayout.size === 0) {
    return { valid: false, message: 'Add at least one pallet to generate delivery tasks.' };
  }
  const interiorRows = MAP_DEPTH - 2;
  const sideAisleCells = interiorRows * 2;
  const reservedApproachCells = [REPAIR_Z, TOW_DEPOT_Z]
    .filter((z) => z > 0 && z < MAP_DEPTH - 1)
    .length;
  const availableStartCells = sideAisleCells
    + (STORAGE_MAX_X - STORAGE_MIN_X + 1) * interiorRows
    - reservedApproachCells;
  if (availableStartCells < editorAgentCount) {
    return { valid: false, message: 'The map has only ' + availableStartCells + ' agent start cells.' };
  }
  const reachable = new Set<string>();
  const queue: Array<{ x: number; z: number }> = [];
  for (let z = 1; z < MAP_DEPTH - 1; z++) {
    const key = palletCellKey(STORAGE_MAX_X + 1, z);
    if (isEditorMapCellPassable(STORAGE_MAX_X + 1, z) && !editorLayout.has(key)) {
      reachable.add(key);
      queue.push({ x: STORAGE_MAX_X + 1, z });
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const cell = queue[cursor];
    for (const [dx, dz] of [[-1, 0], [1, 0], [0, -1], [0, 1]]) {
      const x = cell.x + dx;
      const z = cell.z + dz;
      if (!isEditorMapCellPassable(x, z)) continue;
      const key = palletCellKey(x, z);
      if (editorLayout.has(key) || reachable.has(key)) continue;
      reachable.add(key);
      queue.push({ x, z });
    }
  }
  const leftConnected = [...Array(interiorRows)]
    .some((_, index) => reachable.has(palletCellKey(STORAGE_MIN_X - 1, index + 1)));
  if (!leftConnected) {
    return { valid: false, message: 'The loading and unloading sides are disconnected.' };
  }
  let unreachable = 0;
  for (const key of editorLayout) {
    const { x, z } = parsePalletCellKey(key);
    const hasExit = [[-1, 0], [1, 0], [0, -1], [0, 1]]
      .some(([dx, dz]) => reachable.has(palletCellKey(x + dx, z + dz)));
    if (!hasExit) unreachable += 1;
  }
  if (unreachable > 0) {
    return { valid: false, message: `${unreachable} pallet cells have no loaded route to an aisle.` };
  }
  return { valid: true, message: 'Every pallet has a route to the service aisles.' };
}

function updateEditorPanel(): void {
  const count = editorLayout.size;
  document.querySelector('#editor-pallet-count')!.textContent = formatNumber(count);
  document.querySelector('#editor-density')!.textContent = `${formatFixed(count / STORAGE_CELL_COUNT * 100, 1)}%`;
  document.querySelector('#editor-agent-limit')!.textContent = fmt('{max} max', { max: MAX_AGENTS });
  const validation = validateEditorLayout();
  if (ordersEditor && editorActive) {
    const slots = editorCells();
    const stock = ordersEditor.stock(slots, editorConfig());
    const pallets = stock.length;
    floorEditor?.render(MAP_WIDTH, MAP_DEPTH, !!currentFloor, editorAwaitingApply);
    ordersEditor.resize(MAP_WIDTH, MAP_DEPTH, !!currentFloor);
    ordersEditor.render(stock, editorAwaitingApply);
    document.querySelector('#layout-editor h2')!.textContent = tr('Warehouse layout');
    document.querySelector('.editor-copy')!.textContent = tr('Pick a tool and click or drag on the map. Colors show initial stock; red cells block Apply.');
    document.querySelector('#editor-clear')!.textContent = tr(ordersEditor.tool() === 'storage' ? 'Clear locations' : 'Clear pallets');
    document.querySelector('#editor-pallet-count')!.previousElementSibling!.textContent = tr('Storage cells');
    document.querySelector('#editor-density')!.previousElementSibling!.textContent = tr('Pallets / fill');
    document.querySelector('#editor-density')!.textContent = formatNumber(pallets) + ' / '
      + formatFixed(count ? pallets * 100 / count : 0, 1) + '%';
    const legend = document.querySelector<HTMLElement>('.editor-legend .pallet-cell')!;
    legend.style.boxShadow = 'none';
    legend.parentElement!.lastChild!.textContent = tr('Storage');
    slotOverlay!([...slots]);
    const bySku = PRODUCTS.map(() => [] as number[]);
    for (const { cell, product } of stock) bySku[product].push(cell);
    stockOverlays.forEach((show, i) => show(bySku[i]));
    blockedOverlay!(validation.cells ?? []);
  }
  const card = document.querySelector<HTMLElement>('#editor-validation')!;
  card.classList.toggle('invalid', !validation.valid);
  card.classList.toggle('valid', validation.valid && !validation.advisory);
  card.classList.toggle('advisory', !!validation.advisory);
  card.querySelector('strong')!.textContent = tr(validation.advisory ? 'Dense layout valid' : validation.valid ? 'Layout valid' : 'Layout blocked');
  card.querySelector('small')!.textContent = translateMessage(validation.message);
  document.querySelector<HTMLButtonElement>('#editor-undo')!.disabled = editorHistory.length === 0;
  document.querySelector<HTMLButtonElement>('#editor-cancel')!.disabled = editorAwaitingApply;
  document.querySelector<HTMLButtonElement>('#editor-apply')!.disabled = !validation.valid || editorAwaitingApply;
}

let editorMessageEnglish = 'Changes are applied to the local simulator.';
let editorMessageIsError = false;
function setEditorMessage(english: string, isError = false): void {
  editorMessageEnglish = english;
  editorMessageIsError = isError;
  const message = document.querySelector('#editor-message')!;
  message.textContent = translateMessage(english);
  message.classList.toggle('error', isError);
}

function enterLayoutEditor(): void {
  if (editorActive) return;
  editorActive = true;
  renderClearingOverlay();
  ordersInspector?.showMap(false);
  gamepadEditorAiming = false;
  editorAwaitingApply = false;
  originalFloor = currentFloor;
  editorOriginal = ORDERS_MODE
    ? new Set([...ordersBridge.store.locations.values()].map(({ cell }) => palletCellKey(cell % MAP_WIDTH, Math.floor(cell / MAP_WIDTH))))
    : new Set(palletCells.map(({ x, z }) => palletCellKey(x, z)));
  editorLayout = new Set(editorOriginal);
  editorDenseStorage = editorOriginalDense = ordersBridge.store.config?.denseStorage ?? false;
  ordersEditor?.open(ordersBridge.store.config?.initialPallets ?? null, ordersBridge.store.demand?.units.length, editorDenseStorage);
  editorAgentCount = agentCount;
  document.querySelector<HTMLInputElement>('#editor-agent-count')!.value = String(editorAgentCount);
  document.querySelector<HTMLInputElement>('#editor-agent-number')!.value = String(editorAgentCount);
  editorHistory = [];
  editorWasPaused = paused;
  if (!paused) sendControl('pause');
  paused = true;
  syncPauseButton();
  clearAgentSelection();
  hideTaskMarkers();
  hideAgents();
  const editorInventory = new Uint8Array(palletCells.length);
  editorInventory.fill(PALLET_CAPACITY);
  palletScene.update(ORDERS_MODE ? new Set(palletCells.map(({ id }) => id)) : new Set(), editorInventory);
  hiddenPalletKey = '';
  editorCameraState = {
    alpha: camera.alpha,
    beta: camera.beta,
    radius: camera.radius,
    target: camera.target.clone(),
  };
  camera.detachControl();
  cameraKeys.clear();
  camera.alpha = -Math.PI / 2;
  camera.beta = 0.34;
  document.querySelector('#app')!.classList.add('editor-mode');
  fitEditorCamera();
  document.querySelector<HTMLElement>('#warehouse-primary-settings')!.inert = true;
  document.querySelector<HTMLElement>('#layout-editor')!.hidden = false;
  document.querySelector<HTMLElement>('#layout-editor')!.scrollTop = 0;
  if (ORDERS_MODE) {
    const title = document.querySelector<HTMLElement>('#layout-editor h2')!;
    title.tabIndex = -1;
    title.focus({ preventScroll: true });
  }
  setEditorMessage('Changes are applied to the local simulator.');
  setConnection('editor', 'Layout editor');
  updateEditorPanel();
}

function closeLayoutEditor(restoreLayout: boolean, resumeSimulation: boolean): void {
  if (!editorActive) return;
  const refit = !restoreLayout && currentFloor !== originalFloor;
  if (ORDERS_MODE && restoreLayout) setFloor(originalFloor);
  if (restoreLayout && !ORDERS_MODE) replacePalletCells(palletRecordsFromKeys(editorOriginal));
  slotOverlay?.([]);
  blockedOverlay?.([]);
  stockOverlays.forEach(show => show([]));
  editorActive = false;
  renderClearingOverlay();
  ordersInspector?.showMap(true);
  gamepadEditorAiming = false;
  editorAwaitingApply = false;
  editorPaintMode = null;
  editorCursor.isVisible = false;
  document.querySelector('#app')!.classList.remove('editor-mode');
  document.querySelector<HTMLElement>('#warehouse-primary-settings')!.inert = false;
  document.querySelector<HTMLElement>('#layout-editor')!.hidden = true;
  if (ORDERS_MODE) document.querySelector<HTMLButtonElement>('#layout-editor-button')?.focus({ preventScroll: true });
  camera.alpha = editorCameraState.alpha;
  camera.beta = editorCameraState.beta;
  camera.radius = editorCameraState.radius;
  fitted = overviewRadius();
  camera.target.copyFrom(editorCameraState.target);
  if (refit) resetCamera();
  camera.attachControl(canvas, true);
  if (resumeSimulation && !editorWasPaused) {
    paused = false;
    syncPauseButton();
    sendControl('run');
  }
  if (live) setRuntimeConnection();
  else setConnection('fallback', 'Demo reconnecting');
}

function goodsSlotOffset(slot: number): { x: number; z: number } {
  return {
    x: GOODS_SLOT_X[slot % GOODS_SLOT_X.length],
    z: GOODS_SLOT_Z[Math.floor(slot / GOODS_SLOT_X.length)],
  };
}

function goodsTransform(
  gridX: number,
  gridZ: number,
  palletLift: number,
  slot: number,
  extraHeight = 0,
): Matrix {
  const center = worldAt(gridX, gridZ, GOODS_BASE_Y + palletLift + extraHeight);
  const offset = goodsSlotOffset(slot);
  return Matrix.Translation(center.x + offset.x, center.y, center.z + offset.z);
}

function createPalletVisual(prefix: string): { frame: Mesh; deck: Mesh } {
  const footprint = PALLET_FOOTPRINT;
  const half = footprint / 2;
  const legOffset = half - 0.09;
  const frameParts: Mesh[] = [];
  for (const x of [-legOffset, legOffset]) {
    for (const z of [-legOffset, legOffset]) {
      const leg = MeshBuilder.CreateBox(prefix + '-pallet-leg', {
        width: 0.1,
        height: 0.7,
        depth: 0.1,
      }, scene);
      leg.position.set(x, 0.38, z);
      frameParts.push(leg);
      const foot = MeshBuilder.CreateBox(prefix + '-pallet-foot', {
        width: 0.17,
        height: 0.08,
        depth: 0.17,
      }, scene);
      foot.position.set(x, 0.04, z);
      frameParts.push(foot);
    }
  }
  for (const z of [-half + 0.055, half - 0.055]) {
    const rail = MeshBuilder.CreateBox(prefix + '-pallet-rail-x', {
      width: footprint,
      height: 0.1,
      depth: 0.1,
    }, scene);
    rail.position.set(0, 0.78, z);
    frameParts.push(rail);
  }
  for (const x of [-half + 0.055, half - 0.055]) {
    const rail = MeshBuilder.CreateBox(prefix + '-pallet-rail-z', {
      width: 0.1,
      height: 0.1,
      depth: footprint,
    }, scene);
    rail.position.set(x, 0.78, 0);
    frameParts.push(rail);
  }
  const frame = Mesh.MergeMeshes(frameParts, true, true, undefined, false, true)!;
  const frameMaterial = new StandardMaterial(prefix + '-pallet-frame-material', scene);
  frameMaterial.diffuseColor = Color3.FromHexString('#17313e');
  frameMaterial.emissiveColor = Color3.FromHexString('#07151e');
  frameMaterial.specularColor = Color3.FromHexString('#315d70');
  frame.material = frameMaterial;

  const deckParts: Mesh[] = [];
  for (const z of [-0.29, -0.1, 0.1, 0.29]) {
    const slat = MeshBuilder.CreateBox(prefix + '-pallet-slat', {
      width: footprint,
      height: 0.09,
      depth: 0.13,
    }, scene);
    slat.position.set(0, 0.88, z);
    deckParts.push(slat);
  }
  const deck = Mesh.MergeMeshes(deckParts, true, true, undefined, false, true)!;
  const deckMaterial = new StandardMaterial(prefix + '-pallet-deck-material', scene);
  deckMaterial.diffuseColor = Color3.FromHexString('#2d8098');
  deckMaterial.emissiveColor = Color3.FromHexString('#0b3442');
  deckMaterial.specularColor = Color3.FromHexString('#467886');
  deckMaterial.specularPower = 48;
  deck.material = deckMaterial;
  return { frame, deck };
}

function createGoodsMeshes(prefix: string): Mesh[] {
  const crateParts: Mesh[] = [];
  const crateBody = MeshBuilder.CreateBox(prefix + '-goods-crate', {
    width: 0.145,
    height: 0.18,
    depth: 0.16,
  }, scene);
  crateParts.push(crateBody);
  for (const z of [-0.068, 0.068]) {
    const brace = MeshBuilder.CreateBox(prefix + '-goods-crate-brace', {
      width: 0.16,
      height: 0.025,
      depth: 0.018,
    }, scene);
    brace.position.set(0, 0.04, z);
    crateParts.push(brace);
  }
  const crate = Mesh.MergeMeshes(crateParts, true, true, undefined, false, true)!;
  const crateMaterial = new StandardMaterial(prefix + '-goods-crate-material', scene);
  crateMaterial.diffuseColor = Color3.FromHexString('#d98136');
  crateMaterial.emissiveColor = Color3.FromHexString('#321707');
  crate.material = crateMaterial;

  const cartonParts: Mesh[] = [];
  const cartonBody = MeshBuilder.CreateBox(prefix + '-goods-carton', {
    width: 0.15,
    height: 0.17,
    depth: 0.165,
  }, scene);
  cartonParts.push(cartonBody);
  const tape = MeshBuilder.CreateBox(prefix + '-goods-carton-tape', {
    width: 0.025,
    height: 0.176,
    depth: 0.171,
  }, scene);
  cartonParts.push(tape);
  const carton = Mesh.MergeMeshes(cartonParts, true, true, undefined, false, true)!;
  const cartonMaterial = new StandardMaterial(prefix + '-goods-carton-material', scene);
  cartonMaterial.diffuseColor = Color3.FromHexString('#e4b477');
  cartonMaterial.emissiveColor = Color3.FromHexString('#39220e');
  carton.material = cartonMaterial;

  const drumParts: Mesh[] = [];
  const drumBody = MeshBuilder.CreateCylinder(prefix + '-goods-drum', {
    height: 0.18,
    diameter: 0.14,
    tessellation: 12,
  }, scene);
  drumParts.push(drumBody);
  for (const y of [-0.075, 0.075]) {
    const ring = MeshBuilder.CreateTorus(prefix + '-goods-drum-ring', {
      diameter: 0.142,
      thickness: 0.012,
      tessellation: 12,
    }, scene);
    ring.position.y = y;
    drumParts.push(ring);
  }
  const drum = Mesh.MergeMeshes(drumParts, true, true, undefined, false, true)!;
  const drumMaterial = new StandardMaterial(prefix + '-goods-drum-material', scene);
  drumMaterial.diffuseColor = Color3.FromHexString('#36a0ad');
  drumMaterial.emissiveColor = Color3.FromHexString('#092b32');
  drumMaterial.specularColor = Color3.FromHexString('#8ee9ef');
  drum.material = drumMaterial;

  const goods: Mesh[] = [crate, carton, drum];
  if (ORDERS_MODE) {
    // Reuse the three shapes, but never collapse product identity or color to shape.
    for (const [type, product] of PRODUCTS.entries()) {
      const name = prefix + '-sku-' + product.code;
      const mesh = goods[type] ?? cloneSkuMesh(goods[type % 3], name);
      mesh.name = name;
      const material = new StandardMaterial(name + '-material', scene);
      material.diffuseColor = Color3.FromHexString(product.color);
      material.emissiveColor = material.diffuseColor.scale(0.18);
      material.specularColor = Color3.FromHexString('#242424');
      mesh.material = material;
      goods[type] = mesh;
    }
  }
  for (const mesh of goods) mesh.alwaysSelectAsActiveMesh = true;
  return goods;
}

function createWarehousePallets(pallets: PalletCell[]): {
  update: (
    hidden: Set<number>,
    inventory: Uint8Array,
    overrides?: Map<number, { x: number; z: number }>,
    sampled?: SceneSample['state'],
  ) => void;
} {
  const { frame, deck } = createPalletVisual('warehouse');
  const cargo = createGoodsMeshes('warehouse');
  for (const mesh of [frame, deck, ...cargo]) mesh.alwaysSelectAsActiveMesh = true;

  const update = (
    hidden: Set<number>,
    inventory: Uint8Array,
    overrides = new Map<number, { x: number; z: number }>(),
    sampled?: SceneSample['state'],
  ) => {
    const palletTransforms: number[] = [];
    const goodsTransforms: number[][] = cargo.map(() => []);
    if (sampled) {
      // Draw a parked pallet and its stock out of the same sampled tick. The
      // mutable bridge inventory may already be a tick ahead of the renderer.
      for (const pallet of sampled.pallets.values()) {
        if (pallet.cell < 0 || hidden.has(pallet.id)) continue;
        const parent = worldAt(pallet.cell % MAP_WIDTH, Math.floor(pallet.cell / MAP_WIDTH), 0);
        Matrix.Translation(parent.x, parent.y, parent.z).copyToArray(palletTransforms, palletTransforms.length);
        for (let slot = 0; slot < pallet.remaining; slot++) {
          const { x, y, z } = attachItem(parent, palletItemOffset(slot));
          Matrix.Translation(x, y, z).copyToArray(goodsTransforms[pallet.product], goodsTransforms[pallet.product].length);
        }
      }
    } else {
      for (const pallet of pallets) {
        if (hidden.has(pallet.id)) continue;
        const position = overrides.get(pallet.id) ?? pallet;
        const transform = gridTransform(position.x, position.z);
        transform.copyToArray(palletTransforms, palletTransforms.length);
        const quantity = Math.min(PALLET_CAPACITY, inventory[pallet.id] ?? PALLET_CAPACITY);
        for (let slot = 0; slot < quantity; slot++) {
          goodsTransform(position.x, position.z, 0, slot)
            .copyToArray(goodsTransforms[pallet.cargoType], goodsTransforms[pallet.cargoType].length);
        }
      }
    }
    const setInstances = (mesh: Mesh, values: number[]) => {
      mesh.thinInstanceSetBuffer('matrix', new Float32Array(values), 16, false);
      setThinInstanceCount(mesh, values.length / 16);
    };
    setInstances(frame, palletTransforms);
    setInstances(deck, palletTransforms);
    for (let type = 0; type < cargo.length; type++) {
      setInstances(cargo[type], goodsTransforms[type]);
    }
  };
  update(new Set(), palletInventory);
  return { update };
}

function createCarriedPalletMeshes(): {
  frame: Mesh;
  deck: Mesh;
  cargo: Mesh[];
} {
  const { frame, deck } = createPalletVisual('carried');
  const cargo = createGoodsMeshes('carried');
  for (const mesh of [frame, deck, ...cargo]) mesh.alwaysSelectAsActiveMesh = true;
  return { frame, deck, cargo };
}

function createVacantBays(): { update: (sample?: SceneSample) => void; hide: () => void } {
  const ticks: Mesh[] = [];
  for (const x of [-1, 1]) for (const z of [-1, 1]) {
    const horizontal = MeshBuilder.CreateBox('bay-corner-x', { width: 0.168, height: 0.012, depth: 0.031 }, scene);
    horizontal.position.set(x * 0.37, 0, z * 0.44);
    const vertical = MeshBuilder.CreateBox('bay-corner-z', { width: 0.031, height: 0.012, depth: 0.168 }, scene);
    vertical.position.set(x * 0.44, 0, z * 0.37);
    ticks.push(horizontal, vertical);
  }
  const mesh = Mesh.MergeMeshes(ticks, true, true, undefined, false, true)!;
  mesh.name = 'orders-vacant-storage-bays';
  const material = new StandardMaterial('orders-vacant-storage-bays-material', scene);
  material.diffuseColor = Color3.FromHexString('#297f88');
  material.emissiveColor = Color3.FromHexString('#13343e');
  mesh.material = material;
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  const matrices = new Float32Array(MAX_WIDTH * MAX_HEIGHT * 16);
  mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
  setThinInstanceCount(mesh, 0);
  let frame: SceneSample['state'] | undefined, previous = '';
  return {
    update: (sample) => {
      mesh.setEnabled(true);
      if (!sample || sample.state === frame) return;
      frame = sample.state;
      const cells = [...frame.locations.values()].filter((location) => location.palletId < 0).map((location) => location.cell);
      const key = cells.join(',');
      if (key === previous) return;
      previous = key;
      cells.forEach((cell, index) => writeTransform(matrices, index, cell % MAP_WIDTH, Math.floor(cell / MAP_WIDTH), 0.014));
      setThinInstanceCount(mesh, cells.length);
      if (cells.length) mesh.thinInstanceBufferUpdated('matrix');
    },
    hide: () => mesh.setEnabled(false),
  };
}

function createPackingPlatforms(): (sample?: SceneSample) => void {
  const parts: Mesh[] = [];
  const platen = MeshBuilder.CreateBox('orders-lift-platen', { width: 0.86, height: 0.08, depth: 0.87 }, scene);
  platen.position.set(0, 0.14, 0);
  parts.push(platen);
  const housing = MeshBuilder.CreateBox('orders-lift-housing', { width: 0.58, height: 0.14, depth: 0.59 }, scene);
  housing.position.set(0, 0.055, 0);
  parts.push(housing);
  for (let i = 0; i < 2; i++) {
    const roller = MeshBuilder.CreateCylinder('orders-cross-transfer-roller', { diameter: 0.07, height: 0.8, tessellation: 8 }, scene);
    roller.rotation.x = Math.PI / 2;
    roller.position.set(0.43 + i * 0.1, 0.14, 0);
    parts.push(roller);
  }
  const plate = Mesh.MergeMeshes(parts, true, true, undefined, false, true)!;
  plate.name = 'orders-station-lifts-and-crossfeed';
  const material = new StandardMaterial('orders-station-lift-material', scene);
  material.diffuseColor = Color3.FromHexString('#47737c');
  material.emissiveColor = Color3.FromHexString('#183641');
  plate.material = material;
  plate.isPickable = false;
  plate.alwaysSelectAsActiveMesh = true;
  const transforms = new Float32Array(UNLOAD_STATION_COUNT * 16);
  fixtures.forEach(({ angle, box, boxZ }, i) => {
    const transform = Matrix.RotationY(angle);
    transform.setTranslation(worldAt(box, boxZ, 0));
    transform.copyToArray(transforms, i * 16);
  });
  plate.thinInstanceSetBuffer('matrix', transforms, 16, true);

  const groups = [
    ['ready', '#385b69'], ['loading', '#60c6e8'], ['packing', '#ffc674'], ['outbound', '#88ddac'],
  ] as const;
  const lamps = groups.map(([state, color]) => {
    const mesh = MeshBuilder.CreateBox('orders-station-status-' + state, { width: 0.28, height: 0.065, depth: 0.6 }, scene);
    const material = new StandardMaterial(mesh.name + '-material', scene);
    material.emissiveColor = Color3.FromHexString(color);
    material.disableLighting = true;
    mesh.material = material;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.isPickable = false;
    const matrices = new Float32Array(UNLOAD_STATION_COUNT * 16);
    mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
    setThinInstanceCount(mesh, 0);
    return { state, mesh, matrices };
  });
  const pusher = MeshBuilder.CreateBox('orders-crossfeed-pusher', { width: 0.095, height: 0.16, depth: 0.48 }, scene);
  pusher.material = material;
  pusher.alwaysSelectAsActiveMesh = true;
  pusher.isPickable = false;
  const pusherMatrices = new Float32Array(UNLOAD_STATION_COUNT * 16);
  pusher.thinInstanceSetBuffer('matrix', pusherMatrices, 16, false);
  setThinInstanceCount(pusher, 0);
  let last: SceneSample['state'] | undefined;
  return (sample) => {
    if (sample?.state !== last) {
      last = sample?.state;
      for (const group of lamps) {
        let count = 0;
        for (const station of sample?.state.stations.values() ?? []) {
          if (stationSignal(station.state) === group.state) {
            writeTransform(group.matrices, count++, fixtures[station.id].arm, fixtures[station.id].armZ, 0.23);
          }
        }
        setThinInstanceCount(group.mesh, count);
        if (count) group.mesh.thinInstanceBufferUpdated('matrix');
      }
    }
    let count = 0;
    for (const station of sample?.state.stations.values() ?? []) {
      if (station.state !== 'releasing') continue;
      const duration = orderStore.config?.timings?.boxReleaseTicks ?? DEFAULT_SIM_SETTINGS.boxReleaseTicks;
      const progress = smoothstep(clamp01((duration - station.countdown + (sample?.elapsed ?? 0)) / duration));
      const bay = fixtures[station.id];
      const slide = -0.46 + progress * 0.1;
      const transform = Matrix.RotationY(bay.angle);
      transform.setTranslation(worldAt(bay.box + bay.dir * slide, bay.boxZ + bay.dz * slide, 0.29));
      transform.copyToArray(pusherMatrices, count++ * 16);
    }
    setThinInstanceCount(pusher, count);
    if (count) pusher.thinInstanceBufferUpdated('matrix');
  };
}

function createStationCallout(): (sample?: SceneSample) => void {
  const label = document.createElement('span');
  label.className = 'order-station-callout';
  label.setAttribute('aria-hidden', 'true');
  label.hidden = true;
  canvas.parentElement!.append(label);
  const identity = Matrix.Identity();
  return (sample) => {
    label.hidden = true;
    if (!sample || camera.radius > 24) return;
    let nearest: { station: number; z: number; distance: number } | undefined;
    for (const station of sample.state.stations.values()) {
      if (station.orderId < 0) continue;
      const z = fixtures[station.id].boxZ;
      const distance = Vector3.DistanceSquared(camera.target, worldAt(fixtures[station.id].box, z, 0));
      if (distance < 7 ** 2 && (!nearest || distance < nearest.distance)) nearest = { station: station.id, z, distance };
    }
    if (!nearest) return;
    const station = sample.state.stations.get(nearest.station)!;
    const order = sample.state.orders.get(station.orderId);
    if (!order) return;
    const packed = order.lines.reduce((sum, line) => sum + line.packed, 0);
    const requested = order.lines.reduce((sum, line) => sum + line.requested, 0);
    const width = engine.getRenderWidth(), height = engine.getRenderHeight();
    const bay = fixtures[station.id];
    const projected = Vector3.Project(worldAt(bay.box + bay.dir * 0.48, nearest.z + bay.dz * 0.48, 1.15), identity,
      scene.getTransformMatrix(), camera.viewport.toGlobal(width, height));
    if (projected.z < 0 || projected.z > 1 || projected.x < 0 || projected.y < 0 || projected.x > width || projected.y > height) return;
    const rect = canvas.getBoundingClientRect();
    const text = `S${station.id + 1} · #${order.id} · ${packed}/${requested}`;
    if (label.textContent !== text) label.textContent = text;
    label.dataset.status = stationSignal(station.state);
    label.style.left = rect.left + rect.width * projected.x / width + 'px';
    label.style.top = rect.top + rect.height * projected.y / height + 'px';
    label.hidden = false;
  };
}

function drawBeltNetwork(graph: ReturnType<typeof beltGraph>, walls: number[]) {
  const deck: number[] = [], rollers: number[] = [], guides: number[] = [], exits: number[] = [], barriers: number[] = [];
  function stamp(out: number[], x: number, z: number, y: number, angle = 0) {
    const m = Matrix.RotationY(angle);
    m.setTranslation(worldAt(x, z, y));
    m.copyToArray(out, out.length);
  }
  for (const [i, { x, z }] of graph.points.entries()) {
    const dest = graph.points[graph.next[i]];
    if (!dest) { stamp(exits, x, z, -0.57); continue; }
    const dx = dest.x - x, dz = dest.z - z, angle = -Math.atan2(dz, dx);
    stamp(deck, x, z, 0.07);
    for (const a of [-0.4, -0.2, 0, 0.2, 0.4]) stamp(rollers, x + a * dx, z + a * dz, 0.145, angle);
    for (const sign of [-1, 1]) {
      stamp(guides, x - dz * sign * 0.1, z + dx * sign * 0.1, 0.17, angle - sign * 0.67);
    }
  }
  for (const cell of walls) stamp(barriers, cell % MAP_WIDTH, Math.floor(cell / MAP_WIDTH), 0.5);
  function batch(name: string, data: number[], width: number, height: number, depth: number, color: string) {
    if (!data.length) return;
    const mesh = MeshBuilder.CreateBox(name, { width, height, depth }, scene);
    const mat = new StandardMaterial(name + '-material', scene);
    mat.diffuseColor = Color3.FromHexString(color);
    mat.specularColor = Color3.Black();
    mat.emissiveColor = mat.diffuseColor.scale(name === 'floor-wall' ? 0.25 : 1.1);
    mat.disableLighting = name !== 'floor-wall';
    if (name === 'floor-wall') mat.diffuseColor.scaleInPlace(0.45);
    mesh.material = mat;
    mesh.alwaysSelectAsActiveMesh = true;
    mesh.thinInstanceSetBuffer('matrix', new Float32Array(data), 16, true);
  }
  batch('belt-deck', deck, CELL_SIZE, 0.14, CELL_SIZE, '#142632');
  batch('belt-rollers', rollers, 0.08, 0.04, 0.96, '#355265');
  batch('belt-chevron', guides, 0.07, 0.014, 0.31, '#4edaff');
  batch('belt-exit', exits, CELL_SIZE, 1.16, CELL_SIZE, '#091322');
  batch('floor-wall', barriers, CELL_SIZE, 1, CELL_SIZE, '#547287');
}

function createConveyor(): ConveyorController {
  type ConveyorItem = { cargoType: number; visibleAtStep: number };
  type ConveyorPose = {
    generation: number;
    phaseTick: number;
    gridZ: number;
    worldY: number;
  };

  const network = currentFloor?.floor.shipping === 'custom'
    ? beltGraph({ ...currentFloor, floor: currentFloor.floor }) : undefined;
  if (network && currentFloor?.floor.shipping === 'custom') {
    drawBeltNetwork(network, currentFloor.floor.walls);
  } else {
    const startZ = ORDERS_MODE ? beltStart(currentFloor?.floor) : CONVEYOR_START_Z;
    const endZ = ORDERS_MODE ? ORDERS_BELT_END_Z : CONVEYOR_END_Z;
    const beltLength = (endZ - startZ) * CELL_SIZE + 0.9;
    const beltCenterZ = (startZ + endZ) / 2;
    const beltCenter = worldAt(CONVEYOR_X, beltCenterZ, 0.09);
    const belt = MeshBuilder.CreateBox('outbound-conveyor-belt', {
      width: 0.9,
      height: 0.16,
      depth: beltLength,
    }, scene);
    const beltMaterial = new StandardMaterial('outbound-conveyor-belt-material', scene);
    beltMaterial.diffuseColor = Color3.FromHexString('#18272d');
    beltMaterial.emissiveColor = Color3.FromHexString('#071217');
    beltMaterial.specularColor = Color3.FromHexString('#66828a');
    beltMaterial.specularPower = 56;
    belt.material = beltMaterial;
    belt.position.copyFrom(beltCenter);

    const rail = MeshBuilder.CreateBox('outbound-conveyor-rail', {
      width: 0.055,
      height: 0.24,
      depth: beltLength,
    }, scene);
    const railMaterial = new StandardMaterial('outbound-conveyor-rail-material', scene);
    railMaterial.diffuseColor = Color3.FromHexString('#51636a');
    railMaterial.emissiveColor = Color3.FromHexString('#17242a');
    railMaterial.specularColor = Color3.FromHexString('#a8c0c6');
    rail.material = railMaterial;
    const railTransforms: number[] = [];
    for (const offsetX of ORDERS_MODE ? [0.49] : [-0.49, 0.49]) {
      Matrix.Translation(beltCenter.x + offsetX, 0.18, beltCenter.z)
        .copyToArray(railTransforms, railTransforms.length);
    }
    rail.thinInstanceSetBuffer('matrix', new Float32Array(railTransforms), 16, true);

    const roller = MeshBuilder.CreateCylinder('outbound-conveyor-roller', {
      height: 0.83,
      diameter: 0.11,
      tessellation: 12,
    }, scene);
    roller.material = railMaterial;
    const rollerTransforms: number[] = [];
    const rollerRotation = Quaternion.RotationAxis(Vector3.Forward(), Math.PI / 2);
    for (let z = startZ; z <= endZ; z += 0.8) {
      const rollerPosition = worldAt(CONVEYOR_X, z, 0.19);
      Matrix.Compose(Vector3.One(), rollerRotation, rollerPosition)
        .copyToArray(rollerTransforms, rollerTransforms.length);
    }
    roller.thinInstanceSetBuffer('matrix', new Float32Array(rollerTransforms), 16, true);

    const shaft = MeshBuilder.CreateBox('outbound-conveyor-drop-shaft', {
      width: 1.05,
      height: 1.25,
      depth: 1.05,
    }, scene);
    const shaftMaterial = new StandardMaterial('outbound-conveyor-drop-shaft-material', scene);
    shaftMaterial.diffuseColor = Color3.FromHexString('#071116');
    shaftMaterial.emissiveColor = Color3.FromHexString('#020709');
    shaft.material = shaftMaterial;
    shaft.position.copyFrom(worldAt(CONVEYOR_X, endZ, -0.62));

    belt.alwaysSelectAsActiveMesh = true;
    rail.alwaysSelectAsActiveMesh = true;
    roller.alwaysSelectAsActiveMesh = true;
  }

  const boxParts: Mesh[] = [];
  const boxFloor = MeshBuilder.CreateBox('conveyor-box-floor', {
    width: 0.84,
    height: 0.06,
    depth: ORDER_BOX_DEPTH,
  }, scene);
  boxFloor.position.y = 0.03;
  boxParts.push(boxFloor);
  for (const x of [-0.405, 0.405]) {
    const wall = MeshBuilder.CreateBox('conveyor-box-wall-x', {
      width: 0.055,
      height: 0.5,
      depth: ORDER_BOX_DEPTH,
    }, scene);
    wall.position.set(x, 0.28, 0);
    boxParts.push(wall);
  }
  for (const z of [-0.405, 0.405]) {
    const wall = MeshBuilder.CreateBox('conveyor-box-wall-z', {
      width: 0.75,
      height: 0.5,
      depth: 0.055,
    }, scene);
    wall.position.set(0, 0.28, z);
    boxParts.push(wall);
  }
  const box = Mesh.MergeMeshes(boxParts, true, true, undefined, false, true)!;
  box.name = 'conveyor-box';
  const boxMaterial = new StandardMaterial('conveyor-box-material', scene);
  boxMaterial.diffuseColor = Color3.FromHexString('#bd7b3d');
  boxMaterial.emissiveColor = Color3.FromHexString('#351b0a');
  boxMaterial.specularColor = Color3.FromHexString('#d8a36d');
  box.material = boxMaterial;
  box.alwaysSelectAsActiveMesh = true;

  const boxMatrices = new Float32Array(MAX_BOXES * 16);
  box.thinInstanceSetBuffer('matrix', boxMatrices, 16, false);
  setThinInstanceCount(box, ORDERS_MODE ? 0 : CONVEYOR_BOX_COUNT);
  let orderBoxMatrices = boxMatrices;
  let lidMatrices = new Float32Array(2 * MAX_BOXES * 16);
  const lidMesh = ORDERS_MODE ? MeshBuilder.CreateBox('orders-box-flap', { width: 0.408, depth: 0.788, height: 0.028 }, scene) : null;
  if (lidMesh) {
    const lidMaterial = new StandardMaterial('orders-box-flap-material', scene);
    lidMaterial.diffuseColor = Color3.FromHexString('#d19559');
    lidMesh.material = lidMaterial;
    lidMesh.alwaysSelectAsActiveMesh = true;
    lidMesh.isPickable = false;
    lidMesh.thinInstanceSetBuffer('matrix', lidMatrices, 16, false);
    setThinInstanceCount(lidMesh, 0);
  }
  box.isPickable = !ORDERS_MODE;
  const contents = Array.from(
    { length: ORDERS_MODE ? 0 : CONVEYOR_BOX_COUNT },
    () => new Map<number, Array<ConveyorItem | null>>(),
  );

  const poseAt = (boxId: number, simulationStep: number): ConveyorPose => {
    const phaseOffset = boxId * CONVEYOR_CYCLE_TICKS / CONVEYOR_BOX_COUNT;
    const cyclePosition = simulationStep + phaseOffset;
    const generation = Math.floor(cyclePosition / CONVEYOR_CYCLE_TICKS);
    const phaseTick = mod(cyclePosition, CONVEYOR_CYCLE_TICKS);
    if (phaseTick < CONVEYOR_HORIZONTAL_TICKS) {
      return {
        generation,
        phaseTick,
        gridZ: CONVEYOR_START_Z
          + (CONVEYOR_END_Z - CONVEYOR_START_Z) * phaseTick / CONVEYOR_HORIZONTAL_TICKS,
        worldY: CONVEYOR_BOX_BASE_Y,
      };
    }
    const descent = smoothstep(
      (phaseTick - CONVEYOR_HORIZONTAL_TICKS) / CONVEYOR_DESCENT_TICKS,
    );
    return {
      generation,
      phaseTick,
      gridZ: CONVEYOR_END_Z,
      worldY: CONVEYOR_BOX_BASE_Y - descent * 1.5,
    };
  };

  const contentsFor = (boxId: number, generation: number): Array<ConveyorItem | null> => {
    const generations = contents[boxId];
    let items = generations.get(generation);
    if (!items) {
      items = Array.from({ length: CONVEYOR_BOX_CAPACITY }, () => null);
      generations.set(generation, items);
    }
    return items;
  };

  const itemOffset = (slot: number): Vector3 => {
    const column = slot % 3;
    const row = Math.floor(slot / 3) % 3;
    const layer = Math.floor(slot / 9);
    return new Vector3(
      (column - 1) * 0.225,
      0.17 + layer * 0.2,
      (row - 1) * 0.225,
    );
  };

  const slotTarget = (placement: ConveyorPlacement, simulationStep: number): Vector3 => {
    const pose = poseAt(placement.boxId, simulationStep);
    const center = worldAt(CONVEYOR_X, pose.gridZ, pose.worldY);
    return center.add(itemOffset(placement.slot));
  };

  const reserve = (
    stationZ: number,
    cargoType: number,
    startedStep: number,
  ): ConveyorPlacement => {
    const depositStep = startedStep + UNLOAD_DWELL_TICKS * 0.9;
    let best: { boxId: number; generation: number; slot: number; distance: number } | null = null;
    for (let boxId = 0; boxId < CONVEYOR_BOX_COUNT; boxId++) {
      const startPose = poseAt(boxId, startedStep);
      const depositPose = poseAt(boxId, depositStep);
      if (startPose.generation !== depositPose.generation
          || depositPose.phaseTick >= CONVEYOR_HORIZONTAL_TICKS) continue;
      const items = contentsFor(boxId, depositPose.generation);
      const slot = items.findIndex((item) => item === null);
      if (slot < 0) continue;
      const distance = Math.abs(depositPose.gridZ - stationZ);
      if (!best || distance < best.distance) {
        best = { boxId, generation: depositPose.generation, slot, distance };
      }
    }
    if (!best) {
      const boxId = 0;
      const generation = poseAt(boxId, depositStep).generation;
      const items = contentsFor(boxId, generation);
      const slot = Math.max(0, items.findIndex((item) => item === null));
      best = { boxId, generation, slot, distance: 0 };
    }
    contentsFor(best.boxId, best.generation)[best.slot] = {
      cargoType,
      visibleAtStep: depositStep,
    };
    return { boxId: best.boxId, generation: best.generation, slot: best.slot };
  };

  const update = (simulationStep: number, sample?: SceneSample): GoodsTransfer[] => {
    const transfers: GoodsTransfer[] = [];
    if (ORDERS_MODE) {
      renderedCartons.clear();
      const capacity = sample?.state.boxes.size ?? 0;
      if (capacity > orderBoxMatrices.length / 16) {
        const size = Math.max(capacity, orderBoxMatrices.length / 8);
        orderBoxMatrices = new Float32Array(size * 16);
        lidMatrices = new Float32Array(size * 32);
        box.thinInstanceSetBuffer('matrix', orderBoxMatrices, 16, false);
        lidMesh!.thinInstanceSetBuffer('matrix', lidMatrices, 16, false);
      }
      let count = 0;
      if (sample) {
        const layout = {
          packX: 0, packZ: 0, network, beltX: CONVEYOR_X, width: MAP_WIDTH,
          beltEndZ: orderStore.config?.belt.endZ ?? ORDERS_BELT_END_Z,
          beltSpeed: orderStore.config?.belt.speed ?? DEFAULT_BELT_SPEED,
        };
        for (const carton of sample.state.boxes.values()) {
          layout.packX = fixtures[carton.stationId].box;
          layout.packZ = fixtures[carton.stationId].boxZ;
          const pose = cartonPose(carton, sample, orderStore.config?.timings ?? DEFAULT_SIM_SETTINGS, layout);
          if (!pose) continue;
          const rimY = pose.y + PACKING_BOX_HEIGHT;
          if (rimY > 0) renderedCartons.set(carton.id, { x: pose.x, z: pose.z, y: rimY + 0.03 });
          const center = worldAt(pose.x, pose.z, pose.y);
          writeWorldTransform(orderBoxMatrices, count, center.x, center.y, center.z);
          const hinge = attachItem(center, { x: 0, y: PACKING_BOX_HEIGHT, z: 0 });
          const angle = (1 - pose.lid) * Math.PI * 0.49;
          for (const side of [-1, 1]) {
            const center = new Vector3(hinge.x + side * (0.408 - Math.cos(angle) * 0.204),
              hinge.y + Math.sin(angle) * 0.204, hinge.z);
            Matrix.Compose(Vector3.One(), Quaternion.RotationAxis(Vector3.Forward(), -side * angle), center)
              .copyToArray(lidMatrices, (count * 2 + Number(side === 1)) * 16);
          }
          carton.items.forEach((cargoType, slot) => {
            transfers.push({ cargoType, world: attachItem(center, packedItemSlot(slot)) });
          });
          count++;
        }
      }
      setThinInstanceCount(box, count);
      setThinInstanceCount(lidMesh!, count * 2);
      if (count) {
        box.thinInstanceBufferUpdated('matrix');
        lidMesh!.thinInstanceBufferUpdated('matrix');
      }
      return transfers;
    }
    for (let boxId = 0; boxId < CONVEYOR_BOX_COUNT; boxId++) {
      const pose = poseAt(boxId, simulationStep);
      const center = worldAt(CONVEYOR_X, pose.gridZ, pose.worldY);
      Matrix.Translation(center.x, center.y, center.z)
        .copyToArray(boxMatrices, boxId * 16);
      const generations = contents[boxId];
      for (const generation of generations.keys()) {
        if (generation < pose.generation) generations.delete(generation);
      }
      const items = generations.get(pose.generation);
      if (!items) continue;
      for (let slot = 0; slot < items.length; slot++) {
        const item = items[slot];
        if (!item || simulationStep < item.visibleAtStep) continue;
        const target = center.add(itemOffset(slot));
        transfers.push({
          gridX: (target.x + MAP_WIDTH * CELL_SIZE / 2) / CELL_SIZE - 0.5,
          gridZ: (target.z + MAP_DEPTH * CELL_SIZE / 2) / CELL_SIZE - 0.5,
          worldY: target.y,
          cargoType: item.cargoType,
        });
      }
    }
    box.thinInstanceBufferUpdated('matrix');
    return transfers;
  };

  update(0);
  return {
    reserve,
    slotTarget,
    update,
    reset: () => {
      renderedCartons.clear();
      for (const generations of contents) generations.clear();
    },
  };
}

function createUnloadingZone(conveyor: ConveyorController): {
  trigger: (stationZ: number, cargoType: number, slot: number, startedStep: number) => void;
  update: (simulationStep: number, sample?: SceneSample) => GoodsTransfer[];
  reset: () => void;
} {
  const pad = MeshBuilder.CreateBox('unloading-pad', {
    width: CELL_SIZE * 0.82,
    height: 0.035,
    depth: CELL_SIZE * 0.82,
  }, scene);
  const padMaterial = new StandardMaterial('unloading-pad-material', scene);
  padMaterial.diffuseColor = Color3.FromHexString('#244d59');
  padMaterial.emissiveColor = Color3.FromHexString('#0e5365');
  pad.material = padMaterial;
  const padTransforms: number[] = [];
  for (const { dock, z } of fixtures) {
    const transform = gridTransform(dock, z);
    transform.setTranslation(transform.getTranslation().add(new Vector3(0, 0.02, 0)));
    transform.copyToArray(padTransforms, padTransforms.length);
  }
  pad.thinInstanceSetBuffer('matrix', new Float32Array(padTransforms), 16, true);

  const serviceStrip = MeshBuilder.CreateBox('unloading-service-strip', {
    width: CELL_SIZE * 0.86,
    height: 0.035,
    depth: CELL_SIZE,
  }, scene);
  const serviceMaterial = new StandardMaterial('unloading-service-material', scene);
  serviceMaterial.diffuseColor = Color3.FromHexString('#17242b');
  serviceMaterial.emissiveColor = Color3.FromHexString('#121a1f');
  serviceMaterial.specularColor = Color3.FromHexString('#526b73');
  serviceStrip.material = serviceMaterial;
  const strips = new Float32Array(fixtures.length * 16);
  fixtures.forEach(({ arm, armZ: z }, i) => writeTransform(strips, i, arm, z, -0.01));
  serviceStrip.thinInstanceSetBuffer('matrix', strips, 16, true);

  const endstop = MeshBuilder.CreateBox('unloading-endstop', {
    width: CELL_SIZE * 0.9,
    height: 0.2,
    depth: 0.14,
  }, scene);
  const safetyMaterial = new StandardMaterial('unloading-safety-material', scene);
  safetyMaterial.diffuseColor = Color3.FromHexString('#be7626');
  safetyMaterial.emissiveColor = Color3.FromHexString('#44260a');
  endstop.material = safetyMaterial;
  const endstopTransforms: number[] = [];
  const interior = currentFloor?.floor.shipping === 'interior';
  for (const z of interior ? [beltStart(currentFloor?.floor)] : [0, MAP_DEPTH - 1]) {
    const transform = gridTransform(interior ? CONVEYOR_X : fixtures[0].dock, z);
    transform.setTranslation(transform.getTranslation().add(new Vector3(0, 0.1, 0)));
    transform.copyToArray(endstopTransforms, endstopTransforms.length);
  }
  endstop.thinInstanceSetBuffer('matrix', new Float32Array(endstopTransforms), 16, true);

  const beacon = MeshBuilder.CreateCylinder('unloading-beacon', { height: 0.09, diameter: 0.18, tessellation: 12 }, scene);
  const beaconMaterial = new StandardMaterial('unloading-beacon-material', scene);
  beaconMaterial.emissiveColor = Color3.FromHexString('#ffbd3e');
  beaconMaterial.disableLighting = true;
  beacon.material = beaconMaterial;
  const beaconTransforms: number[] = [];
  const ends = [fixtures[0], fixtures[fixtures.length - 1]];
  for (const { arm, armZ: z } of new Set(ends)) {
    const transform = gridTransform(arm, z);
    transform.setTranslation(transform.getTranslation().add(new Vector3(0, 0.16, 0)));
    transform.copyToArray(beaconTransforms, beaconTransforms.length);
  }
  beacon.thinInstanceSetBuffer('matrix', new Float32Array(beaconTransforms), 16, true);

  if (currentFloor?.floor.shipping === 'custom') {
    endstop.setEnabled(false);
    beacon.setEnabled(false);
  }
  const armMaterial = new StandardMaterial('robotic-arm-material', scene);
  armMaterial.diffuseColor = Color3.FromHexString('#d9822b');
  armMaterial.emissiveColor = Color3.FromHexString('#3d1c05');
  armMaterial.specularColor = Color3.FromHexString('#ffd08b');
  armMaterial.specularPower = 72;
  const jointMaterial = new StandardMaterial('robotic-arm-joint-material', scene);
  jointMaterial.diffuseColor = Color3.FromHexString('#263944');
  jointMaterial.emissiveColor = Color3.FromHexString('#0b171d');
  jointMaterial.specularColor = Color3.FromHexString('#99c0ca');
  const gripperMaterial = new StandardMaterial('robotic-arm-gripper-material', scene);
  gripperMaterial.diffuseColor = Color3.FromHexString('#63d8e8');
  gripperMaterial.emissiveColor = Color3.FromHexString('#123e48');

  const base = MeshBuilder.CreateCylinder('robotic-arm-base', { height: 0.16, diameter: 0.58, tessellation: 20 }, scene);
  base.material = jointMaterial;
  const pedestal = MeshBuilder.CreateCylinder('robotic-arm-pedestal', {
    height: 0.58,
    diameterTop: 0.29,
    diameterBottom: 0.38,
    tessellation: 16,
  }, scene);
  pedestal.material = armMaterial;
  const shoulder = MeshBuilder.CreateSphere('robotic-arm-shoulder', { diameter: 0.31, segments: 12 }, scene);
  shoulder.material = jointMaterial;
  const upper = MeshBuilder.CreateBox('robotic-arm-upper', { width: 1, height: 0.16, depth: 0.18 }, scene);
  upper.material = armMaterial;
  const forearm = MeshBuilder.CreateBox('robotic-arm-forearm', { width: 1, height: 0.13, depth: 0.15 }, scene);
  forearm.material = armMaterial;
  const movingJoint = MeshBuilder.CreateSphere('robotic-arm-moving-joint', { diameter: 0.24, segments: 10 }, scene);
  movingJoint.material = jointMaterial;

  const gripperParts: Mesh[] = [];
  const gripperBar = MeshBuilder.CreateBox('robotic-arm-gripper-bar', { width: 0.16, height: 0.09, depth: ORDERS_MODE ? 0.32 : 0.46 }, scene);
  gripperParts.push(gripperBar);
  for (const z of ORDERS_MODE ? [-0.12, 0.12] : [-0.18, 0.18]) {
    const finger = MeshBuilder.CreateBox('robotic-arm-gripper-finger', { width: 0.08, height: 0.3, depth: 0.07 }, scene);
    finger.position.set(-0.01, -0.14, z);
    gripperParts.push(finger);
  }
  const gripper = Mesh.MergeMeshes(gripperParts, true, true, undefined, false, true)!;
  gripper.name = 'robotic-arm-gripper';
  gripper.material = gripperMaterial;

  const baseTransforms: number[] = [];
  const pedestalTransforms: number[] = [];
  const shoulderTransforms: number[] = [];
  for (const { arm, armZ: z } of fixtures) {
    const armPosition = worldAt(arm, z, 0);
    Matrix.Translation(armPosition.x, 0.08, armPosition.z).copyToArray(baseTransforms, baseTransforms.length);
    Matrix.Translation(armPosition.x, 0.43, armPosition.z).copyToArray(pedestalTransforms, pedestalTransforms.length);
    Matrix.Translation(armPosition.x, 0.78, armPosition.z).copyToArray(shoulderTransforms, shoulderTransforms.length);
  }
  base.thinInstanceSetBuffer('matrix', new Float32Array(baseTransforms), 16, true);
  pedestal.thinInstanceSetBuffer('matrix', new Float32Array(pedestalTransforms), 16, true);
  shoulder.thinInstanceSetBuffer('matrix', new Float32Array(shoulderTransforms), 16, true);

  const upperMatrices = new Float32Array(UNLOAD_STATION_COUNT * 16);
  const forearmMatrices = new Float32Array(UNLOAD_STATION_COUNT * 16);
  const jointMatrices = new Float32Array(UNLOAD_STATION_COUNT * 2 * 16);
  const gripperMatrices = new Float32Array(UNLOAD_STATION_COUNT * 16);
  upper.thinInstanceSetBuffer('matrix', upperMatrices, 16, false);
  forearm.thinInstanceSetBuffer('matrix', forearmMatrices, 16, false);
  movingJoint.thinInstanceSetBuffer('matrix', jointMatrices, 16, false);
  gripper.thinInstanceSetBuffer('matrix', gripperMatrices, 16, false);
  upper.thinInstanceCount = UNLOAD_STATION_COUNT;
  forearm.thinInstanceCount = UNLOAD_STATION_COUNT;
  movingJoint.thinInstanceCount = UNLOAD_STATION_COUNT * 2;
  gripper.thinInstanceCount = UNLOAD_STATION_COUNT;
  for (const mesh of [base, pedestal, shoulder, upper, forearm, movingJoint, gripper]) {
    mesh.alwaysSelectAsActiveMesh = true;
  }

  type ArmEvent = {
    startedStep: number;
    cargoType: number;
    slot: number;
    placement: ConveyorPlacement;
  };
  type Point = { x: number; y: number; z: number };
  type Pose = { elbow: Point; grip: Point };
  const events = new Map<number, ArmEvent>();
  const mix = (a: number, b: number, t: number): number => a + (b - a) * smoothstep(t);
  const mixPoint = (a: Point, b: Point, t: number): Point => ({
    x: mix(a.x, b.x, t),
    y: mix(a.y, b.y, t),
    z: mix(a.z, b.z, t),
  });
  const mixPose = (a: Pose, b: Pose, t: number): Pose => ({
    elbow: mixPoint(a.elbow, b.elbow, t),
    grip: mixPoint(a.grip, b.grip, t),
  });
  const segmentMatrix = (from: Point, to: Point): Matrix => {
    const direction = new Vector3(to.x - from.x, to.y - from.y, to.z - from.z);
    const length = direction.length();
    const normalized = direction.scale(1 / Math.max(length, 1e-6));
    const localAxis = new Vector3(1, 0, 0);
    const dot = Math.max(-1, Math.min(1, Vector3.Dot(localAxis, normalized)));
    const rotationAxis = Vector3.Cross(localAxis, normalized);
    const rotation = rotationAxis.lengthSquared() > 1e-8
      ? Quaternion.RotationAxis(rotationAxis.normalize(), Math.acos(dot))
      : dot < 0
        ? Quaternion.RotationAxis(Vector3.Up(), Math.PI)
        : Quaternion.Identity();
    return Matrix.Compose(
      new Vector3(length, 1, 1),
      rotation,
      new Vector3((from.x + to.x) / 2, (from.y + to.y) / 2, (from.z + to.z) / 2),
    );
  };

  const update = (simulationStep: number, sample?: SceneSample): GoodsTransfer[] => {
    const transfers: GoodsTransfer[] = [];
    for (let index = 0; index < UNLOAD_STATION_COUNT; index++) {
      const bay = fixtures[index];
      const stationZ = bay.z;
      const stationWorld = worldAt(bay.dock, stationZ, 0);
      const armWorld = worldAt(bay.arm, bay.armZ, 0);
      const event = events.get(stationZ);
      const arm = sample?.state.stations.get(index)?.arm;
      const slot = event?.slot;
      const slotOffset = slot === undefined ? { x: 0, z: 0 } : goodsSlotOffset(slot);
      const placement = event?.placement;
      const conveyorTarget = placement
        ? conveyor.slotTarget(placement, simulationStep)
        : worldAt(CONVEYOR_X, stationZ, CONVEYOR_BOX_BASE_Y + 0.17);
      const shoulderPoint = { x: armWorld.x, y: 0.78, z: armWorld.z };
      const parked: Pose = {
        elbow: { x: armWorld.x - 0.05, y: 1.38, z: armWorld.z },
        grip: { x: armWorld.x + 0.11, y: 1.88, z: armWorld.z },
      };
      const reached: Pose = {
        elbow: {
          x: armWorld.x - 0.43 + slotOffset.x * 0.2,
          y: 1.4,
          z: armWorld.z + slotOffset.z * 0.55,
        },
        grip: {
          x: stationWorld.x + slotOffset.x,
          y: GOODS_BASE_Y + 0.26,
          z: stationWorld.z + slotOffset.z,
        },
      };
      const lifted: Pose = {
        elbow: { x: armWorld.x - 0.19, y: 1.5, z: armWorld.z + slotOffset.z * 0.25 },
        grip: { x: armWorld.x - 0.35, y: 2.0, z: armWorld.z + slotOffset.z * 0.4 },
      };
      const dropped: Pose = {
        elbow: {
          x: armWorld.x + 0.48,
          y: 1.28,
          z: armWorld.z + (conveyorTarget.z - armWorld.z) * 0.45,
        },
        grip: {
          x: conveyorTarget.x,
          y: conveyorTarget.y + 0.16,
          z: conveyorTarget.z,
        },
      };
      const progress = event
        ? Math.max(0, (simulationStep - event.startedStep) / UNLOAD_DWELL_TICKS)
        : 0;
      let pose = parked;
      if (ORDERS_MODE) {
        const points = orderArmPose(arm, sample?.elapsed ?? 0, orderStore.config?.timings ?? DEFAULT_SIM_SETTINGS, CELL_SIZE * bay.dir, CELL_SIZE * bay.dz);
        const toWorld = (point: Point): Point => ({ x: point.x + armWorld.x, y: point.y, z: point.z + armWorld.z });
        pose = { elbow: toWorld(points.elbow), grip: toWorld(points.grip) };
        if (points.item >= 0) {
          const center = cargoCenter(points.grip);
          transfers.push({ world: toWorld(center), cargoType: points.item });
        }
      } else if (event) {
        if (progress < 0.32) pose = mixPose(parked, reached, progress / 0.32);
        else if (progress < 0.42) pose = reached;
        else if (progress < 0.66) pose = mixPose(reached, lifted, (progress - 0.42) / 0.24);
        else if (progress < 0.84) pose = mixPose(lifted, dropped, (progress - 0.66) / 0.18);
        else if (progress < 0.91) pose = dropped;
        else pose = mixPose(dropped, parked, (progress - 0.91) / 0.09);

        if (progress < 0.9) {
          let cargoGridX = UNLOAD_X + slotOffset.x / CELL_SIZE;
          let cargoGridZ = stationZ + slotOffset.z / CELL_SIZE;
          let cargoY = GOODS_BASE_Y + 0.1;
          if (progress >= 0.38) {
            cargoGridX = (pose.grip.x + MAP_WIDTH * CELL_SIZE / 2) / CELL_SIZE - 0.5;
            cargoGridZ = (pose.grip.z + MAP_DEPTH * CELL_SIZE / 2) / CELL_SIZE - 0.5;
            cargoY = pose.grip.y - 0.16;
          }
          transfers.push({ gridX: cargoGridX, gridZ: cargoGridZ, worldY: cargoY, cargoType: event.cargoType });
        }
        if (progress >= 1) events.delete(stationZ);
      }

      segmentMatrix(shoulderPoint, pose.elbow).copyToArray(upperMatrices, index * 16);
      segmentMatrix(pose.elbow, pose.grip).copyToArray(forearmMatrices, index * 16);
      Matrix.Translation(pose.elbow.x, pose.elbow.y, pose.elbow.z).copyToArray(jointMatrices, index * 32);
      Matrix.Translation(pose.grip.x, pose.grip.y, pose.grip.z).copyToArray(jointMatrices, index * 32 + 16);
      const closeProgress = event
        ? Math.min(1, Math.max(0, (progress - 0.28) / 0.1))
        : Number(arm !== undefined && arm.hand >= 0);
      const openProgress = event
        ? Math.min(1, Math.max(0, (progress - 0.84) / 0.06))
        : 0;
      const gripScale = 1 - 0.32 * closeProgress * (1 - openProgress);
      Matrix.Compose(
        new Vector3(1, 1, gripScale),
        Quaternion.Identity(),
        new Vector3(pose.grip.x, pose.grip.y - 0.03, pose.grip.z),
      ).copyToArray(gripperMatrices, index * 16);
    }
    upper.thinInstanceBufferUpdated('matrix');
    forearm.thinInstanceBufferUpdated('matrix');
    movingJoint.thinInstanceBufferUpdated('matrix');
    gripper.thinInstanceBufferUpdated('matrix');
    return transfers;
  };

  update(0);
  return {
    trigger: (stationZ, cargoType, slot, startedStep) => {
      if (stationZ < UNLOAD_MIN_Z || stationZ > UNLOAD_MAX_Z) return;
      events.set(stationZ, {
        startedStep,
        cargoType,
        slot,
        placement: conveyor.reserve(stationZ, cargoType, startedStep),
      });
    },
    update,
    reset: () => events.clear(),
  };
}

function createReloadingZone(): {
  trigger: (stationZ: number, cargoType: number, startedStep: number) => void;
  update: (simulationStep: number, sample?: SceneSample) => GoodsTransfer[];
  reset: () => void;
} {
  const pad = MeshBuilder.CreateBox('reloading-pad', {
    width: CELL_SIZE * 0.82,
    height: 0.035,
    depth: CELL_SIZE * 0.82,
  }, scene);
  const padMaterial = new StandardMaterial('reloading-pad-material', scene);
  padMaterial.diffuseColor = Color3.FromHexString('#205447');
  padMaterial.emissiveColor = Color3.FromHexString('#0f624b');
  pad.material = padMaterial;
  const padTransforms: number[] = [];
  const inlets = currentLayout.reloadStations.map(({ x, y: z, accessSide }) => {
    const dx = accessSide === 'east' ? -1 : accessSide === 'west' ? 1 : 0;
    const dz = accessSide === 'south' ? -1 : accessSide === 'north' ? 1 : 0;
    return { x, z, dx, dz, service: worldAt(x + dx, z + dz, 0), station: worldAt(x, z, 0) };
  });
  for (const { x, z } of inlets) {
    const transform = gridTransform(x, z);
    transform.setTranslation(transform.getTranslation().add(new Vector3(0, 0.02, 0)));
    transform.copyToArray(padTransforms, padTransforms.length);
  }
  pad.thinInstanceSetBuffer('matrix', new Float32Array(padTransforms), 16, true);

  const serviceStrip = MeshBuilder.CreateBox('reloading-service-strip', {
    width: CELL_SIZE * 0.86,
    height: 0.035,
    depth: CELL_SIZE * 0.94,
  }, scene);
  const serviceMaterial = new StandardMaterial('reloading-service-material', scene);
  serviceMaterial.diffuseColor = Color3.FromHexString('#142d28');
  serviceMaterial.emissiveColor = Color3.FromHexString('#0b211b');
  serviceStrip.material = serviceMaterial;
  const servicePads = new Float32Array(inlets.length * 16);
  inlets.forEach(({ service }, i) => Matrix.Translation(service.x, -0.01, service.z).copyToArray(servicePads, i * 16));
  serviceStrip.thinInstanceSetBuffer('matrix', servicePads, 16, true);
  if (ORDERS_MODE) {
    // Decorative incoming cases outside the floor. Actual inventory stays in InboundBuffer.
    for (const [tier, color] of ['#239780', '#e39a50', '#75dbcc'].entries()) {
      const crates = MeshBuilder.CreateBox('inbound-cases-' + tier, { size: 0.265 }, scene);
      const material = new StandardMaterial('case-color-' + tier, scene);
      material.diffuseColor = Color3.FromHexString(color);
      material.emissiveColor = material.diffuseColor.scale(0.14);
      crates.material = material;
      crates.isPickable = false;
      crates.alwaysSelectAsActiveMesh = true;
      const cases: number[] = [];
      for (const { x, z, dx, dz } of inlets) {
        const base = worldAt(x + 1.85 * dx, z + 1.85 * dz, 0);
        for (let i = -1; i <= 1; i++) for (let j = -1; j <= 1; j++) {
          if (tier === 2 && (j < 0 || (i === 1 && j === 0))) continue;
          Matrix.Translation(base.x + (dx * j + dz * i) * 0.29, 0.12 + tier * 0.28,
            base.z + (dz * j + dx * i) * 0.29).copyToArray(cases, cases.length);
        }
      }
      crates.thinInstanceSetBuffer('matrix', new Float32Array(cases), 16, true);
    }
  }

  const machineMaterial = new StandardMaterial('reloading-machine-material', scene);
  machineMaterial.diffuseColor = Color3.FromHexString('#39b985');
  machineMaterial.emissiveColor = Color3.FromHexString('#0b3e2c');
  machineMaterial.specularColor = Color3.FromHexString('#9affd3');
  const darkMaterial = new StandardMaterial('reloading-machine-dark-material', scene);
  darkMaterial.diffuseColor = Color3.FromHexString('#213a3b');
  darkMaterial.emissiveColor = Color3.FromHexString('#0a1819');

  const pillar = MeshBuilder.CreateBox('reloading-pillar', {
    width: 0.12,
    height: 1.65,
    depth: 0.12,
  }, scene);
  pillar.material = machineMaterial;
  const magazine = MeshBuilder.CreateBox('reloading-magazine', {
    width: 0.56,
    height: 0.34,
    depth: 0.48,
  }, scene);
  magazine.material = darkMaterial;
  const head = MeshBuilder.CreateCylinder('reloading-head', {
    height: 0.3,
    diameterTop: 0.2,
    diameterBottom: 0.3,
    tessellation: 12,
  }, scene);
  head.material = machineMaterial;

  const pillarTransforms: number[] = [];
  const magazineTransforms: number[] = [];
  for (const { service, dx, dz } of inlets) {
    for (const offset of [-0.3, 0.3]) {
      Matrix.Translation(service.x + dz * offset, 0.83, service.z + dx * offset)
        .copyToArray(pillarTransforms, pillarTransforms.length);
    }
    Matrix.Translation(service.x, 1.76, service.z)
      .copyToArray(magazineTransforms, magazineTransforms.length);
  }
  pillar.thinInstanceSetBuffer('matrix', new Float32Array(pillarTransforms), 16, true);
  magazine.thinInstanceSetBuffer('matrix', new Float32Array(magazineTransforms), 16, true);

  const headMatrices = new Float32Array(RELOAD_STATION_COUNT * 16);
  head.thinInstanceSetBuffer('matrix', headMatrices, 16, false);
  head.thinInstanceCount = RELOAD_STATION_COUNT;
  for (const mesh of [pad, serviceStrip, pillar, magazine, head]) {
    mesh.alwaysSelectAsActiveMesh = true;
  }

  const events = new Map<number, { startedStep: number; cargoType: number }>();
  const update = (simulationStep: number, sample?: SceneSample): GoodsTransfer[] => {
    const transfers: GoodsTransfer[] = [];
    const reloads = new Map<number, number>();
    const dwell = orderStore.config?.timings?.reloadDwellTicks ?? RELOAD_DWELL_TICKS;
    if (sample) for (const trip of sample.state.trips.values()) {
      if (trip.stage === 'reload') reloads.set(trip.reloadCell, clamp01((dwell - trip.dwell + sample.elapsed) / dwell));
    }
    for (let index = 0; index < RELOAD_STATION_COUNT; index++) {
      const { station, service, x: stationX, z: stationZ } = inlets[index];
      const event = events.get(stationZ);
      const progress = event === undefined
        ? 0
        : Math.max(0, (simulationStep - event.startedStep) / RELOAD_DWELL_TICKS);
      const cycle = ORDERS_MODE ? reloads.get(stationZ * MAP_WIDTH + stationX) ?? 0 : progress > 0 && progress < 1 ? progress : 0;
      const reach = Math.sin(cycle * Math.PI);
      const x = service.x + (station.x - service.x) * reach * 0.76;
      const y = 1.55 - reach * 0.31;
      Matrix.Translation(x, y, service.z + (station.z - service.z) * reach * 0.76).copyToArray(headMatrices, index * 16);
      if (event && progress < 1) {
        const transferProgress = smoothstep(Math.max(0, Math.min(1, (progress - 0.08) / 0.76)));
        for (let slot = 0; slot < PALLET_CAPACITY; slot++) {
          const slotOffset = goodsSlotOffset(slot);
          transfers.push({
            gridX: 1 + slotOffset.x / CELL_SIZE + transferProgress,
            gridZ: stationZ + slotOffset.z / CELL_SIZE,
            worldY: 1.55 + (GOODS_BASE_Y + 0.1 - 1.55) * transferProgress,
            cargoType: event.cargoType,
          });
        }
      }
      if (progress >= 1) events.delete(stationZ);
    }
    head.thinInstanceBufferUpdated('matrix');
    return transfers;
  };

  update(0);
  return {
    trigger: (stationZ, cargoType, startedStep) => {
      if (stationZ < RELOAD_MIN_Z || stationZ > RELOAD_MAX_Z) return;
      events.set(stationZ, { startedStep, cargoType });
    },
    update,
    reset: () => events.clear(),
  };
}

function createRepairStation(): GlowLayer {
  const padMaterial = new StandardMaterial('repair-pad-material', scene);
  padMaterial.diffuseColor = Color3.FromHexString('#173a43');
  padMaterial.emissiveColor = Color3.FromHexString('#0b4b55');
  padMaterial.specularColor = Color3.FromHexString('#67e8f1');

  const repairPad = MeshBuilder.CreateBox('repair-pad', {
    width: CELL_SIZE * 0.9,
    height: 0.055,
    depth: CELL_SIZE * 0.9,
  }, scene);
  repairPad.position.copyFrom(worldAt(REPAIR_X, REPAIR_Z, 0.012));
  repairPad.material = padMaterial;

  const depotPad = repairPad.clone('tow-depot-pad')!;
  depotPad.position.copyFrom(worldAt(TOW_DEPOT_X, TOW_DEPOT_Z, 0.012));

  const structureMaterial = new StandardMaterial('repair-structure-material', scene);
  structureMaterial.diffuseColor = Color3.FromHexString('#263a46');
  structureMaterial.emissiveColor = Color3.FromHexString('#0b1820');
  structureMaterial.specularColor = Color3.FromHexString('#91b7c4');
  const accentMaterial = new StandardMaterial('repair-accent-material', scene);
  accentMaterial.diffuseColor = Color3.FromHexString('#55f0d2');
  accentMaterial.emissiveColor = Color3.FromHexString('#18a995');
  accentMaterial.disableLighting = true;

  const center = worldAt(
    (REPAIR_X + TOW_DEPOT_X) / 2,
    (REPAIR_Z + TOW_DEPOT_Z) / 2,
    0,
  );
  const horizontal = REPAIR_Z === TOW_DEPOT_Z;
  const canopyWidth = CELL_SIZE * (horizontal ? 2.08 : 1.08);
  const canopyDepth = CELL_SIZE * (horizontal ? 1.08 : 2.08);
  const backX = horizontal ? 0 : REPAIR_X === MAP_WIDTH - 1 ? 1 : -1;
  const backZ = !horizontal ? 0 : REPAIR_Z === 0 ? -1 : 1;
  const roofY = 1.48;
  const roofHeight = 0.16;
  const postSize = 0.14;
  const postHeight = roofY - roofHeight / 2;
  const back = MeshBuilder.CreateBox('repair-shop-back', {
    width: horizontal ? canopyWidth - postSize * 2 : postSize,
    height: postHeight,
    depth: horizontal ? postSize : canopyDepth - postSize * 2,
  }, scene);
  back.position.set(
    center.x + backX * (canopyWidth - postSize) / 2,
    postHeight / 2,
    center.z + backZ * (canopyDepth - postSize) / 2,
  );
  back.material = structureMaterial;
  const roof = MeshBuilder.CreateBox('repair-shop-roof', {
    width: canopyWidth,
    height: roofHeight,
    depth: canopyDepth,
  }, scene);
  roof.position.set(center.x, roofY, center.z);
  roof.material = structureMaterial;
  const postInset = postSize / 2 + 0.035;
  for (const x of [
    center.x - canopyWidth / 2 + postInset,
    center.x + canopyWidth / 2 - postInset,
  ]) {
    for (const z of [
      center.z - canopyDepth / 2 + postInset,
      center.z + canopyDepth / 2 - postInset,
    ]) {
      const post = MeshBuilder.CreateBox('repair-shop-post', {
        width: postSize,
        height: postHeight,
        depth: postSize,
      }, scene);
      post.position.set(x, postHeight / 2, z);
      post.material = structureMaterial;
    }
  }
  const sign = MeshBuilder.CreateBox('repair-shop-sign', {
    width: 0.08,
    height: 0.18,
    depth: CELL_SIZE * 1.25,
  }, scene);
  if (horizontal) sign.rotation.y = Math.PI / 2;
  sign.position.set(back.position.x - backX * (postSize / 2 + 0.045), 1.18, back.position.z - backZ * (postSize / 2 + 0.045));
  sign.material = accentMaterial;
  const beacon = MeshBuilder.CreateCylinder('repair-shop-beacon', {
    height: 0.14,
    diameter: 0.22,
    tessellation: 14,
  }, scene);
  beacon.position.set(center.x, roofY + roofHeight / 2 + 0.07, center.z);
  beacon.material = accentMaterial;
  const glow = new GlowLayer('repair-shop-glow', scene, { blurKernelSize: 18 });
  glow.intensity = 0.55;
  glow.addIncludedOnlyMesh(sign);
  glow.addIncludedOnlyMesh(beacon);
  return glow;
}

function createTowTruck(): {
  update: (x: number, z: number, state: number, lift: number, now: number) => void;
} {
  const root = new TransformNode('tow-truck-root', scene);
  const bodyMaterial = new StandardMaterial('tow-truck-body-material', scene);
  bodyMaterial.diffuseColor = Color3.FromHexString('#e8a028');
  bodyMaterial.emissiveColor = Color3.FromHexString('#4b2604');
  bodyMaterial.specularColor = Color3.FromHexString('#ffd989');
  const darkMaterial = new StandardMaterial('tow-truck-dark-material', scene);
  darkMaterial.diffuseColor = Color3.FromHexString('#1b2a32');
  darkMaterial.emissiveColor = Color3.FromHexString('#071017');
  const lightMaterial = new StandardMaterial('tow-truck-light-material', scene);
  lightMaterial.diffuseColor = Color3.FromHexString('#70f6ff');
  lightMaterial.emissiveColor = Color3.FromHexString('#20c9dd');
  lightMaterial.disableLighting = true;

  const chassis = MeshBuilder.CreateBox('tow-truck-chassis', {
    width: 0.7,
    height: 0.12,
    depth: 0.8,
  }, scene);
  chassis.position.y = 0.16;
  chassis.material = darkMaterial;
  chassis.parent = root;
  const bed = MeshBuilder.CreateBox('tow-truck-flatbed', {
    width: 0.64,
    height: 0.08,
    depth: 0.66,
  }, scene);
  bed.position.set(0, 0.25, -0.03);
  bed.material = bodyMaterial;
  bed.parent = root;
  const badgeMaterial = new StandardMaterial('tow-truck-badge-material', scene);
  badgeMaterial.diffuseColor = Color3.FromHexString('#f2fbfa');
  badgeMaterial.emissiveColor = Color3.FromHexString('#426568');
  const crossMaterial = new StandardMaterial('tow-truck-cross-material', scene);
  crossMaterial.diffuseColor = Color3.FromHexString('#f4434b');
  crossMaterial.emissiveColor = Color3.FromHexString('#9e1426');
  crossMaterial.disableLighting = true;
  const badge = MeshBuilder.CreateBox('tow-truck-badge', {
    width: 0.3,
    height: 0.018,
    depth: 0.3,
  }, scene);
  badge.position.y = 0.051;
  badge.material = badgeMaterial;
  badge.parent = bed;
  for (const [width, depth] of [[0.052, 0.22], [0.22, 0.052]]) {
    const arm = MeshBuilder.CreateBox('tow-truck-red-cross', {
      width,
      height: 0.014,
      depth,
    }, scene);
    arm.position.y = 0.066;
    arm.material = crossMaterial;
    arm.parent = bed;
  }
  const nose = MeshBuilder.CreateBox('tow-truck-nose', {
    width: 0.62,
    height: 0.18,
    depth: 0.18,
  }, scene);
  nose.position.set(0, 0.25, 0.39);
  nose.material = bodyMaterial;
  nose.parent = root;
  const window = MeshBuilder.CreateBox('tow-truck-window', {
    width: 0.48,
    height: 0.07,
    depth: 0.025,
  }, scene);
  window.position.set(0, 0.3, 0.49);
  window.material = lightMaterial;
  window.parent = root;
  const liftRails = [-0.22, 0.22].map((x) => {
    const rail = MeshBuilder.CreateBox('tow-truck-lift-rail', {
      width: 0.08,
      height: 0.045,
      depth: 0.62,
    }, scene);
    rail.position.set(x, 0.305, -0.04);
    rail.material = darkMaterial;
    rail.parent = root;
    return rail;
  });
  for (const x of [-0.37, 0.37]) {
    for (const z of [-0.28, 0.28]) {
      const wheel = MeshBuilder.CreateCylinder('tow-truck-wheel', {
        height: 0.12,
        diameter: 0.21,
        tessellation: 14,
      }, scene);
      wheel.rotation.z = Math.PI / 2;
      wheel.position.set(x, 0.14, z);
      wheel.material = darkMaterial;
      wheel.parent = root;
    }
  }
  const beacon = MeshBuilder.CreateCylinder('tow-truck-beacon', {
    height: 0.11,
    diameter: 0.14,
    tessellation: 12,
  }, scene);
  beacon.position.set(0, 0.42, 0.36);
  beacon.material = lightMaterial;
  beacon.parent = root;
  const glow = new GlowLayer('tow-truck-glow', scene, { blurKernelSize: 14 });
  glow.intensity = 0.7;
  glow.addIncludedOnlyMesh(window);
  glow.addIncludedOnlyMesh(beacon);
  root.position.copyFrom(worldAt(TOW_DEPOT_X, TOW_DEPOT_Z, 0.015));

  let previousX = TOW_DEPOT_X;
  let previousZ = TOW_DEPOT_Z;
  return {
    update: (x, z, state, lift, now) => {
      const position = worldAt(x, z, state === 0 ? 0.015 : 0.025);
      root.position.copyFrom(position);
      const dx = x - previousX;
      const dz = z - previousZ;
      if (Math.abs(dx) + Math.abs(dz) > 0.01) root.rotation.y = Math.atan2(dx, dz);
      previousX = x;
      previousZ = z;
      const pulse = state === 0 ? 0.45 : 0.75 + Math.sin(now * 0.018) * 0.25;
      lightMaterial.emissiveColor.set(0.12 * pulse, 0.75 * pulse, pulse);
      const platformLift = smoothstep(Math.max(0, Math.min(1, lift)));
      bed.position.y = 0.25 + platformLift * 0.14;
      for (const rail of liftRails) rail.position.y = 0.305 + platformLift * 0.14;
    },
  };
}

function worldAt(gridX: number, gridZ: number, worldY: number): Vector3 {
  return new Vector3(
    (gridX + 0.5) * CELL_SIZE - MAP_WIDTH * CELL_SIZE / 2,
    worldY,
    (gridZ + 0.5) * CELL_SIZE - MAP_DEPTH * CELL_SIZE / 2,
  );
}

function gridTransform(x: number, z: number): Matrix {
  return Matrix.Translation(
    (x + 0.5) * CELL_SIZE - MAP_WIDTH * CELL_SIZE / 2,
    0,
    (z + 0.5) * CELL_SIZE - MAP_DEPTH * CELL_SIZE / 2,
  );
}

function createBoundaryLights(): GlowLayer {
  const marker = MeshBuilder.CreateCylinder('boundary-marker', { height: 0.08, diameter: 0.22, tessellation: 10 }, scene);
  const material = new StandardMaterial('marker-material', scene);
  material.emissiveColor = Color3.FromHexString('#1edcff');
  material.disableLighting = true;
  marker.material = material;
  const transforms: number[] = [];
  const halfW = MAP_WIDTH * CELL_SIZE / 2 + 1.8;
  const halfD = MAP_DEPTH * CELL_SIZE / 2 + (ORDERS_MODE ? 2.8 : 1.8);
  for (let i = 0; i <= 32; i++) {
    const x = -halfW + (i / 32) * halfW * 2;
    Matrix.Translation(x, 0.08, -halfD).copyToArray(transforms, transforms.length);
    Matrix.Translation(x, 0.08, halfD).copyToArray(transforms, transforms.length);
  }
  marker.thinInstanceSetBuffer('matrix', new Float32Array(transforms), 16, true);
  const glow = new GlowLayer('signal-glow', scene, { blurKernelSize: 18 });
  glow.intensity = 0.65;
  glow.addIncludedOnlyMesh(marker);
  return glow;
}

function writeTransform(
  target: Float32Array,
  index: number,
  gridX: number,
  gridZ: number,
  worldY = 0.02,
): void {
  const halfW = MAP_WIDTH * CELL_SIZE / 2;
  const halfD = MAP_DEPTH * CELL_SIZE / 2;
  writeWorldTransform(target, index, (gridX + 0.5) * CELL_SIZE - halfW, worldY, (gridZ + 0.5) * CELL_SIZE - halfD);
}

function writeWorldTransform(target: Float32Array, index: number, x: number, y: number, z: number): void {
  const offset = index * 16;
  target[offset] = 1;
  target[offset + 1] = 0;
  target[offset + 2] = 0;
  target[offset + 3] = 0;
  target[offset + 4] = 0;
  target[offset + 5] = 1;
  target[offset + 6] = 0;
  target[offset + 7] = 0;
  target[offset + 8] = 0;
  target[offset + 9] = 0;
  target[offset + 10] = 1;
  target[offset + 11] = 0;
  target[offset + 12] = x;
  target[offset + 13] = y;
  target[offset + 14] = z;
  target[offset + 15] = 1;
}

function hideAgents(): void {
  setThinInstanceCount(robotMesh, 0);
  setThinInstanceCount(agentPicker, 0);
  setThinInstanceCount(robotLoad.frame, 0);
  setThinInstanceCount(robotLoad.deck, 0);
  for (const cargo of robotLoad.cargo) setThinInstanceCount(cargo, 0);
}

function resetServiceAnimations(): void {
  pendingHandoffs.fill(null);
  pendingReloads.fill(null);
  pendingPalletMotions.fill(null);
  palletMotions.fill(null);
  unloadingScene.reset();
  reloadingScene.reset();
  conveyorScene.reset();
  towLoadingStartedStep = 0;
}

function resetPalletInventory(): void {
  palletInventory.fill(PALLET_CAPACITY);
  palletInventoryRevision += 1;
  palletScene.update(new Set(), palletInventory);
  hiddenPalletKey = '';
}

function updateLive(now: number): void {
  if (!liveCurrent) return;
  const adjacent = livePrevious?.step === liveCurrent.step - 1;
  let from = ORDERS_MODE && (paused || !adjacent) ? liveCurrent : livePrevious ?? liveCurrent;
  const frameDurationMs = 1000 / Math.max(0.1, liveTickRate * speed);
  let alpha = ORDERS_MODE && from === liveCurrent ? 1 : Math.min(1, (now - liveCurrent.receivedAt) / frameDurationMs);
  const orderVisual = ORDERS_MODE ? ordersSceneHistory.sample(liveCurrent.step, alpha) : undefined;
  if (ORDERS_MODE && !orderVisual) return;
  const orderUsesCurrent = orderVisual?.state.tick === liveCurrent.step;
  if (orderUsesCurrent) {
    // When the visual history is invalidated on a reset/background return,
    // robots snap along with their cartons, pallets and station state.
    from = liveCurrent;
    alpha = 1;
  }
  const simulationStep = from.step + (liveCurrent.step - from.step) * alpha;
  const orderRigFrame = orderUsesCurrent ? liveCurrent : from;
  vacantBays?.update(orderVisual);
  packingPlatforms?.(orderVisual);
  stationCallout?.(orderVisual);
  const towLoadingActive = from.tow.state === 4 || liveCurrent.tow.state === 4;
  const towLoadingProgress = towLoadingActive
    ? Math.max(0, Math.min(1, (simulationStep - towLoadingStartedStep) / TOW_LOADING_TICKS))
    : 0;
  const transfers = [
    ...unloadingScene.update(simulationStep, orderVisual),
    ...reloadingScene.update(simulationStep, orderVisual),
    ...conveyorScene.update(simulationStep, orderVisual),
  ];
  const hiddenPallets = new Set<number>();
  const palletOverrides = new Map<number, { x: number; z: number }>();
  let loadedCount = 0;
  const cargoCounts = robotLoad.cargo.map(() => 0);
  loadAgentIds.fill(-1);
  for (const ids of cargoAgentIds) ids.fill(-1);
  for (let i = 0; i < agentCount; i++) {
    const x0 = from.positions[i * 2];
    const z0 = from.positions[i * 2 + 1];
    const x1 = liveCurrent.positions[i * 2];
    const z1 = liveCurrent.positions[i * 2 + 1];
    const x = x0 + (x1 - x0) * alpha;
    const z = z0 + (z1 - z0) * alpha;
    const towLoadingTarget =
      (from.tow.state === 4 && from.tow.targetAgent === i)
      || (liveCurrent.tow.state === 4 && liveCurrent.tow.targetAgent === i);
    const fromTransported = from.recoveryStates[i] === 2 ? 1 : 0;
    const toTransported = liveCurrent.recoveryStates[i] === 2 ? 1 : 0;
    const transportLift = towLoadingTarget
      ? smoothstep(towLoadingProgress)
      : fromTransported + (toTransported - fromTransported) * alpha;
    writeTransform(matrices, i, x, z, 0.02 + transportLift * 0.55);
    if (i === selectedAgentId) {
      const position = worldAt(x, z, 0.045);
      selectionHalo.position.copyFrom(position);
      const pulse = 1 + Math.sin(now * 0.008) * 0.055;
      selectionHalo.scaling.set(pulse, pulse, pulse);
      selectionHalo.isVisible = true;
    }
    if (orderVisual) {
      const timing = orderStore.config?.timings ?? DEFAULT_SIM_SETTINGS;
      const robot = orderVisual.state.robots.get(i);
      const trip = robot?.relocationId === undefined ? orderVisual.state.trips.get(orderRigFrame.taskIds[i])
        : orderVisual.state.relocations.get(robot.relocationId);
      const pallet = trip && orderVisual.state.pallets.get(trip.palletId);
      const pickup = robot?.pickupTicks;
      const grabbing = trip?.stage === 'grab' || pickup !== undefined;
      if (trip && pallet && (pallet.carrier === i || grabbing)) {
        const lift = grabbing ? smoothstep(clamp01((timing.grabTicks - (pickup ?? trip.dwell) + orderVisual.elapsed) / timing.grabTicks))
          : trip.stage === 'park' ? 1 - smoothstep(clamp01((timing.parkTicks - trip.dwell + orderVisual.elapsed) / timing.parkTicks)) : 1;
        const gx = grabbing && pallet.cell >= 0 ? pallet.cell % MAP_WIDTH : x;
        const gz = grabbing && pallet.cell >= 0 ? Math.floor(pallet.cell / MAP_WIDTH) : z;
        const index = loadedCount++;
        loadAgentIds[index] = i;
        const parent = worldAt(gx, gz, PALLET_LIFT_Y * lift);
        writeWorldTransform(loadMatrices, index, parent.x, parent.y, parent.z);
        hiddenPallets.add(pallet.id);
        for (let slot = 0; slot < pallet.remaining; slot++) {
          const cargoIndex = cargoCounts[pallet.product]++;
          cargoAgentIds[pallet.product][cargoIndex] = i;
          const item = attachItem(parent, palletItemOffset(slot));
          writeWorldTransform(cargoMatrices[pallet.product], cargoIndex, item.x, item.y, item.z);
        }
      }
      continue;
    }
    const palletId = liveCurrent.palletIds[i];
    const palletX = liveCurrent.palletPositions[i * 2];
    const palletZ = liveCurrent.palletPositions[i * 2 + 1];
    if (!ORDERS_MODE && (liveCurrent.statuses[i] & 2) === 0
        && palletId < palletCells.length && palletX >= 0 && palletZ >= 0) {
      palletOverrides.set(palletId, { x: palletX, z: palletZ });
    }
    const enteringPickup = !ORDERS_MODE && from.taskIds[i] === liveCurrent.taskIds[i]
      && ((from.stages[i] === 0 && liveCurrent.stages[i] === 1)
        || (from.recoveryStates[i] === 4 && liveCurrent.recoveryStates[i] === 0))
      && (from.statuses[i] & 2) === 0;
    const motion = palletMotions[i];
    const motionProgress = motion
      ? Math.max(0, Math.min(1, (simulationStep - motion.startedStep) / PALLET_DWELL_TICKS))
      : 1;
    const activeDrop = motion?.kind === 'drop' && motionProgress < 1;
    const showLoadedPallet = (liveCurrent.statuses[i] & 2) !== 0 && !enteringPickup;
    if (showLoadedPallet || activeDrop) {
      const loadIndex = loadedCount++;
      loadAgentIds[loadIndex] = i;
      const visualPalletId = activeDrop ? motion.palletId : palletId;
      const liftProgress = motion?.kind === 'pickup'
        ? smoothstep(motionProgress)
        : motion?.kind === 'drop'
          ? 1 - smoothstep(motionProgress)
          : 1;
      writeTransform(loadMatrices, loadIndex, x, z, 0.1 * liftProgress);
      if (visualPalletId < palletCells.length) hiddenPallets.add(visualPalletId);
      if (visualPalletId < palletCells.length) {
        const cargoType = palletCells[visualPalletId].cargoType;
        const taskUnchanged = from.taskIds[i] === liveCurrent.taskIds[i];
        const pendingHandoff = pendingHandoffs[i];
        const fromQuantity = taskUnchanged
          ? Math.min(PALLET_CAPACITY, from.palletItems[i])
          : palletInventory[visualPalletId];
        const currentQuantity = activeDrop
          ? palletInventory[visualPalletId]
          : Math.min(PALLET_CAPACITY, liveCurrent.palletItems[i]);
        const isReloadingBatchTransition = taskUnchanged
          && currentQuantity > fromQuantity
          && Math.round(x0) === RELOAD_X
          && Math.round(z0) === liveCurrent.reloadPositions[i * 2 + 1];
        const baseQuantity = pendingHandoff?.taskId === liveCurrent.taskIds[i]
          ? pendingHandoff.itemsBefore
          : isReloadingBatchTransition && alpha < 1
            ? fromQuantity
            : currentQuantity;
        for (let slot = 0; slot < baseQuantity; slot++) {
          const cargoIndex = cargoCounts[cargoType]++;
          cargoAgentIds[cargoType][cargoIndex] = i;
          goodsTransform(x, z, 0.1 * liftProgress, slot)
            .copyToArray(cargoMatrices[cargoType], cargoIndex * 16);
        }
      }
    }
  }
  const overrideKey = [...palletOverrides.entries()]
    .sort(([a], [b]) => a - b)
    .map(([id, position]) => `${id}:${position.x}:${position.z}`)
    .join(',');
  const stockKey = orderVisual ? `${orderVisual.state.generation}:${orderVisual.state.parkedKey}` : String(palletInventoryRevision);
  const nextHiddenKey = `${stockKey}|${[...hiddenPallets].sort((a, b) => a - b).join(',')}|${overrideKey}`;
  if (nextHiddenKey !== hiddenPalletKey) {
    palletScene.update(hiddenPallets, palletInventory, palletOverrides, orderVisual?.state);
    hiddenPalletKey = nextHiddenKey;
  }
  for (const transfer of transfers) {
    const type = transfer.cargoType;
    const cargoIndex = cargoCounts[type]++;
    // Custom floors can have more cartons in flight than a single edge conveyor.
    if (cargoIndex >= cargoAgentIds[type].length) {
      const transforms = new Float32Array(cargoIndex * 2 * 16);
      transforms.set(cargoMatrices[type]);
      cargoMatrices[type] = transforms;
      const ids = new Int16Array(cargoIndex * 2);
      ids.set(cargoAgentIds[type]);
      cargoAgentIds[type] = ids;
      robotLoad.cargo[type].thinInstanceSetBuffer('matrix', transforms, 16, false);
    }
    cargoAgentIds[type][cargoIndex] = -1;
    const buffer = cargoMatrices[transfer.cargoType];
    if ('world' in transfer) writeWorldTransform(buffer, cargoIndex, transfer.world.x, transfer.world.y, transfer.world.z);
    else writeTransform(buffer, cargoIndex, transfer.gridX, transfer.gridZ, transfer.worldY);
  }
  robotMesh.thinInstanceBufferUpdated('matrix');
  agentPicker.thinInstanceBufferUpdated('matrix');
  if (robotMesh.thinInstanceCount !== agentCount) {
    setThinInstanceCount(robotMesh, agentCount);
    setThinInstanceCount(agentPicker, agentCount);
  }
  setThinInstanceCount(robotLoad.frame, loadedCount);
  setThinInstanceCount(robotLoad.deck, loadedCount);
  if (loadedCount) {
    robotLoad.frame.thinInstanceBufferUpdated('matrix');
    robotLoad.deck.thinInstanceBufferUpdated('matrix');
  }
  for (let type = 0; type < robotLoad.cargo.length; type++) {
    setThinInstanceCount(robotLoad.cargo[type], cargoCounts[type]);
    if (cargoCounts[type]) robotLoad.cargo[type].thinInstanceBufferUpdated('matrix');
  }
  const towX = from.tow.x + (liveCurrent.tow.x - from.tow.x) * alpha;
  const towZ = from.tow.z + (liveCurrent.tow.z - from.tow.z) * alpha;
  const fromTowLift = from.tow.state === 2 ? 1 : 0;
  const toTowLift = liveCurrent.tow.state === 2 ? 1 : 0;
  const towLift = towLoadingActive
    ? towLoadingProgress
    : fromTowLift + (toTowLift - fromTowLift) * alpha;
  towTruckScene.update(
    towX,
    towZ,
    liveCurrent.tow.state,
    towLift,
    now,
  );
}

function setAgentColor(index: number, status: number, recoveryState = 0): void {
  const loaded = (status & 2) !== 0;
  const waiting = (status & 1) !== 0;
  const transitioned = (status & 4) !== 0;
  const failed = (status & 16) !== 0;
  const color = failed
    ? [1, 0.12, 0.07, 1]
    : recoveryState === 4
    ? [0.35, 1, 0.62, 1]
    : index === selectedAgentId
    ? [1, 0.93, 0.32, 1]
    : transitioned
    ? [0.5, 1, 0.68, 1]
    : loaded
      ? (waiting ? [0.82, 0.44, 0.16, 1] : [1, 0.66, 0.2, 1])
      : waiting
        ? [0.5, 0.56, 0.62, 1]
        : [0.12, 0.78 + (index % 7) * 0.025, 1, 1];
  colors.set(color, index * 4);
}

function parseFrame(buffer: ArrayBuffer): boolean {
  const view = new DataView(buffer);
  if (view.byteLength < 16 || view.getUint32(0, true) !== FRAME_MAGIC) return false;
  const protocol = view.getUint16(4, true);
  if (protocol < 1 || protocol > 6) return false;
  const recordSize = protocol >= 4 ? 36 : protocol === 3 ? 32 : protocol === 2 ? 24 : 16;
  const step = view.getUint32(8, true);
  const priorFrame = liveCurrent && step > liveCurrent.step ? liveCurrent : null;
  if (liveCurrent && step < liveCurrent.step) {
    setInferenceTiming(null);
    resetServiceAnimations();
    resetAgentStats();
  }
  const completedTasks = view.getUint16(6, true);
  const count = Math.min(MAX_AGENTS, view.getUint32(12, true));
  const towRecordSize = protocol >= 4 ? 16 : 0;
  if (view.byteLength < 16 + count * recordSize + towRecordSize) return false;
  const positions = new Float32Array(count * 2);
  const statuses = new Uint8Array(count);
  const stages = new Uint8Array(count);
  const palletIds = new Uint16Array(count);
  const taskIds = new Uint32Array(count);
  const stationPositions = new Int16Array(count * 2);
  const reloadPositions = new Int16Array(count * 2);
  const palletItems = new Uint8Array(count);
  const recoveryStates = new Uint8Array(count);
  const palletPositions = new Int16Array(count * 2);
  taskIds.fill(0xffffffff);
  stationPositions.fill(-1);
  reloadPositions.fill(-1);
  palletItems.fill(PALLET_CAPACITY);
  palletPositions.fill(-1);
  for (let i = 0; i < count; i++) {
    const offset = 16 + i * recordSize;
    const id = view.getUint32(offset, true);
    if (id >= count) continue;
    positions[id * 2] = view.getFloat32(offset + 4, true);
    positions[id * 2 + 1] = view.getFloat32(offset + 8, true);
    statuses[id] = view.getUint8(offset + 12);
    const encodedStage = view.getUint8(offset + 13);
    stages[id] = protocol < 3 && encodedStage === 2 ? 3 : encodedStage;
    palletIds[id] = view.getUint16(offset + 14, true);
    if (protocol >= 2) {
      taskIds[id] = view.getUint32(offset + 16, true);
      stationPositions[id * 2] = view.getInt16(offset + 20, true);
      stationPositions[id * 2 + 1] = view.getInt16(offset + 22, true);
    }
    if (protocol >= 3) {
      reloadPositions[id * 2] = view.getInt16(offset + 24, true);
      reloadPositions[id * 2 + 1] = view.getInt16(offset + 26, true);
      palletItems[id] = Math.min(PALLET_CAPACITY, view.getUint8(offset + 28));
      const palletId = palletIds[id];
      if (palletId < palletInventory.length && palletInventory[palletId] !== palletItems[id]) {
        palletInventory[palletId] = palletItems[id];
        palletInventoryRevision += 1;
      }
    }
    if (protocol >= 4) {
      recoveryStates[id] = view.getUint8(offset + 30);
      palletPositions[id * 2] = view.getInt16(offset + 32, true);
      palletPositions[id * 2 + 1] = view.getInt16(offset + 34, true);
    }
    const enteringUnloadingBay = stages[id] >= 2
      && Math.round(positions[id * 2]) === stationPositions[id * 2]
      && (statuses[id] & 4) !== 0
      && (statuses[id] & 1) === 0;
    setAgentColor(
      id,
      enteringUnloadingBay ? statuses[id] & ~4 : statuses[id],
      recoveryStates[id],
    );
  }
  let tow: TowFrame = {
    x: TOW_DEPOT_X,
    z: TOW_DEPOT_Z,
    state: 0,
    targetAgent: 0xffff,
  };
  if (protocol >= 4) {
    const towOffset = 16 + count * recordSize;
    tow = {
      x: view.getFloat32(towOffset, true),
      z: view.getFloat32(towOffset + 4, true),
      state: view.getUint8(towOffset + 8),
      targetAgent: view.getUint16(towOffset + 10, true),
    };
  }
  if (tow.state === 4
      && (priorFrame?.tow.state !== 4 || priorFrame.tow.targetAgent !== tow.targetAgent)) {
    towLoadingStartedStep = step;
  }
  if (count !== agentCount) setAgentCount(count);
  const receivedAt = performance.now();
  if (priorFrame) {
    for (let id = 0; id < count && id < priorFrame.stages.length; id++) {
      const stats = agentStats[id];
      const dx = Math.abs(positions[id * 2] - priorFrame.positions[id * 2]);
      const dz = Math.abs(positions[id * 2 + 1] - priorFrame.positions[id * 2 + 1]);
      const distance = dx + dz;
      if (distance > 0) {
        stats.distance += distance;
        stats.moveTicks += 1;
      } else {
        stats.waitTicks += 1;
      }
      const enteredPostUnloadStage = priorFrame.stages[id] === 1 && stages[id] >= 2;
      const enteredPickupStage = priorFrame.stages[id] === 0 && stages[id] === 1
        && priorFrame.taskIds[id] === taskIds[id];
      const recoveredPallet = priorFrame.recoveryStates[id] === 4
        && recoveryStates[id] === 0
        && (statuses[id] & 2) !== 0;
      if (taskIds[id] !== priorFrame.taskIds[id]) {
        if (priorFrame.taskIds[id] !== 0xffffffff) stats.completedTasks += 1;
      }
      const palletId = palletIds[id];
      const x = Math.round(positions[id * 2]);
      const stationZ = Math.round(positions[id * 2 + 1]);
      if (ORDERS_MODE) {
        if (enteredPostUnloadStage) stats.handoffs += 1;
        continue;
      }
      if ((enteredPickupStage || recoveredPallet) && palletId < palletCells.length) {
        pendingPalletMotions[id] = { kind: 'pickup', taskId: taskIds[id], palletId };
      }
      const pallet = palletId < palletCells.length ? palletCells[palletId] : null;
      const arrivedAtReturn = !ORDERS_MODE && stages[id] === 3
        && pallet !== null
        && x === pallet.x
        && stationZ === pallet.z
        && (priorFrame.positions[id * 2] !== positions[id * 2]
          || priorFrame.positions[id * 2 + 1] !== positions[id * 2 + 1]);
      if (arrivedAtReturn) {
        pendingPalletMotions[id] = { kind: 'drop', taskId: taskIds[id], palletId };
      }
      if (!ORDERS_MODE && enteredPostUnloadStage && x === UNLOAD_X && palletId < palletCells.length) {
        pendingHandoffs[id] = {
          taskId: taskIds[id],
          palletId,
          stationZ,
          itemsBefore: Math.min(PALLET_CAPACITY, priorFrame.palletItems[id]),
        };
      }
      const pending = pendingHandoffs[id];
      const waitingAtStation = (statuses[id] & 1) !== 0
        && stages[id] >= 2
        && x === UNLOAD_X
        && priorFrame.positions[id * 2] === positions[id * 2]
        && priorFrame.positions[id * 2 + 1] === positions[id * 2 + 1];
      if (pending && pending.taskId === taskIds[id] && waitingAtStation) {
        unloadingScene.trigger(
          pending.stationZ,
          palletCells[pending.palletId].cargoType,
          Math.max(0, pending.itemsBefore - 1),
          priorFrame.step,
        );
        stats.handoffs += 1;
        setAgentColor(id, statuses[id] | 4);
        pendingHandoffs[id] = null;
      } else if (pending && (pending.taskId !== taskIds[id] || stages[id] < 2 || x !== UNLOAD_X)) {
        pendingHandoffs[id] = null;
      }
      const reloadX = reloadPositions[id * 2];
      const reloadZ = reloadPositions[id * 2 + 1];
      const arrivedAtReload = stages[id] === 2
        && x === reloadX
        && stationZ === reloadZ
        && (priorFrame.positions[id * 2] !== positions[id * 2]
          || priorFrame.positions[id * 2 + 1] !== positions[id * 2 + 1]);
      if (arrivedAtReload) {
        pendingReloads[id] = { taskId: taskIds[id], stationZ: reloadZ };
      }
      const pendingReload = pendingReloads[id];
      const waitingAtReload = (statuses[id] & 1) !== 0
        && stages[id] === 2
        && x === reloadX
        && stationZ === reloadZ
        && priorFrame.positions[id * 2] === positions[id * 2]
        && priorFrame.positions[id * 2 + 1] === positions[id * 2 + 1];
      if (pendingReload && pendingReload.taskId === taskIds[id] && waitingAtReload) {
        reloadingScene.trigger(
          pendingReload.stationZ,
          palletCells[palletId].cargoType,
          priorFrame.step,
        );
        pendingReloads[id] = null;
      } else if (pendingReload
          && (pendingReload.taskId !== taskIds[id] || stages[id] !== 2)) {
        pendingReloads[id] = null;
      }
      const pendingPallet = pendingPalletMotions[id];
      const waitingAtPallet = (statuses[id] & 1) !== 0
        && pallet !== null
        && x === (palletPositions[id * 2] >= 0 ? palletPositions[id * 2] : pallet.x)
        && stationZ === (palletPositions[id * 2 + 1] >= 0
          ? palletPositions[id * 2 + 1]
          : pallet.z);
      if (pendingPallet && pendingPallet.taskId === taskIds[id] && waitingAtPallet) {
        palletMotions[id] = { ...pendingPallet, startedStep: priorFrame.step };
        pendingPalletMotions[id] = null;
      } else if (pendingPallet && pendingPallet.taskId !== taskIds[id]) {
        pendingPalletMotions[id] = null;
      }
      const palletMotion = palletMotions[id];
      if (palletMotion && step - palletMotion.startedStep > PALLET_DWELL_TICKS) {
        palletMotions[id] = null;
      } else if (palletMotion?.kind === 'pickup'
          && taskIds[id] !== palletMotion.taskId) {
        palletMotions[id] = null;
      }
    }
  }
  livePrevious = priorFrame;
  liveCurrent = {
    positions,
    statuses,
    stages,
    palletIds,
    taskIds,
    stationPositions,
    reloadPositions,
    palletItems,
    recoveryStates,
    palletPositions,
    tow,
    completedTasks,
    step,
    receivedAt,
  };
  robotMesh.thinInstanceBufferUpdated('color');
  syncManualControl();
  renderAgentPanel();
  renderTelemetry();
  return true;
}

function createAgentStats(): AgentStats {
  return {
    distance: 0,
    moveTicks: 0,
    waitTicks: 0,
    handoffs: 0,
    completedTasks: 0,
  };
}

function resetAgentStats(): void {
  for (let i = 0; i < agentStats.length; i++) agentStats[i] = createAgentStats();
  renderAgentPanel();
}

function selectAgent(agent: number): void {
  if (controlledAgentId >= 0 && controlledAgentId !== agent) setControlledAgent(-1);
  const previous = selectedAgentId;
  selectedAgentId = agent;
  if (previous >= 0) setAgentColor(
    previous,
    liveCurrent?.statuses[previous] ?? 0,
    liveCurrent?.recoveryStates[previous] ?? 0,
  );
  setAgentColor(
    agent,
    liveCurrent?.statuses[agent] ?? 0,
    liveCurrent?.recoveryStates[agent] ?? 0,
  );
  robotMesh.thinInstanceBufferUpdated('color');
  selectionHalo.isVisible = true;
  ordersInspector?.select('robot', agent);
  renderAgentPanel();
}

function clearAgentSelection(): void {
  if (controlledAgentId >= 0) setControlledAgent(-1);
  const previous = selectedAgentId;
  selectedAgentId = -1;
  selectionHalo.isVisible = false;
  hideTaskMarkers();
  if (previous >= 0) {
    setAgentColor(
      previous,
      liveCurrent?.statuses[previous] ?? 0,
      liveCurrent?.recoveryStates[previous] ?? 0,
    );
    robotMesh.thinInstanceBufferUpdated('color');
  }
  renderAgentPanel();
}

function setCountMetric(value: Element, count: number | null, label: CountLabel, suffix = ''): void {
  const formatted = count === null ? '—' : formatNumber(count) + suffix;
  if (value.textContent !== formatted) value.textContent = formatted;
  const caption = value.nextElementSibling!;
  const text = countLabel(count ?? 0, label);
  if (caption.textContent !== text) caption.textContent = text;
}

function renderAgentPanel(): void {
  const empty = document.querySelector<HTMLElement>('#agent-empty')!;
  const details = document.querySelector<HTMLElement>('#agent-details')!;
  const clearButton = document.querySelector<HTMLButtonElement>('#clear-selection')!;
  const frame = liveCurrent;
  const selected = !!frame && selectedAgentId >= 0 && selectedAgentId < frame.stages.length;
  if (ORDERS_MODE) {
    document.querySelector<HTMLElement>('.fleet-controls')!.hidden = !selected;
    document.querySelector('#robot-switch-label')!.textContent = selected ? '#' + selectedAgentId : 'Robot';
  }
  if (!selected || !frame) {
    empty.hidden = false;
    details.hidden = true;
    clearButton.hidden = true;
    return;
  }

  empty.hidden = true;
  details.hidden = false;
  clearButton.hidden = false;
  const id = selectedAgentId;
  const nativeStage = Math.min(3, frame.stages[id]);
  const status = frame.statuses[id];
  const palletId = frame.palletIds[id];
  const pallet = palletId < palletCells.length ? palletCells[palletId] : null;
  const stationX = frame.stationPositions[id * 2];
  const stationZ = frame.stationPositions[id * 2 + 1];
  const reloadX = frame.reloadPositions[id * 2];
  const reloadZ = frame.reloadPositions[id * 2 + 1];
  const stats = agentStats[id];
  const waiting = (status & 1) !== 0;
  const loaded = (status & 2) !== 0;
  const transitioned = (status & 4) !== 0;
  const failed = (status & 16) !== 0;
  const recoveryState = frame.recoveryStates[id];
  const operational = isAgentOperational(frame, id);
  const controlling = controlledAgentId === id;
  const controlSuspended = controlling && activeControlledAgentId !== id;
  const controlButton = document.querySelector<HTMLButtonElement>('#control-agent-button')!;
  const pending = ORDERS_MODE && orderStore.robots.get(id)?.failurePending;
  controlButton.disabled = !!pending || !transportReady() || (!controlling && !operational);
  controlButton.setAttribute('aria-pressed', String(controlling));
  controlButton.textContent = tr(controlling ? 'Release control' : 'Take control');
  const controlHint = document.querySelector<HTMLElement>('#agent-control-hint')!;
  controlHint.hidden = !controlling;
  controlHint.textContent = ORDERS_MODE ? 'Move with WASD, the left stick or the D-pad. Esc releases control.' : tr(controlSuspended
    ? 'Manual control will resume after recovery.'
    : 'Move the agent with WASD, the left stick, or the D-pad. Esc returns control to DMM.');
  const agentX = Math.round(frame.positions[id * 2]);
  const agentZ = Math.round(frame.positions[id * 2 + 1]);
  const atUnloadingBay = nativeStage >= 2 && agentX === stationX && agentZ === stationZ;
  const atReloadingBay = nativeStage >= 2 && agentX === reloadX && agentZ === reloadZ;
  const stage = atUnloadingBay ? 1 : atReloadingBay ? 2 : nativeStage;
  const palletMotion = palletMotions[id];
  const loadingOntoTow = recoveryState === 1
    && frame.tow.state === 4
    && frame.tow.targetAgent === id;
  const stateLabel = loadingOntoTow
    ? 'Loading onto tow'
    : recoveryState === 1
    ? 'Waiting for tow'
    : recoveryState === 2
      ? 'Evacuating'
      : recoveryState === 3
        ? 'Under repair'
        : recoveryState === 4
          ? 'Recovering pallet'
    : palletMotion?.kind === 'pickup' && waiting
    ? 'Loading pallet'
    : palletMotion?.kind === 'drop' && waiting
      ? 'Parking pallet'
      : atReloadingBay && waiting
        ? 'Batch loading'
      : transitioned && waiting && atUnloadingBay
        ? 'Handoff'
    : atUnloadingBay && waiting
      ? 'Unloading item'
      : waiting
        ? 'Waiting'
        : loaded
          ? 'Loaded'
          : 'Empty';
  const statePill = document.querySelector<HTMLElement>('#selected-agent-state')!;
  statePill.textContent = tr(stateLabel);
  statePill.className = `state-pill${failed ? ' failed' : recoveryState === 4 ? ' recovery' : loaded ? ' loaded' : ''}${waiting && !failed ? ' waiting' : ''}`;
  const failButton = document.querySelector<HTMLButtonElement>('#fail-agent-button')!;
  failButton.disabled = !!pending || !operational || !transportReady();
  document.querySelector('#fail-agent-label')!.textContent = pending ? 'Failure queued' : tr(!operational
    ? 'Recovery in progress'
    : ORDERS_MODE ? 'Break & tow' : 'Break agent');

  document.querySelector('#selected-agent')!.textContent = fmt('Agent {id}', { id: String(id).padStart(3, '0') });
  document.querySelector('#agent-position')!.textContent = `${agentX}, ${agentZ}`;
  const cargoNames = ['Crate', 'Cartons', 'Drums'];
  const label = !pallet ? '' : ORDERS_MODE
    ? '#' + pallet.id + ' · ' + PRODUCTS[pallet.cargoType].code
    : tr(cargoNames[pallet.cargoType]);
  const physicalPalletX = frame.palletPositions[id * 2];
  const physicalPalletZ = frame.palletPositions[id * 2 + 1];
  const droppedLabel = recoveryState !== 0 && !loaded
      && physicalPalletX >= 0 && physicalPalletZ >= 0
      && pallet !== null
      && (physicalPalletX !== pallet.x || physicalPalletZ !== pallet.z)
    ? fmt(' · at {x}, {z}', { x: physicalPalletX, z: physicalPalletZ })
    : '';
  document.querySelector('#agent-pallet')!.textContent = pallet
    ? `${label} · ${frame.palletItems[id]}/${PALLET_CAPACITY}${droppedLabel}`
    : '—';

  const route = document.querySelector<HTMLOListElement>('#task-route')!;
  const manualGoal = controlling ? getManualTaskGoal(frame, id) : null;
  route.hidden = pallet === null || (controlling && manualGoal === null);
  if (pallet) {
    const reloadRequired = stage === 2 || (status & 8) !== 0
      || (nativeStage <= 1 && frame.palletItems[id] <= 1 && reloadX >= 0 && reloadZ >= 0);
    const coordinates = [[pallet.x, pallet.z], [stationX, stationZ], [reloadX, reloadZ], returnCell(frame, id, pallet)];
    route.querySelectorAll('li').forEach((row, index) => {
      const current = controlling
        ? index === manualGoal?.stage
        : index === stage && recoveryState === 0 && !failed;
      const [x, z] = manualGoal ? [manualGoal.x, manualGoal.z] : coordinates[index];
      row.hidden = controlling ? !current : index === 2 && !reloadRequired;
      row.classList.toggle('done', index < stage);
      row.setAttribute('aria-current', current ? 'step' : 'false');
      row.querySelector('strong')!.textContent = current && x >= 0 && z >= 0 ? `${x}, ${z}` : '';
    });
  }

  setCountMetric(document.querySelector('#agent-distance')!, Math.round(stats.distance), 'cellsTravelled');
  setCountMetric(document.querySelector('#agent-waits')!, stats.waitTicks, 'waitTicks');
  setCountMetric(document.querySelector('#agent-handoffs')!, stats.handoffs, 'unloads');
  setCountMetric(document.querySelector('#agent-completed')!, stats.completedTasks, 'tasksDone');
}

let currentConnection = { state: 'connecting', label: 'Demo source', values: {} as Record<string, string | number> };
function setConnection(state: string, label: string, values: Record<string, string | number> = {}): void {
  currentConnection = { state, label, values };
  const connection = document.querySelector<HTMLElement>('.connection')!;
  connection.dataset.state = state;
  const description = fmt(label, values);
  connection.title = description;
  document.querySelector('#source-label')!.textContent = description;
}

function setRuntimeConnection(): void {
  const desired = selectedModel();
  if (browserWorker && desired !== runtimeModel) {
    setConnection('planning', 'Preparing the model…');
    return;
  }
  const adapter = runtimeAdapter ? `, ${runtimeAdapter}` : '';
  const backendLabel = runtimeBackend === 'WEBGPU' ? 'WebGPU' : runtimeBackend === 'SIMULATOR' ? 'simulator' : runtimeBackend;
  if (ORDERS_MODE) setConnection('live', '{model} on {backend}{adapter}', { model: runtimeModel.toUpperCase(), backend: tr(backendLabel), adapter });
  else setConnection('live', 'DMM-0.8M on {backend}{adapter}', { backend: tr(backendLabel), adapter });
}

window.addEventListener('demo:modelchange', () => {
  sendControl('model', { model: selectedModel() });
  setRuntimeConnection();
});

function syncRuntimeActivity(): void {
  if (browserWorker) {
    sendControl('activity', { active: warehouseSelected });
  } else if (live) {
    sendControl(warehouseSelected && !paused && !editorActive ? 'run' : 'pause');
  }
}

function syncControllerLight(refresh = false): void {
  if (ORDERS_MODE) return;
  if (warehouseActive && document.hasFocus() && liveCurrent) {
    setControllerLight(liveCurrent.statuses.some((status) => (status & 16) !== 0), refresh);
  }
}

function setAgentCount(count: number): void {
  agentCount = Math.max(1, Math.min(MAX_AGENTS, count));
  if (selectedAgentId >= agentCount) clearAgentSelection();
  setCountMetric(agentsValue, agentCount, 'agents');
  const select = document.querySelector<HTMLSelectElement>('#agent-count')!;
  select.querySelector('option[data-custom-agent-count]')?.remove();
  if (![...select.options].some((option) => Number(option.value) === agentCount)) {
    const option = new Option(String(agentCount), String(agentCount));
    option.dataset.customAgentCount = '';
    select.add(option);
  }
  select.value = String(agentCount);
}

function sendControl(action: string, extra: Record<string, unknown> = {}): void {
  if (ORDERS_MODE) {
    if (!['start', 'activity', 'model', 'load', 'layout', 'settings', 'preset', 'pause', 'run', 'step', 'stop', 'speed',
      'control-agent', 'drive-agent', 'fail', 'order', 'snapshot', 'demand', 'staffing', 'verify', 'trace-export', 'trace-replay', 'trace-live'].includes(action)) return;
    if (action === 'pause' || action === 'run' || action === 'stop') {
      paused = action !== 'run';
      syncPauseButton();
    }
  }
  const message = { ...extra, type: 'control', action };
  if (browserWorker) browserWorker.postMessage(message);
  else if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
}

function setControlledAgent(agent: number): void {
  if (controlledAgentId !== agent) followGamepadAgent = false;
  controlledAgentId = agent;
  syncManualControl(true);
}

function syncManualControl(resetInput = false): void {
  const id = controlledAgentId;
  const available = liveCurrent && isAgentOperational(liveCurrent, id);
  if (ORDERS_MODE && id >= 0 && !available) return setControlledAgent(-1);
  const active = available ? id : -1;
  if (active === activeControlledAgentId && !resetInput) return;
  activeControlledAgentId = active;
  cameraKeys.clear();
  driveKeys.clear();
  gamepadDriveKey = null;
  gamepadDriveArmed = false;
  sentDriveDirection = 0;
  sendControl('control-agent', { agent: active });
}

function clearMovementKeys(): void {
  cameraKeys.clear();
  if (controlledAgentId >= 0) setControlledAgent(controlledAgentId);
}

function sendDriveDirection(): void {
  if (activeControlledAgentId < 0) return;
  let key = gamepadDriveKey;
  for (const heldKey of driveKeys) key = heldKey;
  // Snap camera-relative directions to the four legal moves of the grid.
  const cameraTurn = Math.round(camera.alpha / (Math.PI / 2));
  const direction = key ? gridActionsByTurn[mod(cameraTurn + driveTurnByKey[key], gridActionsByTurn.length)] : 0;
  if (direction === sentDriveDirection) return;
  sentDriveDirection = direction;
  sendControl('drive-agent', { agent: activeControlledAgentId, value: direction });
}

function transportReady(): boolean {
  return browserWorker !== null || socket?.readyState === WebSocket.OPEN;
}

// The simulation's IDs are stable. Never sort active pallets by position or recreate
// IDs after a return. A full snapshot can also arrive with pallets already in transit.
function mirrorOrderPallets(message: SimSnapshot | SimDelta): void {
  if (message.type === 'sim-snapshot') {
    palletCells.length = 0;
    palletInventory = new Uint8Array(message.pallets.length);
  }
  for (const pallet of message.pallets) {
    const cell = pallet.cell >= 0 ? pallet.cell : ordersBridge.store.locations.get(pallet.homeLocationId)!.cell;
    palletCells[pallet.id] = {
      id: pallet.id, x: cell % MAP_WIDTH, z: Math.floor(cell / MAP_WIDTH), cargoType: pallet.product,
    };
    palletInventory[pallet.id] = pallet.remaining;
  }
  if (message.pallets.length) palletInventoryRevision++;
}

function requestOrdersSnapshot(): void { sendControl('snapshot'); }

function handleRuntimeMessage(data: unknown): void {
  if (ORDERS_MODE) {
    if (!data || typeof data !== 'object' || data instanceof ArrayBuffer) return;
    const message = data as { type: string; generation: number; tick: number; message?: string; telemetry?: DashboardTelemetry };
    const { type, generation, tick } = message;
    const { store, journal } = ordersBridge;
    if (generation < store.generation || (generation === store.generation && tick < store.tick)) return;
    if (ordersWorkspace?.panel.reply(message)) {
      if (type === 'demand-applied') ordersWorkspace?.update();
      return;
    }
    if (ordersWorkspace?.reply(message)) return;
    if (type === 'sim-snapshot' || type === 'sim-delta') {
      const newRun = generation !== store.generation;
      if (!store.apply(data as SimSnapshot | SimDelta, requestOrdersSnapshot)) return;
      if (newRun && store.config) {
        const { width, height, floor } = store.config;
        setFloor(floor ? { width, height, floor } : undefined);
      }
      mirrorOrderPallets(data as SimSnapshot | SimDelta);
      ordersSceneHistory.capture(store, type === 'sim-snapshot');
      if (type === 'sim-snapshot') {
        // Never interpolate across a reset or replay service events skipped by a gap.
        livePrevious = liveCurrent = null;
        resetServiceAnimations();
        resetAgentStats();
        if (newRun) {
          journal.length = 0;
          ordersWorkspace?.closeObjectPopup();
          clearAgentSelection();
        }
        hiddenPalletKey = '';
      }
      document.querySelector('#ops-tick')!.textContent = 'Tick ' + formatNumber(store.tick);
      ordersWorkspace?.panel.update(newRun);
      ordersInspector?.update(newRun);
      renderClearingOverlay();
      if (newRun) ordersWorkspace?.update(true);
      else if (store.config?.denseStorage) ordersWorkspace?.denseUpdate();
      return;
    }
    if (type === 'boxes') {
      const boxes = data as { beltTick: number; boxes: SimStore['beltBoxes'] };
      store.setBeltBoxes(generation, tick, boxes.beltTick, boxes.boxes, requestOrdersSnapshot);
      return;
    }
    if (type === 'sim-journal' || type === 'command-results') {
      if (!store.matches(generation, tick, requestOrdersSnapshot)) return;
      journal.push(data);
      if (journal.length > 50) journal.shift();
      return;
    }
    if (type === 'metrics') {
      if (!store.matches(generation, tick, requestOrdersSnapshot)) return;
      if (message.telemetry) store.telemetry = message.telemetry;
      ordersWorkspace?.update();
      ordersInspector?.update();
    }
    if (type === 'orders-frame') {
      if (!store.matches(generation, tick, requestOrdersSnapshot) || liveCurrent?.step === tick) return;
      const { frame } = data as { frame: ArrayBuffer };
      if (!(frame instanceof ArrayBuffer) || frame.byteLength < 16 || new DataView(frame).getUint32(8, true) !== tick) return;
      data = frame;
    }
  }
  if (data instanceof ArrayBuffer) {
    if (!parseFrame(data)) return;
    syncControllerLight();
    live = true;
    warehouseStartup.finish();
    setRuntimeConnection();
    return;
  }
  const message = typeof data === 'string' ? JSON.parse(data) : data as Record<string, any>;
  if (message.type === 'initialization') {
    const { task, detail, done, values } = message as StartupUpdate;
    warehouseStartup.update(task, detail, done, values);
  } else if (message.type === 'hello') {
    warehouseStartup.update('engine', 'Ready', true);
    warehouseStartup.update('warehouse', 'Waiting for the first simulation frame…');
    runtimeBackend = String(message.backend ?? (message.browserRuntime ? 'WASM' : 'SIMULATOR'));
    runtimeAdapter = String(message.backendAdapter ?? '');
    if (isPolicyModel(message.model)) runtimeModel = message.model;
    // A worker can boot after the last model-change event. Reconcile its
    // effective model with the persisted UI choice as soon as it announces
    // itself instead of waiting for another manual selection.
    if (browserWorker && runtimeModel !== selectedModel()) {
      sendControl('model', { model: selectedModel() });
      setRuntimeConnection();
    }
    if (!ORDERS_MODE && Array.isArray(message.layout?.pallets)) {
      replacePalletCells(message.layout.pallets.map((pallet: { x: number; y: number; cargoType?: number }) => {
        const cargoType = Number(pallet.cargoType);
        return {
          x: Number(pallet.x),
          z: Number(pallet.y),
          cargoType: Number.isFinite(cargoType) ? cargoType : undefined,
        };
      }));
    }
    live = true;
    if (!ORDERS_MODE) paused = false;
    syncPauseButton();
    liveTickRate = Number(message.tickRate) || 5;
    setInferenceTiming(message.inferenceMs);
    setAgentCount(Number(message.agents));
    sendControl('speed', { value: speed });
    setRuntimeConnection();
    syncRuntimeActivity();
  } else if (message.type === 'model' && isPolicyModel(message.model)) {
    runtimeModel = message.model;
    runtimeBackend = String(message.backend);
    runtimeAdapter = String(message.backendAdapter);
    setInferenceTiming(null);
    setRuntimeConnection();
  } else if (message.type === 'model-error') {
    if (selectedModel() === message.model) chooseModel(runtimeModel);
    console.error(message.message);
  } else if (message.type === 'layout-applied') {
    closeLayoutEditor(false, ORDERS_MODE);
  } else if (message.type === 'layout-error') {
    warehouseStartup.finish();
    editorAwaitingApply = false;
    setEditorMessage(String(message.message ?? 'The layout could not be applied.'), true);
    updateEditorPanel();
  } else if (message.type === 'status' && message.state === 'planning') {
    if (USE_SERVER_RUNTIME && liveCurrent) {
      warehouseStartup.begin(['engine', 'warehouse'], 'Loading the model and starting the simulator…');
    } else if (message.loadingModel === true) {
      warehouseStartup.begin(['model', 'warehouse'], 'Preparing the model…');
    } else if (message.loadingModel === false) {
      warehouseStartup.begin(['warehouse'], 'Preparing the map, agents, and tasks…');
    }
    livePrevious = null;
    liveCurrent = null;
    hideAgents();
    setInferenceTiming(null);
    renderTelemetry();
    resetServiceAnimations();
    resetPalletInventory();
    resetAgentStats();
    clearAgentSelection();
    setConnection('planning', 'Planning {count}', { count: Number(message.agents) });
  } else if (ORDERS_MODE && message.type === 'status' && message.state === 'running') {
    paused = false;
    syncPauseButton();
  } else if (message.type === 'status' && message.state === 'stopped') {
    if (ORDERS_MODE && !paused) return; // A run command may already be on its way.
    paused = true;
    setInferenceTiming(null);
    syncPauseButton();
    setConnection('stopped', 'Simulation stopped');
  } else if (message.type === 'metrics') {
    setInferenceTiming(message.inferenceMs);
    if (ORDERS_MODE && message.stats) ordersBridge.store.stats = message.stats as SimStore['stats'];
    runtimeBackend = String(message.backend ?? runtimeBackend);
    runtimeAdapter = String(message.backendAdapter ?? runtimeAdapter);
  } else if (message.type === 'error') {
    warehouseStartup.fail(String(message.message ?? 'Runtime error'));
    setConnection('error', 'Error: {message}', { message: String(message.message ?? 'runtime') });
    console.error(message.message);
  }
}

function connectServer(): void {
  warehouseStartup.begin(['connection', 'engine', 'warehouse'], 'Connecting to the local simulator…');
  setConnection('connecting', 'Connecting to local server');
  const ws = new WebSocket(WS_URL);
  ws.binaryType = 'arraybuffer';
  socket = ws;
  ws.addEventListener('open', () => {
    warehouseStartup.update('connection', 'Ready', true);
    warehouseStartup.update('engine', 'Loading the model and starting the simulator…');
    setConnection('planning', 'Planning lifelong run');
  });
  ws.addEventListener('message', (event) => handleRuntimeMessage(event.data));
  ws.addEventListener('close', () => {
    if (socket !== ws) return;
    live = false;
    livePrevious = null;
    liveCurrent = null;
    hideAgents();
    setInferenceTiming(null);
    renderTelemetry();
    resetServiceAnimations();
    resetPalletInventory();
    resetAgentStats();
    clearAgentSelection();
    warehouseStartup.begin(['connection', 'engine', 'warehouse'], 'Waiting to reconnect to the local simulator…');
    setConnection('fallback', 'Demo reconnecting');
    window.setTimeout(connectServer, 2000);
  });
  ws.addEventListener('error', () => ws.close());
}

function connect(): void {
  if (USE_SERVER_RUNTIME) {
    connectServer();
    return;
  }
  warehouseStartup.begin(['core', 'model', 'warehouse'], 'Starting the browser worker…');
  setConnection('connecting', 'Preparing the model…');
  try {
    const worker = ORDERS_MODE ? new OrdersRuntimeWorker() : new BrowserRuntimeWorker();
    browserWorker = worker;
    ordersBridge.send = sendControl;
    syncRuntimeActivity();
    worker.addEventListener('message', (event) => handleRuntimeMessage(event.data));
    worker.addEventListener('error', (event) => {
      handleRuntimeMessage({ type: 'error', message: event.message || 'Runtime error' });
    });
    sendControl('start', { model: selectedModel() });
  } catch (error) {
    handleRuntimeMessage({ type: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}

function smoothstep(t: number): number {
  const clamped = Math.max(0, Math.min(1, t));
  return clamped * clamped * (3 - 2 * clamped);
}

function mod(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor;
}

function updateCameraMovement(dt: number, x: number, y: number): void {
  if (cameraKeys.size > 0) {
    x = Number(cameraKeys.has('d')) - Number(cameraKeys.has('a'));
    y = Number(cameraKeys.has('s')) - Number(cameraKeys.has('w'));
  }
  if (x === 0 && y === 0) return;
  const forwardX = -Math.cos(camera.alpha);
  const forwardZ = -Math.sin(camera.alpha);
  const movementSpeed = Math.max(2.5, camera.radius * 0.18);
  const distance = movementSpeed * dt / Math.max(1, Math.hypot(x, y));
  const margin = CELL_SIZE * 3;
  const maxX = MAP_WIDTH * CELL_SIZE / 2 + margin;
  const maxZ = MAP_DEPTH * CELL_SIZE / 2 + margin;
  camera.target.x = Math.max(-maxX, Math.min(maxX, camera.target.x + (x * forwardZ - y * forwardX) * distance));
  camera.target.z = Math.max(-maxZ, Math.min(maxZ, camera.target.z + (-x * forwardX - y * forwardZ) * distance));
}

function updateControls(dt: number): Gamepad | null {
  const pad = getActiveGamepad();
  const index = pad?.index ?? -1;
  if (gamepadIndex !== index) {
    // Clear a queued stick command when the controller disconnects.
    if (gamepadDriveKey && controlledAgentId >= 0 && driveKeys.size === 0) {
      setControlledAgent(controlledAgentId);
    }
    gamepadIndex = index;
    gamepadButtonState = null;
    agentCycleHold = null;
    editorCountRepeat.nextAt = null;
    warehouseSpeedRepeat.nextAt = null;
    gamepadDriveKey = null;
    gamepadDriveArmed = false;
    gamepadDpadSuppressed = false;
  }

  let panX = 0;
  let panY = 0;
  if (pad) {
    const adjustingSpeed = !editorActive && gamepadSpeedModifier(pad);
    if (adjustingSpeed) gamepadDpadSuppressed = true;
    else if (!pad.buttons[12]?.pressed && !pad.buttons[13]?.pressed) gamepadDpadSuppressed = false;
    if (!editorActive) {
      const [orbitX, orbitY] = cameraStick(pad.axes[2] ?? 0, pad.axes[3] ?? 0);
      camera.alpha -= orbitX * 1.8 * dt;
      camera.beta = Math.max(0.28, Math.min(1.38, camera.beta - orbitY * 1.2 * dt));
    }
    const zoom = (pad.buttons[7]?.value ?? 0) - (pad.buttons[6]?.value ?? 0);
    if (!adjustingSpeed && Math.abs(zoom) > 0.05) {
      const radius = camera.radius * Math.exp(-zoom * 1.6 * dt);
      camera.radius = Math.max(editorActive ? 38 : 12, Math.min(camera.upperRadiusLimit!, radius));
    }
    if (controlledAgentId < 0) {
      [panX, panY] = cameraStick(pad.axes[0] ?? 0, pad.axes[1] ?? 0);
      if (editorActive && (panX !== 0 || panY !== 0)) gamepadEditorAiming = true;
    } else if (activeControlledAgentId >= 0) {
      const key = gamepadMoveKey(pad, gamepadDriveKey, !gamepadDpadSuppressed);
      // Require a neutral position after taking control or returning to the tab.
      if (key === null) gamepadDriveArmed = true;
      gamepadDriveKey = !paused && gamepadDriveArmed ? key : null;
    }
  }
  updateCameraMovement(dt, panX, panY);
  sendDriveDirection();
  return pad;
}

function centerCameraOnAgent(agent: number): void {
  camera.target.x = matrices[agent * 16 + 12];
  camera.target.z = matrices[agent * 16 + 14];
}

function cycleAgent(direction: number): void {
  const count = liveCurrent?.statuses.length ?? 0;
  if (count === 0) return;
  const agent = selectedAgentId < 0
    ? (direction > 0 ? 0 : count - 1)
    : mod(selectedAgentId + direction, count);
  selectAgent(agent);
  centerCameraOnAgent(agent);
}

function updateGamepadAgentCycle(pressed: number, justPressed: number): void {
  const shoulder = pressed & (GamepadButton.l1 | GamepadButton.r1);
  if (shoulder !== GamepadButton.l1 && shoulder !== GamepadButton.r1) {
    agentCycleHold = null;
    return;
  }
  const direction = shoulder === GamepadButton.l1 ? -1 : 1;
  const now = performance.now();
  if (justPressed & shoulder) {
    cycleAgent(direction);
    const firstRepeatAt = now + AGENT_CYCLE_DELAY_MS;
    agentCycleHold = { direction, firstRepeatAt, nextAt: firstRepeatAt };
  } else if (agentCycleHold?.direction === direction && now >= agentCycleHold.nextAt) {
    cycleAgent(direction);
    const acceleration = Math.min(1, (now - agentCycleHold.firstRepeatAt) / AGENT_CYCLE_ACCELERATION_MS);
    const interval = AGENT_CYCLE_SLOW_MS + (AGENT_CYCLE_FAST_MS - AGENT_CYCLE_SLOW_MS) * acceleration;
    agentCycleHold.nextAt = now + interval;
  }
}

function repeatingArrowButtons(arrows: number, justPressed: number, repeat: ArrowRepeat): number {
  if (arrows === 0) {
    repeat.nextAt = null;
    return 0;
  }
  const tapped = justPressed & arrows;
  const now = performance.now();
  if (!tapped && (repeat.nextAt === null || now < repeat.nextAt)) return 0;

  repeat.nextAt = now + (tapped ? ARROW_REPEAT_DELAY_MS : ARROW_REPEAT_INTERVAL_MS);
  return tapped || arrows;
}

function updateEditorCountFromGamepad(pressed: number, justPressed: number): void {
  const buttons = repeatingArrowButtons(pressed & EDITOR_COUNT_ARROWS, justPressed, editorCountRepeat);
  if (buttons === 0) return;
  const countDelta = Number(!!(buttons & GamepadButton.up)) - Number(!!(buttons & GamepadButton.down))
    + 10 * (Number(!!(buttons & GamepadButton.right)) - Number(!!(buttons & GamepadButton.left)));
  setEditorAgentCount(editorAgentCount + countDelta);
}

function updateGamepadActions(pad: Gamepad | null): void {
  const editing = pad !== null && editorActive;
  const canAdjustSpeed = pad !== null && !editing && (controlledAgentId < 0 || gamepadSpeedModifier(pad));
  if (!editing || editorAwaitingApply) editorCountRepeat.nextAt = null;
  if (!canAdjustSpeed) warehouseSpeedRepeat.nextAt = null;
  updateGamepadDiagram(pad, editorActive, controlledAgentId >= 0);
  if (gamepadReticle.hidden === editing) gamepadReticle.hidden = !editing;
  const aimedCell = editing ? pickEditorCell(gamepadReticle.offsetLeft, gamepadReticle.offsetTop) : null;
  gamepadReticle.toggleAttribute('data-target', aimedCell !== null);
  if (!pad) {
    if (gamepadEditorAiming) updateEditorCursor(null);
    gamepadEditorAiming = false;
    return;
  }
  if (editing && gamepadEditorAiming) updateEditorCursor(aimedCell);

  const pressed = pressedGamepadButtons(pad);
  const justPressed = gamepadButtonState === null ? 0 : pressed & ~gamepadButtonState;
  gamepadButtonState = pressed;
  if (justPressed & GamepadButton.l3) gamepadHelp.open = !gamepadHelp.open;
  if (editing) {
    agentCycleHold = null;
    if (editorAwaitingApply) return;
    if (ordersEditor && (justPressed & (GamepadButton.l1 | GamepadButton.r1))) {
      ordersEditor.cycle(justPressed & GamepadButton.l1 ? -1 : 1);
    } else if (justPressed & GamepadButton.triangle) cancelLayoutEditor();
    else if (justPressed & GamepadButton.circle) applyLayoutEditor();
    else if (justPressed & GamepadButton.square) undoEditorEdit();
    else if (justPressed & GamepadButton.cross) {
      gamepadEditorAiming = true;
      if (aimedCell) {
        pushEditorHistory();
        setEditorPallet(aimedCell, !editorLayout.has(palletCellKey(aimedCell.x, aimedCell.z)));
      }
    } else updateEditorCountFromGamepad(pressed, justPressed);
    return;
  }

  if (justPressed & GamepadButton.triangle) {
    agentCycleHold = null;
    enterLayoutEditor();
    gamepadEditorAiming = true;
    return;
  }
  if (canAdjustSpeed) {
    const speedButtons = repeatingArrowButtons(pressed & SPEED_ARROWS, justPressed, warehouseSpeedRepeat);
    const speedStep = Number(!!(speedButtons & GamepadButton.up)) - Number(!!(speedButtons & GamepadButton.down));
    if (speedStep !== 0) {
      speedInput.stepUp(speedStep);
      applySimulationSpeed();
      if (justPressed & speedButtons) return;
    }
  }

  if (justPressed & GamepadButton.square) clearInspection();
  else if (justPressed & GamepadButton.circle) toggleManualControl(true);
  else if (justPressed & GamepadButton.touchpad) breakSelectedAgent();
  else if (justPressed & GamepadButton.options) togglePause();
  else if (justPressed & GamepadButton.cross) resetCamera();
  else if (justPressed & GamepadButton.create) stopSimulation();
  else {
    updateGamepadAgentCycle(pressed, justPressed);
    return;
  }
  agentCycleHold = null;
}

const agentsValue = document.querySelector('#agents-value')!;
const completedTasksValue = document.querySelector('#completed-tasks-value')!;
const taskThroughputValue = document.querySelector('#task-throughput-value')!;
const stepValue = document.querySelector('#step-value')!;
const latencyValue = document.querySelector('#latency-value')!;
const loadedValue = document.querySelector('#loaded-value')!;
const recoveryValue = document.querySelector('#recovery-value')!;
const towStatus = document.querySelector<HTMLElement>('#tow-status')!;
const towStatusValue = document.querySelector('#tow-status-value')!;
const towLabels = ['', 'Heading to agent', 'Taking agent to repair', 'Returning to depot', 'Lifting agent'];
let inferenceMs: number | null = null;

function renderInferenceTiming(): void {
  latencyValue.textContent = inferenceMs === null ? '—' : formatFixed(inferenceMs, 1);
}

function setInferenceTiming(value: unknown): void {
  inferenceMs = typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
  renderInferenceTiming();
}

function renderTelemetry(): void {
  const frame = liveCurrent;
  let loaded = 0;
  let inRecovery = 0;
  if (frame) {
    for (const [id, status] of frame.statuses.entries()) {
      if ((status & 2) !== 0) loaded++;
      if ((status & 16) !== 0 || frame.recoveryStates[id] !== 0) inRecovery++;
    }
  }

  // The frame header saturates this counter at the uint16 limit.
  const completed = frame?.completedTasks ?? null;
  const capped = completed === 0xffff;
  setCountMetric(completedTasksValue, completed, 'tasksDone', capped ? '+' : '');
  stepValue.textContent = frame ? formatNumber(frame.step) : '—';
  if (frame && frame.step > 0) {
    const throughput = frame.completedTasks / frame.step;
    taskThroughputValue.textContent = capped
      ? `≥ ${formatFixed(Math.floor(throughput * 1000) / 1000, 3)}`
      : formatFixed(throughput, 3);
  } else {
    taskThroughputValue.textContent = '—';
  }
  loadedValue.textContent = frame ? formatNumber(loaded) : '—';
  recoveryValue.textContent = frame ? formatNumber(inRecovery) : '—';

  const towState = frame?.tow.state ?? 0;
  const failed = frame?.recoveryStates.filter(state => state > 0 && state < 4).length ?? 0;
  towStatus.hidden = towState === 0 && !(ORDERS_MODE && failed);
  const target = frame?.tow.targetAgent ?? 0xffff;
  const action = towState ? tr(towLabels[towState] ?? 'Active') : 'Under repair';
  towStatusValue.textContent = action + (ORDERS_MODE && target !== 0xffff ? ' #' + target : '')
    + (ORDERS_MODE && failed > 1 ? ' (' + failed + ' offline)' : '');
}

function renderWarehouse(): void {
  if (floorEditor?.active()) return;
  const frameStart = ORDERS_MODE ? performance.now() : 0;
  const dt = Math.min(engine.getDeltaTime() / 1000, 0.05);
  const pad = updateControls(dt);
  if (!editorActive) {
    updateLive(performance.now());
    if (followGamepadAgent && controlledAgentId >= 0) centerCameraOnAgent(controlledAgentId);
    updateTaskMarkers(performance.now());
  } else {
    vacantBays?.hide();
    stationCallout?.();
  }
  scene.render();
  if (ORDERS_MODE) ordersWorkspace?.frame(performance.now() - frameStart);
  updateGamepadActions(pad);
}

const pauseButton = document.querySelector<HTMLButtonElement>('#pause-button')!;
const stopButton = document.querySelector<HTMLButtonElement>('#stop-button')!;
const failAgentButton = document.querySelector<HTMLButtonElement>('#fail-agent-button')!;
const controlAgentButton = document.querySelector<HTMLButtonElement>('#control-agent-button')!;
if (ORDERS_MODE) {
  document.querySelector('#app')!.setAttribute('data-orders-mode', '');
  new ResizeObserver(() => {
    engine.resize();
    if (Math.abs(camera.radius - fitted) < 0.01) {
      camera.radius = fitted = overviewRadius();
    }
  }).observe(canvas);
  failAgentButton.disabled = controlAgentButton.disabled = true;
  document.querySelector('#step-button')!.addEventListener('click', () => {
    if (paused && !editorActive) sendControl('step');
  });
  document.querySelector('#robot-prev')!.addEventListener('click', () => cycleAgent(-1));
  document.querySelector('#robot-next')!.addEventListener('click', () => cycleAgent(1));
  document.querySelector('#robot-focus')!.addEventListener('click', () => {
    if (selectedAgentId < 0) return cycleAgent(1);
    inspectRecordedObject('robot', selectedAgentId);
    centerCameraOnAgent(selectedAgentId);
  });
  for (const element of document.querySelectorAll<HTMLElement>('#app [data-classic-only]')) element.hidden = true;
  document.querySelector<HTMLElement>('#orders-agent-guide')!.hidden = false;
  const controls = document.createElement('div');
  controls.className = 'fleet-controls';
  controls.hidden = true;
  controls.append(controlAgentButton, failAgentButton, document.querySelector('#agent-control-hint')!);
  document.querySelector<HTMLElement>('#agent-details')!.append(controls);
  controlAgentButton.hidden = failAgentButton.hidden = false;
  document.querySelector('.orders-workspace .workspace-tabs')!.after(towStatus);
  towStatus.setAttribute('role', 'status');
}
function clearInspection(): void {
  ordersInspector?.clear();
  ordersWorkspace?.closeObjectPopup();
  const agentCard = document.querySelector<HTMLElement>('#object-popup .agent-inspector');
  if (agentCard) agentCard.hidden = false;
  document.querySelector<HTMLElement>('#object-popup')?.removeAttribute('data-kind');
  clearAgentSelection();
}
document.querySelector('#clear-selection')?.addEventListener('click', clearInspection);
document.querySelector('#object-popup-close')?.addEventListener('click', clearInspection);
controlAgentButton.addEventListener('click', () => toggleManualControl(false));

function toggleManualControl(follow: boolean): void {
  if (controlAgentButton.disabled || selectedAgentId < 0 || !liveCurrent) return;
  setControlledAgent(controlledAgentId === selectedAgentId ? -1 : selectedAgentId);
  followGamepadAgent = follow && controlledAgentId >= 0;
  renderAgentPanel();
}

window.addEventListener('focus', () => {
  syncControllerLight(true);
});

function syncPauseButton(): void {
  if (ORDERS_MODE) {
    const step = document.querySelector<HTMLButtonElement>('#step-button')!;
    step.disabled = !paused;
    step.title = paused ? 'Advance one tick' : 'Pause first, then advance one tick';
  }
  document.querySelector('#pause-icon')!.textContent = paused ? '▶' : 'Ⅱ';
  document.querySelector('#pause-label')!.textContent = tr(paused ? 'Run' : 'Pause');
}
function togglePause(): void {
  paused = !paused;
  if (paused) clearMovementKeys();
  syncPauseButton();
  sendControl(paused ? 'pause' : 'run');
}
pauseButton.addEventListener('click', togglePause);

function stopSimulation(): void {
  paused = true;
  if (controlledAgentId >= 0) setControlledAgent(-1);
  syncPauseButton();
  resetServiceAnimations();
  resetAgentStats();
  sendControl('stop');
  setConnection('stopped', 'Simulation stopped');
}
stopButton.addEventListener('click', stopSimulation);

function breakSelectedAgent(): void {
  if (failAgentButton.disabled || selectedAgentId < 0 || !liveCurrent) return;
  if (!isAgentOperational(liveCurrent, selectedAgentId)) return;
  if (controlledAgentId === selectedAgentId) {
    if (ORDERS_MODE) setControlledAgent(-1);
    else clearMovementKeys();
  }
  failAgentButton.disabled = true;
  document.querySelector('#fail-agent-label')!.textContent = tr('Breaking…');
  sendControl('fail', { agent: selectedAgentId });
}
failAgentButton.addEventListener('click', breakSelectedAgent);

document.querySelector<HTMLSelectElement>('#agent-count')!.addEventListener('change', (event) => {
  const count = Number((event.currentTarget as HTMLSelectElement).value);
  if (transportReady()) {
    if (!ORDERS_MODE) paused = false;
    syncPauseButton();
    setConnection('planning', 'Planning {count}', { count });
    sendControl('load', { agents: count });
  } else {
    setAgentCount(count);
  }
});

const speedInput = document.querySelector<HTMLInputElement>('#speed')!;
function applySimulationSpeed(): void {
  if (speed === speedInput.valueAsNumber) return;
  speed = speedInput.valueAsNumber;
  document.querySelector('#speed-value')!.textContent = `${speed.toFixed(2).replace(/0$/, '')}×`;
  sendControl('speed', { value: speed });
}
speedInput.addEventListener('input', applySimulationSpeed);

function fitEditorCamera() {
  camera.radius = fitted = ORDERS_MODE ? overviewRadius() : 72;
  camera.target.set(ORDERS_MODE ? 0 : 3.8, 0, 0);
}
function overviewRadius(): number {
  const aspect = canvas.clientWidth / Math.max(1, canvas.clientHeight);
  return Math.min(140, Math.max(53 * (MAP_DEPTH + 4) / 37, (MAP_WIDTH + 5) * 1.57 / Math.max(.1, aspect) + 6));
}
function resetCamera(): void {
  followGamepadAgent = false;
  camera.alpha = DEFAULT_CAMERA_ALPHA;
  camera.beta = DEFAULT_CAMERA_BETA;
  camera.radius = fitted = ORDERS_MODE ? overviewRadius() : DEFAULT_CAMERA_RADIUS;
  camera.target.set(0, 0, 0);
}
document.querySelector('#reset-camera')!.addEventListener('click', resetCamera);

document.querySelector('#layout-editor-button')!.addEventListener('click', () => {
  if (editorActive) return;
  enterLayoutEditor();
  floorEditor?.open(true);
});

function setEditorAgentCount(count: number): void {
  const nextCount = Math.max(1, Math.min(MAX_AGENTS, count));
  if (nextCount === editorAgentCount) return;
  editorAgentCount = nextCount;
  document.querySelector<HTMLInputElement>('#editor-agent-count')!.value = String(editorAgentCount);
  document.querySelector<HTMLInputElement>('#editor-agent-number')!.value = String(editorAgentCount);
  updateEditorPanel();
}
document.querySelector<HTMLInputElement>('#editor-agent-count')!.addEventListener('input', (event) => {
  setEditorAgentCount((event.currentTarget as HTMLInputElement).valueAsNumber);
});

document.querySelector<HTMLInputElement>('#editor-agent-number')!.addEventListener('input', (event) => {
  const input = event.currentTarget as HTMLInputElement;
  const value = Number(input.value);
  if (input.validity.valid && Number.isInteger(value) && value >= 1 && value <= MAX_AGENTS) {
    editorAgentCount = value;
    document.querySelector<HTMLInputElement>('#editor-agent-count')!.value = String(value);
  }
  updateEditorPanel();
});

function undoEditorEdit(): void {
  const previous = editorHistory.pop();
  if (!previous) return;
  setFloor(previous.floor);
  editorLayout = previous.layout;
  editorDenseStorage = previous.dense;
  ordersEditor?.setDense(editorDenseStorage);
  ordersEditor?.restore(previous.stock);
  if (!ORDERS_MODE) replacePalletCells(palletRecordsFromKeys(editorLayout));
  updateEditorPanel();
}
document.querySelector('#editor-undo')!.addEventListener('click', undoEditorEdit);

document.querySelector('#editor-reset')!.addEventListener('click', () => {
  pushEditorHistory();
  setFloor(originalFloor);
  editorLayout = new Set(editorOriginal);
  editorDenseStorage = editorOriginalDense;
  ordersEditor?.setDense(editorDenseStorage);
  ordersEditor?.reset();
  if (!ORDERS_MODE) replacePalletCells(palletRecordsFromKeys(editorLayout));
  updateEditorPanel();
});

document.querySelector('#editor-clear')!.addEventListener('click', () => {
  pushEditorHistory();
  if (ordersEditor && ordersEditor.tool() !== 'storage') ordersEditor.clearPallets();
  else {
    editorLayout.clear();
    ordersEditor?.setSlots([]);
  }
  if (!ORDERS_MODE) replacePalletCells([]);
  updateEditorPanel();
});

function cancelLayoutEditor(): void {
  if (!editorAwaitingApply) closeLayoutEditor(true, true);
}
document.querySelector('#editor-cancel')!.addEventListener('click', cancelLayoutEditor);

function applyLayoutEditor(): void {
  if (!editorActive || editorAwaitingApply) return;
  const validation = validateEditorLayout();
  if (!validation.valid || !liveCurrent || !transportReady()) {
    setEditorMessage(liveCurrent && transportReady()
      ? validation.message
      : 'The browser runtime is not ready.', true);
    return;
  }
  editorAwaitingApply = true;
  setEditorMessage('Applying the layout and rebuilding the in-browser task queue…');
  updateEditorPanel();
  sendControl('layout', {
    agents: editorAgentCount,
    ...(ORDERS_MODE ? { floorSpec: currentFloor, storageLocations: editorStorage(), initialStock: ordersEditor!.initialStock(), denseStorage: editorDenseStorage }
      : { pallets: palletRecordsFromKeys(editorLayout).map(({ x, z }) => ({ x, y: z })) }),
  });
}
document.querySelector('#editor-apply')!.addEventListener('click', applyLayoutEditor);

window.addEventListener('keydown', (event) => {
  if (!warehouseActive) return;
  if (event.metaKey || event.ctrlKey || event.altKey) {
    clearMovementKeys();
    return;
  }
  if (event.code === 'Escape' && ORDERS_MODE && editorActive) {
    cancelLayoutEditor();
    event.preventDefault();
    return;
  }
  const objectPopup = document.querySelector<HTMLElement>('#object-popup');
  if (event.code === 'Escape' && ORDERS_MODE && objectPopup && !objectPopup.hidden) {
    clearInspection();
    event.preventDefault();
    return;
  }
  const target = event.target as HTMLElement | null;
  if (target?.matches('input:not([type="range"]), select, textarea, [contenteditable="true"]')) return;
  if (event.code === 'Escape' && controlledAgentId >= 0) {
    setControlledAgent(-1);
    renderAgentPanel();
    event.preventDefault();
    return;
  }
  const key = cameraKeyByCode[event.code];
  if (!key) return;
  if (controlledAgentId < 0) cameraKeys.add(key);
  else if (activeControlledAgentId >= 0 && !paused && !event.repeat) {
    driveKeys.add(key);
    sendDriveDirection();
  }
  event.preventDefault();
});

window.addEventListener('keyup', (event) => {
  const key = cameraKeyByCode[event.code];
  if (!key) return;
  cameraKeys.delete(key);
  if (driveKeys.delete(key) && controlledAgentId >= 0) sendDriveDirection();
});

function clearInputOnFocusLoss(): void {
  gamepadButtonState = null;
  agentCycleHold = null;
  editorCountRepeat.nextAt = null;
  warehouseSpeedRepeat.nextAt = null;
  clearMovementKeys();
}
window.addEventListener('blur', clearInputOnFocusLoss);

canvas.addEventListener('wheel', (event) => {
  if (!editorActive) return;
  event.preventDefault();
  camera.radius = Math.max(38, Math.min(camera.upperRadiusLimit!, camera.radius + event.deltaY * 0.018));
}, { passive: false });

window.addEventListener('resize', () => {
  if (warehouseActive) engine.resize();
});
setCountMetric(agentsValue, agentCount, 'agents');
renderTelemetry();
onViewActivityChange('warehouse', (selected) => {
  warehouseSelected = selected;
  syncRuntimeActivity();
}, { includeHidden: true });
onViewActivityChange('warehouse', (active) => {
  warehouseActive = active;
  if (ORDERS_MODE) ordersSceneHistory.snap();
  if (active) {
    engine.resize();
    engine.runRenderLoop(renderWarehouse);
    syncControllerLight(true);
  } else {
    engine.stopRenderLoop(renderWarehouse);
    clearInputOnFocusLoss();
  }
});
connect();

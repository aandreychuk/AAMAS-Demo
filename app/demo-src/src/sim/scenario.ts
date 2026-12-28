import { beltStart, floorWalls, MAX_WIDTH, MAX_HEIGHT, type FloorPlan } from './floor.ts';
import { DEFAULT_BELT_PITCH, DEFAULT_BELT_SPEED, warehouseBeltEnd } from './belt.ts';
import { DEFAULT_PRODUCT_COUNT, validateProductCount } from './catalog.ts';
import { mulberry32, shuffled } from './rng.ts';
import { DEFAULT_POPULARITY_WINDOW_TICKS } from './parking.ts';
import { DEFAULT_TRIP_POLICY, type Cell, type SimConfig, type TripPolicy } from './types.ts';

export type LayoutServiceCell = { id?: number; x: number; y: number; accessSide?: string };
export type LayoutPallet = { id: number; x: number; y: number; cargoType?: number };
export type WarehouseLayout = {
  schema?: string;
  floor?: FloorPlan;
  width: number;
  height: number;
  palletCapacity?: number;
  /** Legacy layouts mark the potential positions using pallets; occupancy is a separate layer. */
  storageLocations?: readonly { x: number; y: number }[];
  pallets?: LayoutPallet[];
  stations: LayoutServiceCell[];
  reloadStations: LayoutServiceCell[];
  repairStation: LayoutServiceCell;
  towDepot: LayoutServiceCell;
};

/** One explicit pick tick and at least one held/place tick. */
export const MIN_PICK_TICKS = 2;
export const MAX_PICK_TICKS = 100;
export const DEFAULT_PICK_TICKS = 5;

export function validatePickTicks(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_PICK_TICKS || value > MAX_PICK_TICKS) {
    throw new RangeError('pickTicks must be an integer from ' + MIN_PICK_TICKS + ' to ' + MAX_PICK_TICKS);
  }
  return value;
}

/** Start parameters from the plan; calibrate by observation. */
export const DEFAULT_SIM_SETTINGS = {
  seed: 1,
  productCount: DEFAULT_PRODUCT_COUNT,
  denseStorage: false,
  clearingPolicy: 'auto',
  fillRatio: 0.85,
  storagePolicy: 'original',
  popularityWindowTicks: DEFAULT_POPULARITY_WINDOW_TICKS,
  maxTripsPerStation: 1,
  orderStrategy: 'fifo',
  palletStrategy: 'greedy',
  dispatchStrategy: 'greedy',
  tripPolicy: DEFAULT_TRIP_POLICY as TripPolicy,
  stageNextPallet: false,
  demandPreset: 'uniform',
  demandWeights: [] as number[],
  demandSwitchTick: 1000,
  orderRate: 0,
  orderMinLines: 2,
  orderMaxLines: 5,
  orderMaxUnits: 18,
  orderLineMaxUnits: 4,
  setupTicks: 2,
  pickTicks: DEFAULT_PICK_TICKS,
  grabTicks: 2,
  parkTicks: 2,
  unloadDwellTicks: 5,
  reloadDwellTicks: 5,
  boxFeedTicks: 3,
  boxReleaseTicks: 3,
  boxChangeTicks: 3,
  beltSpeed: DEFAULT_BELT_SPEED,
  beltPitch: DEFAULT_BELT_PITCH,
} as const;

export type SimSettings = Partial<Pick<SimConfig, keyof typeof DEFAULT_SIM_SETTINGS | 'walls' | 'initialPallets' | 'inputTrace' | 'flow' | 'staffing' | 'inbound'>>;

/** Same wall rule as the classic worker: side walls plus service end caps. */
export function warehouseWalls(width: number, height: number): Set<Cell> {
  const walls = new Set<Cell>();
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const sideWall = x < 2 || x >= width - 2;
      const serviceEndCap = (y === 0 || y === height - 1) && x >= width - 4;
      if (sideWall || serviceEndCap) walls.add(y * width + x);
    }
  }
  return walls;
}

/** Read station coordinates and their entry/exit edges once for both warehouse modes. */
export function warehouseServices(layout: WarehouseLayout) {
  const { width, height } = layout;
  const toCell = (point: { x: number; y: number }): Cell => {
    if (!point) throw new RangeError('Missing warehouse coordinates.');
    const { x, y } = point;
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || y >= height) {
      throw new RangeError('Invalid warehouse coordinates (' + x + ', ' + y + ').');
    }
    return y * width + x;
  };
  const serviceApproaches = new Map<Cell, Cell>();
  const service = (entry: LayoutServiceCell): Cell => {
    const cell = toCell(entry);
    if (entry.accessSide !== undefined) {
      const { x, y, accessSide } = entry;
      const dx = accessSide === 'west' ? -1 : accessSide === 'east' ? 1 : 0;
      const dy = accessSide === 'north' ? -1 : accessSide === 'south' ? 1 : 0;
      if (!dx && !dy) throw new RangeError('Invalid access side at (' + x + ', ' + y + ').');
      serviceApproaches.set(cell, toCell({ x: x + dx, y: y + dy }));
    }
    return cell;
  };
  return { stationCells: layout.stations.map(service), reloadCells: layout.reloadStations.map(service),
    repairCell: service(layout.repairStation), towDepot: service(layout.towDepot), serviceApproaches, toCell };
}

/** Build a simulator config from the lifelong layout and explicit robot starts. */
export function warehouseConfig(layout: WarehouseLayout, robotStarts: readonly Cell[], settings: SimSettings = {}): SimConfig {
  const s = { ...DEFAULT_SIM_SETTINGS, ...settings };
  const { width, height } = layout;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1
    || width > (layout.floor ? MAX_WIDTH : 44) || height > (layout.floor ? MAX_HEIGHT : 33) || (layout.schema === 'mapf-lifelong-layout/v3' && (width !== 44 || height !== 33))) {
    throw new RangeError('Invalid warehouse dimensions.');
  }
  const slots = layout.storageLocations ?? layout.pallets;
  if (!Array.isArray(slots)) throw new RangeError('Expected a list of storage cells.');
  const { toCell, ...services } = warehouseServices(layout);
  const beltStartZ = beltStart(layout.floor);
  const beltEndZ = warehouseBeltEnd(height, s.beltSpeed);
  return {
    width: layout.width,
    height: layout.height,
    ...(layout.floor && { floor: layout.floor }),
    walls: settings.walls ?? (layout.floor ? floorWalls({ width, height, floor: layout.floor }) : warehouseWalls(width, height)),
    storageCells: slots.map(toCell),
    ...services,
    robotStarts,
    initialPallets: settings.initialPallets,
    seed: s.seed,
    denseStorage: s.denseStorage,
    clearingPolicy: s.clearingPolicy,
    productCount: validateProductCount(s.productCount === undefined ? DEFAULT_PRODUCT_COUNT : s.productCount),
    palletCapacity: layout.palletCapacity ?? 12,
    boxCapacity: 18,
    fillRatio: s.fillRatio,
    storagePolicy: s.storagePolicy,
    popularityWindowTicks: s.popularityWindowTicks,
    maxTripsPerStation: s.maxTripsPerStation,
    orderStrategy: s.orderStrategy,
    palletStrategy: s.palletStrategy,
    dispatchStrategy: s.dispatchStrategy,
    tripPolicy: s.tripPolicy,
    stageNextPallet: s.stageNextPallet,
    demandPreset: s.demandPreset,
    demandWeights: s.demandWeights,
    demandSwitchTick: s.demandSwitchTick,
    flow: s.flow,
    staffing: s.staffing,
    inbound: s.inbound,
    inputTrace: s.inputTrace,
    orderRate: s.orderRate,
    orderMinLines: s.orderMinLines,
    orderMaxLines: s.orderMaxLines,
    orderMaxUnits: s.orderMaxUnits,
    orderLineMaxUnits: s.orderLineMaxUnits,
    setupTicks: s.setupTicks,
    pickTicks: validatePickTicks(s.pickTicks),
    grabTicks: s.grabTicks,
    parkTicks: s.parkTicks,
    unloadDwellTicks: s.unloadDwellTicks,
    reloadDwellTicks: s.reloadDwellTicks,
    boxFeedTicks: s.boxFeedTicks,
    boxReleaseTicks: s.boxReleaseTicks,
    boxChangeTicks: s.boxChangeTicks,
    beltSpeed: s.beltSpeed,
    beltPitch: s.beltPitch,
    beltStartZ,
    beltEndZ,
  };
}

/** Parse the `.scen` start list used by the classic demo (x = column 4, y = column 5). */
export function parseScenarioStarts(text: string, width: number): Cell[] {
  return text.trim().split(/\r?\n/).slice(1).map((line) => {
    const fields = line.split('\t');
    const x = Number(fields[4]), y = Number(fields[5]);
    if (Number(fields[2]) !== width || !fields[4]?.trim() || !fields[5]?.trim()
      || !Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x >= width || y < 0 || !(y < Number(fields[3]))) {
      throw new RangeError('Invalid robot start (' + x + ', ' + y + ').');
    }
    return y * width + x;
  });
}

/** The worker and editor must use the same starts, including the fallback for large batches. */
export function warehouseStarts(layout: WarehouseLayout, starts: readonly Cell[], count: number): Cell[] {
  if (!Number.isInteger(count) || count < 1 || count > 1000) throw new RangeError('Choose 1–1000 agents.');
  if (layout.floor) {
    const { width, height, floor } = layout;
    const walls = floorWalls({ width, height, floor });
    const { stationCells, reloadCells, towDepot, repairCell } = warehouseServices(layout);
    const reserved = new Set([...stationCells, ...reloadCells, towDepot, repairCell]);
    const cells = Array.from({ length: width * height }, (_, i) => i).filter(c => !walls.has(c) && !reserved.has(c));
    if (count > cells.length) throw new RangeError('This floor has room for at most ' + cells.length + ' robots.');
    return shuffled(cells, mulberry32(800_000)).slice(0, count);
  }
  if (starts.length >= count) return starts.slice(0, count);
  const services = new Set([...layout.stations, ...layout.reloadStations, layout.towDepot, layout.repairStation]
    .map(({ x, y }) => y * layout.width + x));
  const pool: number[] = [];
  for (let y = 1; y < layout.height - 1; y++) {
    for (let x = 3; x < layout.width - 3; x++) {
      const cell = y * layout.width + x;
      if (!services.has(cell)) pool.push(cell);
    }
  }
  if (count > pool.length) throw new RangeError('Insufficient robot starts.');
  return shuffled(pool, mulberry32(800_000)).slice(0, count);
}

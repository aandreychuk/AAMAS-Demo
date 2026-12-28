import type { ProductIndex } from './catalog.ts';

/** Flat cell index: y * width + x. The simulator never derives identity from coordinates. */
export type Cell = number;

export type PalletState = 'stranded' | 'parked' | 'carried' | 'reloading';

export type OrderState = 'queued' | 'assigned' | 'assembling' | 'assembled' | 'onBelt' | 'shipped' | 'rejected';

export type WaitReason =
  | 'none'
  | 'noStation'
  | 'noStock'
  | 'noRobot'
  | 'noStorage'
  | 'storageBlocked'
  | 'beltWindow'
  | 'stationBusy'
  | 'movement'
  | 'service'
  | 'invalid';

export type TripStage =
  | 'toPallet'
  /** Standing on the pallet cell, waiting for the station to release the next pickup (08.1). */
  | 'holding'
  | 'grab'
  | 'toStation'
  | 'service'
  | 'waitingReload'
  | 'toReload'
  | 'reload'
  | 'toStorage'
  | 'park'
  | 'done';

export type StationState =
  | 'idle'
  | 'feedingBox'
  | 'waitingPallet'
  | 'transferring'
  | 'waitingWindow'
  | 'releasing'
  | 'changingBox';

export type ArmPhase = 'rest' | 'setup' | 'pick' | 'place' | 'retract';

export type BoxState = 'feeding' | 'filling' | 'full' | 'releasing' | 'onBelt' | 'shipped';

export type StoragePolicy = 'original' | 'nearest' | 'station' | 'popularity';
export const DEFAULT_CLEARING_POLICY = 'auto' as const;
export type ClearingPolicy = typeof DEFAULT_CLEARING_POLICY | 'serial' | 'parallel';

export type DenseClearanceRequest = Readonly<{ orderId: number; stationId: number; palletId: number; from: Cell; to: Cell }>;
export type DenseRelocationMove = Readonly<{
  robotId: number; palletId: number; from: Cell; to: Cell;
  approach: readonly Cell[]; carry: readonly Cell[]; ticks: number;
}>;
export type DensePlanSummary = Readonly<{
  status: 'clear' | 'found' | 'no-plan' | 'budget'; waves: readonly (readonly DenseRelocationMove[])[];
  explored: number; ticks: number; capped: boolean;
}>;
export type DenseClearingView = Readonly<{
  status: 'idle' | 'waiting' | 'moving' | 'cleared' | 'unresolved';
  request: DenseClearanceRequest | null;
  policy: ClearingPolicy;
  selected: 'serial' | 'parallel' | null;
  serial: DensePlanSummary | null;
  parallel: DensePlanSummary | null;
  /** Zero-based current wave; -1 when no wave has started. */
  waveIndex: number;
  waveCount: number;
  reason: string | null;
}>;
export type Relocation = {
  readonly id: number;
  readonly batchId: number;
  robotId: number;
  readonly palletId: number;
  readonly from: Cell;
  readonly to: Cell;
  readonly startedAt: number;
  goal: Cell;
  stage: 'toPallet' | 'grab' | 'toStorage' | 'park';
  dwell: number;
};
export const DEFAULT_TRIP_POLICY = 'single' as const;
export type TripPolicy = typeof DEFAULT_TRIP_POLICY | 'planned' | 'adaptive';

export type OrderStrategy = 'fifo' | 'distance' | 'flow';
export type PalletStrategy = 'greedy' | 'random';
export type DispatchStrategy = 'greedy' | 'hungarian';

export type OrderCandidate = { orderId: number; cost: number | null; missingUnits: number; trips: number };
export type OrderDecision = {
  strategy: OrderStrategy;
  evaluated: number;
  candidates: OrderCandidate[];
  selected: OrderCandidate;
};

export type StorageLocation = {
  readonly id: number;
  readonly cell: Cell;
  palletId: number;
  /** Trip that holds the right to park here, or -1. */
  reservedBy: number;
  /** Independent namespace for the relocation that owns this currently empty slot. */
  relocationReservedBy?: number;
  bufferBy?: number;
  revision: number;
};

export type Pallet = {
  readonly id: number;
  /** Last contents while empty. Only empty pallets may change SKU on refill. */
  product: ProductIndex;
  remaining: number;
  /** Valid while parked or stranded; -1 while carried. */
  cell: Cell;
  readonly homeLocationId: number;
  carrier: number;
  state: PalletState;
  tripId: number;
  relocationId?: number;
  revision: number;
};

export type OrderLine = {
  readonly product: ProductIndex;
  readonly requested: number;
  /** Units promised by trips that have not been packed yet. */
  reserved: number;
  /** Units inside the box. */
  packed: number;
};

export type Order = {
  readonly id: number;
  readonly createdAt: number;
  readonly lines: readonly OrderLine[];
  state: OrderState;
  waitReason: WaitReason;
  stationId: number;
  boxId: number;
  assignedAt: number;
  assembledAt: number;
  shippedAt: number;
  selection?: OrderDecision;
  revision: number;
};

export type AssignmentCandidate = {
  palletId: number;
  robotId: number;
  toPallet: number;
  toStation: number;
  cost: number;
  /** Available units and estimated extra work after this pickup, for pallet quotes only. */
  remaining?: number;
  extraTicks?: number;
};
export type AssignmentDecision = {
  evaluated: number;
  candidates: AssignmentCandidate[];
  selected?: AssignmentCandidate;
  matcher?: DispatchStrategy;
  palletStrategy?: PalletStrategy;
  batchSize?: number;
  objective?: 'empty' | 'total';
  palletEvaluated?: number;
  /** One quote per eligible pallet, with its closest available empty robot. */
  palletCandidates?: AssignmentCandidate[];
  selectedPallet?: AssignmentCandidate;
  /** First extra visit declined because another pickup could finish at least as early. */
  separate?: DeliveryEstimate & { orderId: number; stationId: number };
};
export type ParkingPopularityRank = {
  readonly product: ProductIndex;
  readonly units: number;
  readonly pallets: number;
  /** Half-open interval of slots ranked by their minimum permanent station distance. */
  readonly zoneStart: number;
  readonly zoneEnd: number;
};
export type ParkingPopularityState = {
  readonly windowTicks: number;
  readonly fromTick: number;
  readonly toTick: number;
  readonly ranking: readonly ParkingPopularityRank[];
  /** Parked pallets with no observed demand occupying a zone with observed demand. */
  readonly coldInHotZones: number;
};
export type ParkingChoice = {
  readonly locationId: number;
  /** Current loaded distance from the returning robot, in grid cells. */
  readonly cost: number;
  /** Kept available for passing when another return cell is usable. */
  readonly passingSpace?: boolean;
  /** Static distance from the nearest packing station via permanent aisles. */
  readonly stationDistance?: number;
  readonly zoneProduct?: ProductIndex;
};
export type ParkingDecision = {
  readonly tripId: number;
  readonly tick: number;
  readonly selected: number;
  readonly policy: StoragePolicy;
  readonly reason: 'home' | 'nearest' | 'preferred-zone' | 'nearest-fallback' | 'inbound' | 'packing';
  readonly sourceCell: Cell;
  readonly product: ProductIndex;
  readonly evaluated: number;
  readonly choices: readonly ParkingChoice[];
  readonly popularity?: ParkingPopularityState;
};

export type DeliveryEstimate = {
  /** Estimated ticks saved over the faster available alternative. */
  readonly score: number;
  /** Offsets from the decision tick to placement of the compared units. */
  readonly finishTicks: number;
  readonly parkingFinishTicks: number;
  readonly parallelFinishTicks?: number;
  readonly parallelRobotId?: number;
  readonly parallelPalletId?: number;
  readonly comparedUnits: number;
  readonly departureTicks: number;
  readonly viaParkingTicks: number;
  readonly directTicks: number;
  readonly waitTicks: number;
  readonly ageTicks: number;
};

export type TripPlanDecision = DeliveryEstimate & {
  readonly tick: number;
  readonly visitId: number;
  readonly orderId: number;
  readonly stationId: number;
  readonly fromGoal: Cell;
  readonly toGoal: Cell;
  readonly reason: 'chain-at-issue' | 'reuse-carried-pallet';
};

export type TripVisit = {
  /** Stable within one physical trip. A robot never hands the pallet to another. */
  readonly id: number;
  readonly stationId: number;
  readonly orderId: number;
  readonly quantity: number;
  /** Reserved units including a unit already in the hand but not in the box. */
  remaining: number;
  state: 'reserved' | 'serving' | 'done';
  readonly plannedAt: number;
  startedAt: number;
  finishedAt: number;
  readonly decision?: TripPlanDecision;
};

export type Trip = {
  /** A dedicated pickup for replenishment has no outbound order or visits. */
  readonly restock?: boolean;
  refillProduct?: ProductIndex;
  /** Units reserved in inbound stock until the end of the reload dwell. */
  refillUnits?: number;
  readonly id: number;
  robotId: number;
  reassignedFrom?: number;
  readonly palletId: number;
  readonly product: ProductIndex;
  /** Current visit or most recent visit during return, retained for old frame consumers. */
  orderId: number;
  stationId: number;
  quantity: number;
  /** -1 during return, mandatory refill and after parking. */
  activeVisitIndex: number;
  bufferLocationId?: number;
  readonly visits: TripVisit[];
  planDecision?: TripPlanDecision;
  assignment?: AssignmentDecision;
  stage: TripStage;
  goal: Cell;
  /** Remaining ticks of the current dwell (grab, park, reload). */
  dwell: number;
  returnLocationId: number;
  /** Reload bay held by this trip, or -1. */
  reloadCell: Cell | -1;
  startedAt: number;
  finishedAt: number;
  revision: number;
  /** Compact receipt retained with the trip when the live cost matrix ages out. */
  parking?: ParkingDecision;
};

export type VisitProposal = {
  readonly order: Order;
  readonly stationId: number;
  readonly quantity: number;
  readonly decision: TripPlanDecision;
};

export type TripProposal = {
  readonly order: Order;
  readonly product: ProductIndex;
  readonly quantity: number;
  readonly pallet: Pallet;
  readonly robot: Robot;
  readonly stationId: number;
  readonly followups?: readonly VisitProposal[];
  readonly bufferLocationId?: number;
};

export type ArmOperation = {
  phase: ArmPhase;
  /** Number already placed in this visit (also next unit index); -1 before reaching. */
  unit: number;
  /** Total units promised by the visit being served. */
  units: number;
  remaining: number;
  product: ProductIndex;
  /** Product index held in the gripper, or -1. */
  hand: ProductIndex | -1;
  /** Fixed 0-based pallet and box slots for this transfer, or -1 before reaching. */
  sourceSlot: number;
  targetSlot: number;
};

export type Station = {
  readonly id: number;
  readonly cell: Cell;
  state: StationState;
  orderId: number;
  boxId: number;
  /** Robot standing on the service cell, or -1. */
  robotId: number;
  tripId: number;
  arm: ArmOperation;
  countdown: number;
  ordersDone: number;
  busyTicks: number;
  idleSince: number;
  revision: number;
};

export type Box = {
  readonly id: number;
  readonly orderId: number;
  readonly stationId: number;
  /** Packed units in loading order; length is the number of units inside. */
  items: ProductIndex[];
  state: BoxState;
  /** Belt slot while on the belt, otherwise -1. */
  beltSlot: number;
  /** Intermediate conveyor tile on the last completed tick. */
  beltVia?: number;
  beltZ: number;
  createdAt: number;
  closedAt: number;
  releasedAt: number;
  shippedAt: number;
  revision: number;
};

export type RobotState = 'idle' | 'moving' | 'dwell';

export type Robot = {
  readonly id: number;
  cell: Cell;
  goal: Cell;
  palletId: number;
  tripId: number;
  relocationId?: number;
  recovery?: 'waiting' | 'towed' | 'repair';
  failurePending?: boolean;
  /** A replacement picks up the stranded load before resuming its existing leg. */
  pickupTicks?: number;
  replacementId?: number;
  /** Non-zero while the robot must not be pushed by PIBT. */
  pinned: boolean;
  state: RobotState;
  revision: number;
};

export type DemandPreset = 'uniform' | 'bestseller' | 'pareto' | 'manual' | 'weighted' | 'switch'
  | 'overlap-high' | 'overlap-mid' | 'overlap-low';

export type Flow = {
  readonly profile: 'steady' | 'peak' | 'waves';
  readonly start: number;
  readonly duration: number;
  readonly period: number;
  readonly peakRate: number;
  readonly minLines: number;
  readonly maxLines: number;
  readonly unitsPerLine: number;
};
export type Staffing = {
  readonly robots: number;
  readonly arms: number;
  readonly deadline: number;
  readonly automatic: boolean;
};
export type DemandSettings = {
  readonly flow?: Flow;
  readonly demandPreset: DemandPreset;
  readonly orderRate: number;
  readonly demandWeights: readonly number[];
  /** Absolute tick on which the bestseller changes from A to B. */
  readonly demandSwitchTick?: number;
};

export type DemandTransition = { readonly start: number; readonly end: number };
export type DemandState = DemandSettings & {
  readonly transition?: DemandTransition;
  readonly effectiveRate?: number;
  readonly replay: boolean;
  readonly orders: number;
  /** Accepted units, not lines, visits or delivered units. */
  readonly units: readonly number[];
};

/** JSON-friendly input. Row order is the tiebreaker for equal ticks. */
export type TimedOrder = {
  readonly tick: number;
  readonly source?: 'manual' | 'generated' | 'scheduled';
  readonly lines: ReadonlyArray<({ readonly code: string } | { readonly product: ProductIndex }) & { readonly quantity: number }>;
};

export type SimConfig = {
  floor?: import('./floor.ts').FloorPlan;
  readonly inbound?: import('./inbound.ts').InboundSettings;
  readonly flow?: Flow;
  readonly staffing?: Staffing;
  readonly width: number;
  readonly height: number;
  readonly walls: ReadonlySet<Cell>;
  readonly storageCells: readonly Cell[];
  readonly stationCells: readonly Cell[];
  readonly reloadCells: readonly Cell[];
  /** Explicit entry cells from layout.accessSide, keyed by service cell. */
  readonly serviceApproaches?: ReadonlyMap<Cell, Cell>;
  readonly repairCell: Cell;
  readonly towDepot: Cell;
  readonly robotStarts: readonly Cell[];
  /** Explicit initial pallets (tests, fixed scenarios); when set, `fillRatio` is ignored. */
  readonly initialPallets?: ReadonlyArray<{ readonly cell: Cell; readonly product: ProductIndex; readonly remaining: number }>;
  readonly seed: number;
  readonly productCount: number;
  readonly palletCapacity: number;
  readonly boxCapacity: number;
  readonly fillRatio: number;
  readonly storagePolicy: StoragePolicy;
  readonly popularityWindowTicks?: number;
  /** K: from assignment through arm retraction; reloads and returns do not count. */
  readonly maxTripsPerStation: number;
  readonly orderStrategy: OrderStrategy;
  readonly palletStrategy: PalletStrategy;
  readonly dispatchStrategy: DispatchStrategy;
  readonly tripPolicy?: TripPolicy;
  readonly stageNextPallet?: boolean;
  /** Opt-in: storage cells may occupy aisles, with physical clearing before pickup. */
  readonly denseStorage?: boolean;
  readonly clearingPolicy?: ClearingPolicy;
  /** When supplied, even an empty trace replaces live input for the whole run. */
  readonly inputTrace?: readonly TimedOrder[];
  readonly demandSwitchTick?: number;
  readonly demandPreset: DemandPreset;
  readonly demandWeights: readonly number[];
  /** Orders per 1000 ticks; 0 disables generation. */
  readonly orderRate: number;
  readonly orderMinLines: number;
  readonly orderMaxLines: number;
  readonly orderMaxUnits: number;
  readonly orderLineMaxUnits: number;
  readonly setupTicks: number;
  /** Combined lift and placement per item; preparation and retraction are separate. */
  readonly pickTicks: number;
  readonly grabTicks: number;
  readonly parkTicks: number;
  readonly unloadDwellTicks: number;
  readonly reloadDwellTicks: number;
  readonly boxFeedTicks: number;
  readonly boxReleaseTicks: number;
  readonly boxChangeTicks: number;
  readonly beltSpeed: number;
  readonly beltPitch: number;
  readonly beltStartZ: number;
  readonly beltEndZ: number;
};

export type SimTiming = Pick<
  SimConfig,
  | 'setupTicks' | 'pickTicks' | 'grabTicks' | 'parkTicks' | 'reloadDwellTicks'
  | 'boxFeedTicks' | 'boxReleaseTicks' | 'boxChangeTicks'
>;

export type SimCommand =
  | { readonly type: 'order'; readonly lines: ReadonlyArray<{ readonly product: ProductIndex; readonly quantity: number }> }
  | { readonly type: 'order-with-code'; readonly lines: ReadonlyArray<{ readonly code: string; readonly quantity: number }> };

export type CommandResult = { readonly ok: true; readonly orderId?: number } | { readonly ok: false; readonly reason: string };

/** Published before movement so the host can run MAPF with the current goals and masks. */
export type MovementRequest = {
  readonly tick: number;
  readonly generation: number;
  readonly goals: Int32Array;
  readonly loaded: Uint8Array;
  readonly pinned: Uint8Array;
  readonly parked: Uint8Array;
  readonly serviceTargets: Int32Array;
};

export type LogLevel = 'info' | 'warn' | 'error';

export type JournalEvent = {
  readonly tick: number;
  readonly seq: number;
  readonly kind: string;
  readonly level: LogLevel;
  readonly message: string;
  readonly data?: Readonly<Record<string, string | number | boolean>>;
};

export type SimStats = {
  ticks: number;
  ordersCreated: number;
  ordersAssigned: number;
  ordersAssembled: number;
  ordersShipped: number;
  ordersRejected: number;
  unitsShipped: number;
  unitsPacked: number;
  tripsCreated: number;
  tripsDone: number;
  reloads: number;
  robotMoveTicks: number;
  robotLoadedMoveTicks: number;
  robotIdleTicks: number;
  stationBusyTicks: number;
  stationWaitingPalletTicks: number;
  stationWaitingWindowTicks: number;
  ordersQueued: number;
  ordersWaitingStock: number;
  orderAgeSum: number;
  orderAgeMax: number;
  densePlans: number;
  denseMovesStarted: number;
  denseMovesDone: number;
  denseMovesCancelled: number;
  denseUnresolved: number;
  denseMaxConcurrent: number;
};

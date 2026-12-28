import type { JournalEvent, ParkingDecision, ParkingPopularityState, SimStats } from './types.ts';

export const REPORT_WINDOW = 100;
export const RECENT_SHIPMENTS = 24;
export type Scope = {
  ticks: number;
  assembled: number;
  shipped: number;
  cells: number;
  emptyCells: number;
  armTicks: number;
  possibleArmTicks: number;
  /** Completed unloadings: a physical trip can serve more than one visit. */
  visits: number;
  visitUnits: number;
  physicalTripsCreated: number;
  physicalTripsCompleted: number;
  palletLifts: number;
  reroutesAccepted: number;
  reroutesRejected: number;
  /** Outcomes of evaluated retarget candidates, not count of search passes. */
  reroutesAttempted: number;
  rerouteRejectedByReason: Readonly<Record<string, number>>;
  meanAssemblyTicks: number | null;
  p95AssemblyTicks: number | null;
  meanShippingTicks: number | null;
  p95ShippingTicks: number | null;
};
type AgeTotals = { count: number; sum: number; oldest: number };
type AgeSummary = { count: number; meanAge: number | null; oldest: number | null };
export type ShipmentRecord = {
  readonly orderId: number;
  readonly boxId: number;
  readonly createdAt: number;
  readonly assembledAt: number;
  readonly releasedAt: number;
  readonly shippedAt: number;
  readonly shippingTicks: number;
};
export type RunReport = {
  total: Scope;
  window: Scope;
  /** Accepted orders not yet assembled, as before. */
  pending: AgeSummary;
  /** All accepted orders that have not physically exited the belt. */
  unshipped: AgeSummary;
  /** Bounded chronological recent exits, independent of the tick window. */
  recentShipments: ShipmentRecord[];
};
type Totals = Omit<Scope, 'meanAssemblyTicks' | 'p95AssemblyTicks' | 'meanShippingTicks' | 'p95ShippingTicks'
  | 'reroutesAttempted' | 'rerouteRejectedByReason'>;
type Latency = { sum: number; samples: number; durations: Map<number, number> };
type Frame = Totals & { assembly: Latency; shipping: Latency; rejectionReasons: Map<string, number> };
const latency = (): Latency => ({ sum: 0, samples: 0, durations: new Map() });
const frame = (): Frame => ({
  ticks: 0, assembled: 0, shipped: 0, cells: 0, emptyCells: 0, armTicks: 0, possibleArmTicks: 0,
  visits: 0, visitUnits: 0, physicalTripsCreated: 0, physicalTripsCompleted: 0, palletLifts: 0, reroutesAccepted: 0, reroutesRejected: 0,
  assembly: latency(), shipping: latency(), rejectionReasons: new Map(),
});
const sumKeys: ReadonlyArray<keyof Totals> = [
  'ticks', 'assembled', 'shipped', 'cells', 'emptyCells', 'armTicks', 'possibleArmTicks', 'visits', 'visitUnits',
  'physicalTripsCreated', 'physicalTripsCompleted', 'palletLifts', 'reroutesAccepted', 'reroutesRejected',
];
const emptyAge = (): AgeSummary => ({ count: 0, meanAge: null, oldest: null });
const ages = ({ count, sum, oldest }: AgeTotals): AgeSummary => ({ count, meanAge: count ? sum / count : null, oldest: count ? oldest : null });

function recordDuration(row: Latency, duration: number): void {
  // Exact up to 4096 ticks; upper-bound buckets above that keep long-run
  // memory bounded independently of the count of distinct completion times.
  const stride = duration < 4096 ? 1 : 2 ** (Math.floor(Math.log2(duration)) - 5);
  const bucket = Math.ceil(duration / stride) * stride;
  row.sum += duration;
  row.samples++;
  row.durations.set(bucket, (row.durations.get(bucket) ?? 0) + 1);
}
function mergeLatency(into: Latency, from: Latency, sign: 1 | -1): void {
  into.sum += sign * from.sum;
  into.samples += sign * from.samples;
  mergeCounts(into.durations, from.durations, sign);
}
function mergeCounts<K>(into: Map<K, number>, from: ReadonlyMap<K, number>, sign: 1 | -1): void {
  for (const [key, count] of from) {
    const total = (into.get(key) ?? 0) + sign * count;
    if (total) into.set(key, total);
    else into.delete(key);
  }
}
function p95(row: Latency): number | null {
  const rank = Math.ceil(0.95 * row.samples);
  let cumulative = 0;
  for (const [duration, count] of [...row.durations].sort(([a], [b]) => a - b)) {
    cumulative += count;
    if (cumulative >= rank) return duration;
  }
  return null;
}
export function reportScope(row: Frame): Scope {
  const { assembly, shipping, rejectionReasons, ...totals } = row;
  return { ...totals,
    reroutesAttempted: totals.reroutesAccepted + totals.reroutesRejected,
    rerouteRejectedByReason: Object.fromEntries(rejectionReasons),
    meanAssemblyTicks: assembly.samples ? assembly.sum / assembly.samples : null,
    p95AssemblyTicks: p95(assembly),
    meanShippingTicks: shipping.samples ? shipping.sum / shipping.samples : null,
    p95ShippingTicks: p95(shipping),
  };
}

/** All-run aggregates and an exact tick window without retaining archived orders. */
export class RunMeasurements {
  private all = frame();
  private rolling = frame();
  private current = frame();
  private readonly ring: Frame[] = [];
  private index = 0;
  private pending = emptyAge();
  private unshipped = emptyAge();
  private readonly recent: ShipmentRecord[] = [];
  private readonly openShipments: ShipmentRecord[] = [];

  reset(): void {
    this.all = frame();
    this.rolling = frame();
    this.current = frame();
    this.ring.length = 0;
    this.index = 0;
    this.pending = emptyAge();
    this.unshipped = emptyAge();
    this.recent.length = this.openShipments.length = 0;
  }

  assembly(duration: number): void { recordDuration(this.current.assembly, duration); }

  /** Called once for the verified physical belt exit, not for packing or release. */
  shipment(event: Omit<ShipmentRecord, 'shippingTicks'>): void {
    const shippingTicks = event.shippedAt - event.createdAt;
    recordDuration(this.current.shipping, shippingTicks);
    this.openShipments.push({ ...event, shippingTicks });
    if (this.openShipments.length > RECENT_SHIPMENTS) this.openShipments.shift();
  }

  visit(units: number): void {
    this.current.visits++;
    this.current.visitUnits += units;
  }

  palletLift(): void { this.current.palletLifts++; }
  rerouteAccepted(): void { this.current.reroutesAccepted++; }

  /** Pass a stable rejection key, not a per-trip diagnostic message. */
  rerouteRejected(reason: string): void {
    this.current.reroutesRejected++;
    const reasons = this.current.rejectionReasons;
    reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
  }

  endTick(stats: SimStats, armTicks: number, stationCount: number, pending: AgeTotals, unshipped?: AgeTotals): void {
    const elapsed = this.current;
    elapsed.ticks = 1;
    elapsed.assembled = stats.ordersAssembled - this.all.assembled;
    elapsed.shipped = stats.ordersShipped - this.all.shipped;
    elapsed.physicalTripsCreated = (stats.tripsCreated ?? 0) - this.all.physicalTripsCreated;
    elapsed.physicalTripsCompleted = (stats.tripsDone ?? 0) - this.all.physicalTripsCompleted;
    elapsed.cells = stats.robotMoveTicks - this.all.cells;
    elapsed.emptyCells = stats.robotMoveTicks - stats.robotLoadedMoveTicks - this.all.emptyCells;
    elapsed.armTicks = armTicks;
    elapsed.possibleArmTicks = stationCount;
    const evicted = this.ring[this.index];
    if (evicted) this.accumulate(this.rolling, evicted, -1);
    this.accumulate(this.rolling, elapsed, 1);
    this.accumulate(this.all, elapsed, 1);
    this.ring[this.index] = elapsed;
    this.index = (this.index + 1) % REPORT_WINDOW;
    this.current = frame();
    this.pending = ages(pending);
    // Keep the older four-argument caller working without making up ages.
    this.unshipped = unshipped ? ages(unshipped) : {
      count: Math.max(0, (stats.ordersCreated ?? stats.ordersShipped) - stats.ordersShipped), meanAge: null, oldest: null,
    };
    if (this.openShipments.length) {
      this.recent.push(...this.openShipments);
      if (this.recent.length > RECENT_SHIPMENTS) this.recent.splice(0, this.recent.length - RECENT_SHIPMENTS);
      this.openShipments.length = 0;
    }
  }

  private accumulate(into: Frame, from: Frame, sign: 1 | -1): void {
    for (const key of sumKeys) into[key] += sign * from[key];
    mergeLatency(into.assembly, from.assembly, sign);
    mergeLatency(into.shipping, from.shipping, sign);
    mergeCounts(into.rejectionReasons, from.rejectionReasons, sign);
  }

  report(): RunReport {
    return {
      total: reportScope(this.all), window: reportScope(this.rolling),
      pending: { ...this.pending }, unshipped: { ...this.unshipped },
      recentShipments: this.recent.map(event => ({ ...event })),
    };
  }
}

export type TimingMeans = { samples: number; dispatch: number; inference: number; tick: number };
export class TickTimings {
  private readonly data: Array<Pick<TimingMeans, 'dispatch' | 'inference' | 'tick'>> = [];
  private readonly sums: TimingMeans = { samples: 0, dispatch: 0, inference: 0, tick: 0 };
  private readonly windowSums: TimingMeans = { ...this.sums };
  private cursor = 0;
  clear(): void {
    this.data.length = 0;
    this.cursor = 0;
    this.sums.samples = this.sums.dispatch = this.sums.inference = this.sums.tick = 0;
    Object.assign(this.windowSums, this.sums);
  }
  add(dispatch: number, inference: number, tick: number): void {
    const previous = this.data[this.cursor];
    this.sums.samples++;
    if (!previous) this.windowSums.samples++;
    this.sums.dispatch += dispatch; this.sums.inference += inference; this.sums.tick += tick;
    this.windowSums.dispatch += dispatch - (previous?.dispatch ?? 0);
    this.windowSums.inference += inference - (previous?.inference ?? 0);
    this.windowSums.tick += tick - (previous?.tick ?? 0);
    this.data[this.cursor] = { dispatch, inference, tick };
    this.cursor = (this.cursor + 1) % REPORT_WINDOW;
  }
  report(): { total: TimingMeans; window: TimingMeans } {
    const mean = ({ samples, dispatch, inference, tick }: TimingMeans): TimingMeans =>
      ({ samples, dispatch: dispatch / (samples || 1), inference: inference / (samples || 1), tick: tick / (samples || 1) });
    return { total: mean(this.sums), window: mean(this.windowSums) };
  }
}

export type DashboardTelemetry = {
  liveCheck?: import('./capacity.ts').LiveCheck;
  operations?: import('./operations.ts').OperationsReport;
  report: RunReport;
  timings: ReturnType<TickTimings['report']>;
  journal: JournalEvent[];
  parkingChoices: ParkingDecision[];
  popularity?: ParkingPopularityState;
};

import type { Order, SimStats } from './types.ts';
import type { Simulator } from './world.ts';

export type TrialWindow = { warmup: number; measure: number; deadline: number };
export type TrialResult = {
  inRate: number; outRate: number; arrivals: number; exits: number; overdue: number; onTime: number;
  p95: number | null; mean: number | null; initialOpen: number; finalOpen: number; drift: number;
  queue: number; peakQueue: number; oldest: number; inheritedLate: number; recovery: number | null;
  robots: number; arms: number; robotLoad: number; armLoad: number; blocked: number; maxStop: number;
  emptyMoves: number; loadedMoves: number; deliveriesPerTrip: number | null; stable: boolean;
};
export function horizon(w: TrialWindow) { return w.warmup + w.measure + w.deadline; }
const round = (n: number) => Math.round(n * 1000) / 1000;

/** Observe completed ticks [start+warmup, start+warmup+measure).
 * Demand continues for one more deadline to resolve every SLA outcome.
 * References survive the simulator's pruning and are discarded at the end. */
export class TrialMeter {
  private begin: number;
  private end: number;
  private stop: number;
  private before?: SimStats;
  private after?: SimStats;
  private cohort: Order[] = [];
  private early = 0;
  private late = 0;
  private queue = 0;
  private peakQueue = 0;
  private oldest = 0;
  private inheritedLate = 0;
  private robotTicks = 0;
  private armTicks = 0;
  private busyRobots = 0;
  private busyArms = 0;
  private blocked = 0;
  private maxStop = 0;
  private stops: number[];
  private cells: number[];
  private recovery: number | null = null;
  private prePeak?: number;
  private trips: number[] = [];
  private deadline: number;
  private measure: number;
  private peakEnd?: number;
  private peakStart?: number;

  constructor(sim: Simulator, window: TrialWindow) {
    const { warmup, measure, deadline } = window;
    if (![warmup, measure, deadline].every(Number.isSafeInteger) || warmup < 0 || measure < 2 || measure % 2 || deadline < 1)
      throw new RangeError('Use non-negative warmup, an even measurement window and a positive deadline.');
    this.begin = sim.tick + warmup;
    this.end = this.begin + measure;
    this.stop = this.end + deadline;
    this.measure = measure;
    this.deadline = deadline;
    this.cells = sim.robots.map(r => r.cell);
    this.stops = sim.robots.map(() => 0);
    if (!warmup) this.before = { ...sim.stats };
    const flow = sim.generator.settings(sim.tick).flow;
    if (flow?.profile === 'peak' && flow.start >= sim.tick) {
      this.peakStart = flow.start;
      this.peakEnd = flow.start + flow.duration;
      if (sim.tick === flow.start) this.prePeak = sim.stats.ordersCreated - sim.stats.ordersShipped;
    }
  }
  get until() { return this.stop; }

  observe(sim: Simulator) {
    const { tick, stats } = sim;
    const open = stats.ordersCreated - stats.ordersShipped;
    if (tick === this.peakStart) this.prePeak = open;
    if (this.peakEnd !== undefined && tick >= this.peakEnd && this.recovery === null
      && this.prePeak !== undefined && open <= this.prePeak) this.recovery = tick - this.peakEnd;
    if (tick === this.begin) {
      this.before = { ...stats };
      this.cells = sim.robots.map(r => r.cell);
    }
    if (tick <= this.begin || tick > this.end) return;
    const op = sim.operations;
    this.robotTicks += op.settings.robots;
    this.armTicks += op.settings.arms;
    for (const r of sim.robots) {
      const work = r.tripId >= 0 || r.relocationId !== undefined;
      if (work) {
        this.busyRobots++;
        if (!op.robot(r.id)) this.robotTicks++;
      }
      if (work && r.state === 'moving' && r.goal !== r.cell && !r.pinned && r.cell === this.cells[r.id]) {
        this.blocked++;
        this.maxStop = Math.max(this.maxStop, ++this.stops[r.id]);
      } else this.stops[r.id] = 0;
      this.cells[r.id] = r.cell;
    }
    for (const s of sim.stations) {
      if (s.arm.phase !== 'rest') this.busyArms++;
      if (!op.station(s.id) && s.state !== 'idle') this.armTicks++;
    }
    for (let id = this.before!.ordersCreated + this.cohort.length; id < stats.ordersCreated; id++) {
      this.cohort.push(sim.orders.get(id)!);
    }
    for (const trip of sim.trips.values()) if (!trip.restock && trip.finishedAt === tick - 1) this.trips.push(trip.visits.length);
    if (tick <= this.begin + this.measure / 2) this.early += open;
    else this.late += open;
    this.queue += stats.ordersQueued;
    this.peakQueue = Math.max(this.peakQueue, stats.ordersQueued);
    if (tick === this.end) {
      this.after = { ...stats };
      for (const o of sim.orders.values()) if (o.shippedAt < 0) {
        this.oldest = Math.max(this.oldest, tick - o.createdAt);
        if (o.createdAt < this.begin && tick - o.createdAt > this.deadline) this.inheritedLate++;
      }
    }
  }

  finish(sim: Simulator): TrialResult {
    const a = this.before, b = this.after;
    if (!a || !b || sim.tick !== this.stop || this.cohort.length !== b.ordersCreated - a.ordersCreated)
      throw new Error('Incomplete measurement window');
    const arrivals = this.cohort.length, exits = b.ordersShipped - a.ordersShipped;
    const durations = this.cohort.map(o => o.shippedAt < 0 ? Infinity : o.shippedAt - o.createdAt).sort((x, y) => x - y);
    const overdue = durations.filter(age => age > this.deadline).length;
    const p95 = durations[Math.ceil(arrivals * .95) - 1];
    const initialOpen = a.ordersCreated - a.ordersShipped, finalOpen = b.ordersCreated - b.ordersShipped;
    const drift = (this.late - this.early) * 2 / this.measure;
    const slack = Math.max(3, arrivals * .05);
    const loadedMoves = b.robotLoadedMoveTicks - a.robotLoadedMoveTicks;
    return { arrivals, exits, inRate: round(arrivals * 1000 / this.measure), outRate: round(exits * 1000 / this.measure),
      overdue, onTime: arrivals ? round(1 - overdue / arrivals) : 0, p95: Number.isFinite(p95) ? p95 : null,
      mean: arrivals && durations.every(Number.isFinite) ? round(durations.reduce((sum, n) => sum + n, 0) / arrivals) : null,
      drift: round(drift), initialOpen, finalOpen, inheritedLate: this.inheritedLate, oldest: this.oldest,
      queue: round(this.queue / this.measure), peakQueue: this.peakQueue, recovery: this.recovery,
      robots: round(this.robotTicks / this.measure), arms: round(this.armTicks / this.measure),
      robotLoad: round(this.busyRobots / Math.max(1, this.robotTicks)), armLoad: round(this.busyArms / Math.max(1, this.armTicks)),
      blocked: round(this.blocked / this.measure), maxStop: this.maxStop, loadedMoves,
      emptyMoves: b.robotMoveTicks - a.robotMoveTicks - loadedMoves,
      deliveriesPerTrip: this.trips.length ? round(this.trips.reduce((sum, n) => sum + n, 0) / this.trips.length) : null,
      stable: arrivals >= 20 && overdue <= arrivals * .05 && !this.inheritedLate && drift <= slack && finalOpen - initialOpen <= slack };
  }
}

import type { SimConfig, Staffing } from './types.ts';
import type { Simulator } from './world.ts';

export const INTERVAL = 100;
export const HISTORY = 60;
export type LoadPoint = {
  stockUnits: number; storedUnits: number; stockCapacity: number;
  stockFill: number; storedFill: number; stockTarget: number | null;
  tick: number; arrived: number; shipped: number; open: number; queued: number; waitingStock: number; oldest: number;
  late: number; assigned: number; picking: number; waiting: number; blocked: number; outbound: number;
  robots: number; arms: number; p95: number | null; target: number; robotLoad: number; armLoad: number;
};
export type OperationsReport = {
  inbound?: ReturnType<import('./inbound.ts').InboundBuffer['report']>;
  settings: Staffing; reason: string; changed: number; enabled: number[];
  history: LoadPoint[]; now: LoadPoint; drainingRobots: number; drainingArms: number;
};

export function validateStaffing(value: Staffing, robots: number, arms: number): Staffing {
  const valid = (n: number, cap: number) => Number.isSafeInteger(n) && n >= 1 && n <= cap;
  if (!value || !valid(value.robots, robots) || !valid(value.arms, arms)
    || !valid(value.deadline, 100000) || typeof value.automatic !== 'boolean')
    throw new RangeError('Check available robots, stations and time limit.');
  return { robots: value.robots, arms: value.arms, deadline: value.deadline, automatic: value.automatic };
}

// Split the longest free span. Increasing the limit never retires another arm.
function stationRanks(count: number): number[] {
  const spans = [[0, count]];
  const ranks: number[] = [];
  for (let rank = 0; rank < count; rank++) {
    spans.sort(([a, b], [c, d]) => (d - c) - (b - a) || a - c);
    const [start, end] = spans.shift()!;
    const mid = (start + end) >> 1;
    ranks[mid] = rank;
    spans.push([start, mid], [mid + 1, end]);
  }
  return ranks;
}

// Spread active stations within each bank, then merge by fraction staffed.
// With two or more active arms both sides are served, even on asymmetric layouts.
function activeRanks({ floor, stationCells, width }: SimConfig) {
  if (floor?.shipping !== 'interior' && floor?.shipping !== 'custom') return stationRanks(stationCells.length);
  const sides: number[][] = [[], [], [], []];
  if (floor.shipping === 'custom') {
    floor.arms.forEach((tile, id) => sides[['east', 'west', 'north', 'south'].indexOf(tile.dir)].push(id));
  } else stationCells.forEach((cell, id) => sides[Number(cell % width > floor.beltX)].push(id));
  const order = sides.flatMap(ids => {
    const ranks = stationRanks(ids.length);
    return ids.map((id, i) => ({ id, share: ranks[i] / ids.length }));
  }).sort((a, b) => a.share - b.share || a.id - b.id);
  const result: number[] = [];
  order.forEach(({ id }, rank) => { result[id] = rank; });
  return result;
}

export class Operations {
  private readonly ranks: number[];
  private readonly maxRobots: number;
  private current: Staffing;
  private history: LoadPoint[] = [];
  private moving = 0;
  private assigned = 0;
  private possibleRobots = 0;
  private possibleArms = 0;
  private lastOrders = 0;
  private lastShipped = 0;
  private changed = 0;
  private quiet = 0;
  private reason = 'Full fleet';
  private late = 0;
  private oldest = 0;
  private blocked = 0;

  constructor(config: SimConfig) {
    const robots = config.robotStarts.length, arms = config.stationCells.length, staffing = config.staffing;
    this.ranks = activeRanks(config);
    this.maxRobots = robots;
    this.current = { robots, arms, deadline: 250, automatic: false };
    if (staffing) this.configure(staffing, 0);
  }
  get settings() { return this.current; }
  robot(id: number) { return id < this.current.robots; }
  station(id: number) { return this.ranks[id] < this.current.arms; }
  configure(value: Staffing, tick: number) {
    this.current = validateStaffing(value, this.maxRobots, this.ranks.length);
    this.changed = tick;
    this.reason = value.automatic ? 'Monitoring load' : 'Manual allocation';
    this.quiet = 0;
  }
  private draining(sim: Simulator) {
    let robots = 0, arms = 0;
    for (const r of sim.robots) if (!this.robot(r.id) && (r.tripId >= 0 || r.relocationId !== undefined)) robots++;
    for (const s of sim.stations) if (!this.station(s.id) && s.state !== 'idle') arms++;
    return { robots, arms };
  }
  observe(sim: Simulator, armTicks: number, late: number, oldest: number, blocked: number) {
    this.late = late;
    this.oldest = oldest;
    this.blocked = blocked;
    this.moving += armTicks;
    for (const r of sim.robots) if (r.tripId >= 0 || r.relocationId !== undefined) this.assigned++;
    const extra = this.draining(sim);
    this.possibleArms += this.current.arms + extra.arms;
    this.possibleRobots += this.current.robots + extra.robots;
    if (sim.stats.ticks % INTERVAL) return;
    const point = this.sample(sim);
    this.history.push(point);
    if (this.history.length > HISTORY) this.history.shift();
    this.lastOrders = sim.stats.ordersCreated;
    this.lastShipped = sim.stats.ordersShipped;
    this.assigned = this.moving = this.possibleArms = this.possibleRobots = 0;
    if (this.current.automatic && point.tick - this.changed >= INTERVAL) {
      if (sim.generator.peakDue(point.tick, INTERVAL)) {
        this.quiet = 0;
        if (this.current.robots !== this.maxRobots || this.current.arms !== this.ranks.length) {
          this.current = { ...this.current, robots: this.maxRobots, arms: this.ranks.length };
          this.reason = 'Scheduled peak';
          this.changed = point.tick;
        }
      } else this.balance(point);
    }
  }
  private sample(sim: Simulator): LoadPoint {
    const stats = sim.stats, last = this.history[this.history.length - 1];
    const report = sim.measurements.report().window;
    let assigned = 0, picking = 0, waiting = 0, outbound = 0;
    for (const r of sim.robots) if (r.tripId >= 0 || r.relocationId !== undefined) assigned++;
    for (const s of sim.stations) {
      if (s.arm.phase !== 'rest') picking++;
      if (s.state === 'waitingPallet') waiting++;
      if (s.state === 'waitingWindow' || s.state === 'releasing') outbound++;
    }
    // Only actual units on pallets count here. Buffer stock and inbound
    // commitments have their own counters and cannot inflate the fill graph.
    let stockUnits = 0, storedUnits = 0;
    for (const p of sim.pallets) {
      stockUnits += p.remaining;
      if (p.state === 'parked') storedUnits += p.remaining;
    }
    const stockCapacity = sim.pallets.length * sim.config.palletCapacity;
    const closed = !!last && stats.ticks === last.tick;
    return { tick: stats.ticks, arrived: closed ? last.arrived : stats.ordersCreated - this.lastOrders,
      shipped: closed ? last.shipped : stats.ordersShipped - this.lastShipped,
      stockUnits, storedUnits, stockCapacity, stockFill: stockUnits / stockCapacity, storedFill: storedUnits / stockCapacity,
      stockTarget: sim.supply ? sim.supply.targetUnits / stockCapacity : null,
      open: stats.ordersCreated - stats.ordersShipped, queued: stats.ordersQueued, waitingStock: stats.ordersWaitingStock, oldest: this.oldest,
      late: this.late, blocked: this.blocked, waiting, assigned, picking, outbound,
      robots: this.current.robots, arms: this.current.arms, target: this.current.deadline, p95: report.p95ShippingTicks,
      robotLoad: closed ? last.robotLoad : this.assigned / Math.max(1, this.possibleRobots),
      armLoad: closed ? last.armLoad : this.moving / Math.max(1, this.possibleArms) };
  }
  private balance(p: LoadPoint) {
    const { robots, arms } = this.current;
    const pressure = p.queued > 0 || p.late > 0 || (p.p95 ?? 0) > p.target;
    let nextRobots = robots, nextArms = arms;
    const robotStep = Math.max(1, Math.ceil(this.maxRobots / 10));
    const armStep = Math.max(1, Math.ceil(this.ranks.length / 10));
    if (p.robotLoad > .82 || (pressure && p.robotLoad > .65)) nextRobots = Math.min(this.maxRobots, robots + robotStep);
    if (p.queued > p.waitingStock || (pressure && p.armLoad > .55)) nextArms = Math.min(this.ranks.length, arms + armStep);
    this.quiet = pressure || p.oldest >= p.target * .8 ? 0 : this.quiet + 1;
    if (this.quiet >= 3) {
      if (p.robotLoad < .48) nextRobots = Math.max(1, robots - Math.min(robotStep, Math.ceil(robots / 5)));
      if (p.armLoad < .28 && p.waiting < arms / 3) nextArms = Math.max(1, arms - Math.min(armStep, Math.ceil(arms / 5)));
    }
    if (robots === nextRobots && arms === nextArms) return;
    this.current = { ...this.current, robots: nextRobots, arms: nextArms };
    this.changed = p.tick;
    this.reason = this.quiet >= 3 ? 'Released spare capacity' : p.queued ? 'Queue growing' : 'High utilization';
    this.quiet = 0;
  }
  report(sim: Simulator): OperationsReport {
    const extra = this.draining(sim);
    return { settings: { ...this.current }, history: this.history.slice(), now: this.sample(sim),
      inbound: sim.supply?.buffer.report(),
      changed: this.changed, reason: this.reason, drainingArms: extra.arms, drainingRobots: extra.robots,
      enabled: this.ranks.flatMap((_, id) => this.station(id) ? [id] : []) };
  }
}

import type { DemandTransition, Pallet, SimConfig } from './types.ts';

export type InboundSettings = { capacity: number; leadTicks: number; interval: number; targetFill?: number };
export const DEFAULT_INBOUND = { capacity: 6000, leadTicks: 200, interval: 3250, targetFill: 80 } satisfies InboundSettings;

export function validateInbound(settings: InboundSettings, palletSize = 12): InboundSettings {
  const valid = (n: number, min: number) => Number.isSafeInteger(n) && n >= min && n <= 1_000_000;
  if (!settings || !valid(settings.capacity, palletSize) || !valid(settings.leadTicks, 0) || !valid(settings.interval, 1))
    throw new RangeError('Check the buffer size, delivery delay and reorder interval. Capacity must fit one pallet.');
  const targetFill = settings.targetFill === undefined ? DEFAULT_INBOUND.targetFill : settings.targetFill;
  if (!valid(targetFill, 1) || targetFill > 100) throw new RangeError('Pallet stock target must be between 1 and 100%.');
  return { capacity: settings.capacity, leadTicks: settings.leadTicks, interval: settings.interval, targetFill };
}

type Batch = { product: number; units: number; ordered: number; due: number | null };
type Event = (kind: 'ordered' | 'reserved' | 'arrived', batch: Readonly<Batch>) => void;

// Stock assigned to a robot stays on hand until the pallet is physically filled.
// A shipment reserves capacity exactly once, before its lead time starts.
export class InboundBuffer {
  readonly settings: InboundSettings;
  readonly received: number[];
  private readonly stock: number[];
  private readonly held: number[];
  private readonly eligible: number[];
  private readonly batches: Batch[] = [];
  private used = 0;
  private reserved = 0;

  readonly products: number;
  readonly palletSize: number;
  private readonly event?: Event;
  constructor(settings: InboundSettings, products: number, palletSize = 12, event?: Event) {
    this.products = products;
    this.palletSize = palletSize;
    this.event = event;
    this.settings = validateInbound(settings, palletSize);
    this.stock = Array(products).fill(0);
    this.held = Array(products).fill(0);
    this.received = Array(products).fill(0);
    this.eligible = Array(products).fill(0);
  }
  // Includes orders waiting for space as well as shipments in transit.
  get onOrder() { return this.batches.reduce((units, b) => units + b.units, 0); }
  get hasStock() { return this.used > 0; }
  get free() { return this.settings.capacity - this.used - this.reserved; }
  get waitingForSpace() { return this.batches.some(batch => batch.due === null); }
  available(product: number) { return this.stock[product] - this.held[product]; }
  canOrder(product: number, tick: number) {
    return tick >= this.eligible[product] && !this.batches.some(b => b.product === product);
  }
  order(product: number, units: number, tick: number) {
    if (!Number.isSafeInteger(units) || units < 1 || units > this.settings.capacity || !Number.isInteger(product)
      || product < 0 || product >= this.products) throw new RangeError('Invalid inbound batch');
    if (!this.canOrder(product, tick)) return false;
    const batch = { product, units, ordered: tick, due: null };
    this.batches.push(batch);
    this.eligible[product] = tick + this.settings.interval;
    this.event?.('ordered', batch);
    this.advance(tick);
    return true;
  }
  advance(tick: number) {
    for (const batch of this.batches) {
      if (batch.due !== null || batch.units > this.free) continue;
      this.reserved += batch.units;
      batch.due = tick + this.settings.leadTicks;
      this.event?.('reserved', batch);
    }
    while (this.batches.length) {
      const i = this.batches.findIndex(b => b.due !== null && b.due <= tick);
      if (i === -1) break;
      const [b] = this.batches.splice(i, 1);
      this.reserved -= b.units;
      this.used += b.units;
      this.received[b.product] += b.units;
      this.stock[b.product] += b.units;
      this.event?.('arrived', b);
    }
  }
  private checkLoad(units: number) {
    if (!Number.isSafeInteger(units) || units <= 0 || units > this.palletSize) throw new RangeError('Invalid refill quantity');
  }
  claim(product: number, units = this.palletSize) {
    this.checkLoad(units);
    if (!(this.available(product) >= units)) throw new Error('Insufficient inbound stock');
    this.held[product] += units;
  }
  load(product: number, tick: number, units = this.palletSize) {
    this.checkLoad(units);
    if (!(this.held[product] >= units)) throw new Error('Missing inbound reservation');
    this.held[product] -= units;
    this.stock[product] -= units;
    this.used -= units;
    this.advance(tick);
  }
  report() {
    return { capacity: this.settings.capacity, used: this.used, reserved: this.reserved, free: this.free,
      stock: this.stock.slice(), held: this.held.slice(), batches: this.batches.map(b => ({ ...b })) };
  }
  check(reloaded: readonly number[]) {
    const problems: string[] = [];
    if (this.free < 0 || this.used !== this.stock.reduce((a, b) => a + b, 0)
      || this.reserved !== this.batches.reduce((n, b) => n + (b.due === null ? 0 : b.units), 0))
      problems.push('Inbound capacity mismatch');
    for (let i = 0; i < this.products; i++) {
      if (this.held[i] < 0 || this.available(i) < 0 || this.received[i] !== this.stock[i] + reloaded[i])
        problems.push('Inbound inventory mismatch for SKU ' + i);
    }
    return problems;
  }
}

const REVIEW = 25;
const PICKUP_MARGIN = 250; // Time to find a compatible pallet and collect the batch.
const PUTAWAY_TICKS = 80; // Planning allowance for transferring a delivery onto pallets.
const sum = (total: number, n: number) => total + n;

export class Supply {
  readonly buffer: InboundBuffer;
  readonly targetUnits: number;
  private readonly history: { tick: number; units: number[] }[] = [];
  private readonly window: number;
  private prior: number[];
  private ramp?: DemandTransition & { from: number[] };
  private readonly initial: number[];
  private rate: number[];
  private readonly priority: number[];
  private readonly flow: boolean;
  private uniform: boolean;

  constructor(config: SimConfig, initial: readonly number[], mix: readonly number[], event: Event) {
    this.flow = config.orderStrategy === 'flow';
    this.uniform = config.demandPreset === 'uniform';
    this.buffer = new InboundBuffer(config.inbound!, config.productCount, config.palletCapacity, event);
    const { interval, targetFill } = this.buffer.settings;
    // Generated pallets are full. A custom layout may start with partially stocked pallets.
    const capacity = config.initialPallets ? config.initialPallets.length * config.palletCapacity : initial.reduce(sum, 0);
    this.targetUnits = capacity * (targetFill ?? DEFAULT_INBOUND.targetFill) / 100;
    this.window = Math.ceil(Math.max(1000, Math.min(5000, interval)) / REVIEW) * REVIEW;
    this.initial = initial.slice();
    this.prior = mix.map(units => units * config.orderRate / 1000);
    this.rate = this.prior;
    this.priority = initial.map((_, i) => i);
  }

  // A new order stream supersedes the previous forecast, not the inventory
  // ledger. Historical orders still count in net, even if they are unfilled.
  reforecast(tick: number, demand: readonly number[], mix: readonly number[], orderRate: number,
    transition?: DemandTransition, uniform = false) {
    this.uniform = uniform;
    const next = mix.map(units => units * orderRate / 1000);
    if (!this.ramp && next.every((value, i) => value === this.prior[i])) return;
    const from = this.ramp ? this.project(tick) : this.rate;
    this.ramp = transition && { ...transition, from };
    this.prior = next;
    this.history.length = 0;
    this.history.push({ tick, units: demand.slice() });
  }

  private project(tick: number) {
    const { from, start, end } = this.ramp!;
    const progress = Math.min(1, Math.max(0, (tick - start) / (end - start)));
    return from.map((value, i) => value + (this.prior[i] - value) * progress);
  }

  // Estimate a full replenishment cycle from past orders. Fill only missing
  // history with the starting basket mix, without consulting the future trace.
  private rates(tick: number, demand: readonly number[]) {
    // Lead the demand shift by looking to the middle of the next supply
    // cycle. Do not let transient sales depress the post-transition forecast.
    if (this.ramp) {
      if (tick < this.ramp.end) return this.project(tick + this.buffer.settings.interval / 2);
      this.ramp = undefined;
      this.history.length = 0;
    }
    this.history.push({ tick, units: demand.slice() });
    while (this.history[0].tick < tick - this.window) this.history.shift();
    const oldest = this.history[0];
    const missing = this.window - (tick - oldest.tick);
    return this.prior.map((prior, i) => (demand[i] - oldest.units[i] + missing * prior) / this.window);
  }

  review(tick: number, demand: readonly number[]) {
    this.buffer.advance(tick);
    if (tick % REVIEW !== 0) return;
    const { palletSize, settings: { capacity, interval, leadTicks } } = this.buffer;
    const maxBatch = Math.floor(capacity / palletSize) * palletSize;
    const observed = this.rates(tick, demand);
    // For equal popularity, pool noisy per-SKU estimates. Keep the observed
    // aggregate load and the exact inventory ledger for each product. Never
    // flatten the old mix during a live transition.
    const pool = this.flow && this.uniform && !this.ramp;
    const mean = observed.reduce(sum, 0) / observed.length;
    const rate = pool ? observed.map(r => r * .25 + mean * .75) : observed;
    this.rate = rate;
    const totalRate = rate.reduce(sum, 0);
    // Customer demand is deducted exactly once, including unfilled orders.
    const net = this.initial.map((units, i) => units + this.buffer.received[i] - demand[i]);
    let position = net.reduce(sum, 0) + this.buffer.onOrder;

    // Average cycle stock is half a batch. Allocate the remaining target to
    // safety stock, first protecting slow sellers, then in proportion to demand.
    const reserve = rate.map(r => Math.min(2 * palletSize, r * interval * .6));
    const extra = this.targetUnits - totalRate * interval / 2 - reserve.reduce(sum, 0);
    const cover = Math.max(PICKUP_MARGIN, totalRate ? extra / totalRate : 0);
    const floor = rate.map((r, i) => r * (leadTicks + PICKUP_MARGIN) + reserve[i]);
    const due = net.map((units, i) => (units - floor[i]) / Math.max(.0001, rate[i]));
    this.priority.sort((a, b) => due[a] - due[b] || a - b);

    // Place an early order only if it brings projected stock closer to the
    // target. Count it immediately so equally popular SKUs do not all fire at once.
    const target = this.targetUnits + totalRate * (leadTicks + PUTAWAY_TICKS);
    for (const i of this.priority) {
      if (!this.buffer.canOrder(i, tick) || (net[i] >= 0 && !rate[i])) continue;
      const cycle = rate[i] * interval;
      // One isolated manual request is not evidence of a warehouse-sized stream.
      const sporadic = !this.prior[i] && cycle < palletSize;
      const safety = sporadic ? Math.min(cover, interval) : cover;
      // Allow for order-size variance over a long lockout. The target
      // still gates purchasing and a whole shipment must fit before transit.
      const upper = rate[i] * (leadTicks + safety) + reserve[i] + cycle * (pool ? 1.06 : 1);
      const amount = Math.min(maxBatch, Math.ceil((upper - net[i]) / palletSize) * palletSize);
      if (amount <= 0) continue;
      // Avoid starting a long cooldown for a small top-up. An imminent
      // shortage overrides the aggregate target, never the physical limits.
      if (net[i] > floor[i] && (sporadic || amount < cycle * .4 || position + amount / 2 > target)) continue;
      if (this.buffer.order(i, amount, tick)) position += amount;
    }

    // Put away what is scarce on pallets. Unclaimed buffer stock cannot be
    // picked for a customer. A load already claimed by a robot is on its way.
    const available = net.map((n, i) => (n - this.buffer.available(i)) / Math.max(.0001, rate[i]));
    this.priority.sort((a, b) => available[a] - available[b] || a - b);
  }

  nextProduct() {
    const { buffer } = this;
    return this.priority.find(i => buffer.available(i) >= buffer.palletSize)
      ?? (buffer.waitingForSpace ? this.priority.find(i => buffer.available(i) > 0) : undefined);
  }

  // An empty pallet can switch SKU. Otherwise its remaining units stay on
  // board. A batch fragment can be moved too when it blocks a new delivery.
  refillUnits(pallet: Pallet, product: number, blocked: boolean) {
    if (pallet.remaining && pallet.product !== product) return 0;
    const room = this.buffer.palletSize - pallet.remaining;
    const available = this.buffer.available(product);
    if (blocked) return Math.min(room, available);
    return room >= this.buffer.palletSize / 2 && available >= room ? room : 0;
  }

  // Only divert a returning robot for near-empty loads. Larger top-ups
  // use spare robots after all possible customer visits have been issued.
  onReturn(pallet: Pallet) {
    if (pallet.remaining > 2) return;
    const product = pallet.remaining ? pallet.product : this.nextProduct();
    if (product === undefined) return;
    const units = this.refillUnits(pallet, product, this.buffer.waitingForSpace);
    if (units > 0) return { product, units };
  }
}

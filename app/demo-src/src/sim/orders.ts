import { DEFAULT_PRODUCT_COUNT, productCount, type ProductIndex } from './catalog.ts';
import { mulberry32, pickInt, pickWeighted, type Random } from './rng.ts';
import type { DemandSettings, DemandTransition, Flow, SimConfig } from './types.ts';

export type LineSpec = { readonly product: ProductIndex; readonly quantity: number };

export type NormalizedLines = { readonly ok: true; readonly lines: readonly LineSpec[] } | { readonly ok: false; readonly reason: string };

/** Merge duplicates and validate an order against the catalog and the box capacity (03.1). */
export function normalizeLines(
  input: ReadonlyArray<{ readonly product: ProductIndex; readonly quantity: number }>,
  config: Pick<SimConfig, 'boxCapacity' | 'orderLineMaxUnits' | 'productCount' | 'orderMaxLines' | 'orderMaxUnits'>,
  catalogSize = Math.min(config.productCount, productCount()),
): NormalizedLines {
  if (!Array.isArray(input)) return { ok: false, reason: 'Expected a list of products' };
  const merged = new Map<ProductIndex, number>();
  for (const line of input) {
    if (!line || typeof line !== 'object') return { ok: false, reason: 'Invalid order line' };
    if (!Number.isInteger(line.product) || line.product < 0 || line.product >= catalogSize) {
      return { ok: false, reason: `Unknown product index ${line.product}` };
    }
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      return { ok: false, reason: `Quantity for product ${line.product} must be a positive integer` };
    }
    merged.set(line.product, (merged.get(line.product) ?? 0) + line.quantity);
  }
  if (merged.size === 0) return { ok: false, reason: 'The order is empty' };
  const maxLines = Math.min(5, config.orderMaxLines);
  if (merged.size > maxLines) return { ok: false, reason: 'Too many product types: ' + merged.size + ' > ' + maxLines };
  const maxQuantity = Math.min(4, config.orderLineMaxUnits);
  const maxUnits = Math.min(18, config.orderMaxUnits, config.boxCapacity);
  // Keep each type's first position. Sorting changes dispatch order, even
  // with the same seed, and would make the replay differ from the live run.
  const lines = Array.from(merged, ([product, quantity]) => ({ product, quantity }));
  const total = lines.reduce((sum, line) => sum + line.quantity, 0);
  if (total > maxUnits) {
    return { ok: false, reason: `The order needs ${total} units but the limit is ${maxUnits}` };
  }
  if (lines.some((line) => line.quantity > maxQuantity)) {
    return { ok: false, reason: `A merged line exceeds the per-line limit ${maxQuantity}` };
  }
  return { ok: true, lines };
}

const PRESETS = new Set(['uniform', 'manual', 'weighted', 'pareto', 'bestseller', 'switch',
  'overlap-high', 'overlap-mid', 'overlap-low']);

/** Authoritative constraints shared between form, generator, command and timed-file inputs. */
export const ORDER_LIMITS = {
  productCount: DEFAULT_PRODUCT_COUNT, orderLineMaxUnits: 4, orderMaxLines: 5, orderMaxUnits: 18, boxCapacity: 18,
};

/** The manual preset is order entry only; weighted explicitly enables custom weights. */
export function demandWeights(preset: SimConfig['demandPreset'], manual: readonly number[], count: number, switched = false): number[] {
  const weights = new Array<number>(count).fill(1);
  if (preset === 'manual') return weights.fill(0);
  if (preset === 'weighted') {
    for (let index = 0; index < count; index++) {
      const value = manual[index] ?? 0;
      if (!Number.isFinite(value) || value < 0) throw new RangeError('Weights must be finite and non-negative');
      weights[index] = value;
    }
    if (!Number.isFinite(weights.reduce((a, b) => a + b, 0))) throw new RangeError('Weights are too large');
    return weights;
  }
  if (preset === 'bestseller' || preset === 'switch') {
    weights.fill(0.5 / Math.max(1, count - 1));
    weights[preset === 'switch' && switched && count > 1 ? 1 : 0] = 0.5;
    return weights;
  }
  // All SKUs retain positive support. The sampler uses the exact same RNG
  // draws for order times, line counts and quantities across these profiles.
  if (preset === 'overlap-high' || preset === 'overlap-mid') {
    return weights.fill(preset === 'overlap-high' ? 64 : 5, 0, Math.min(4, count));
  }
  if (preset === 'pareto') {
    const shares = [35, 20, 15, 10, 8, 6, 4, 2, 1, 1, 1, 1];
    for (let index = 0; index < count; index++) weights[index] = shares[index] ?? 1;
    return weights;
  }
  return weights;
}

/** Weighted sampling without replacement of distinct products for one order. */
export function sampleOrderLines(random: Random, config: SimConfig, weights: readonly number[]): LineSpec[] {
  const available = weights.filter((weight) => weight > 0).length;
  if (available === 0) return [];
  const maxUnits = Math.min(18, config.orderMaxUnits, config.boxCapacity);
  const maxLines = Math.min(5, config.orderMaxLines, maxUnits);
  const minLines = Math.min(config.orderMinLines, maxLines);
  const lineCount = Math.min(available, minLines + pickInt(random, maxLines - minLines + 1));
  for (let attempt = 0; attempt < 32; attempt++) {
    const remaining = weights.slice();
    const lines: LineSpec[] = [];
    for (let index = 0; index < lineCount; index++) {
      const product = pickWeighted(random, remaining);
      if (product < 0) break;
      remaining[product] = 0;
      lines.push({ product, quantity: 1 + pickInt(random, Math.min(4, config.orderLineMaxUnits)) });
    }
    const normalized = normalizeLines(lines, config);
    if (normalized.ok && normalized.lines.length === lineCount) return [...normalized.lines];
  }
  // A pathological RNG can repeatedly overshoot the unit cap. Generate a
  // fresh, legal candidate of the same size, never crop a submitted order.
  const fallback = normalizeLines(weights.flatMap((weight, product) =>
    weight > 0 ? [{ product, quantity: 1 }] : []).slice(0, lineCount), config);
  if (!fallback.ok) throw new RangeError(fallback.reason);
  return [...fallback.lines];
}

export const BASE_FLOW: Flow = {
  profile: 'steady', start: 500, duration: 250, period: 1000, peakRate: 360,
  minLines: 2, maxLines: 5, unitsPerLine: 4,
};

export function validateFlow(flow: Flow): Flow {
  const inRange = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max;
  if (!flow || !['steady', 'peak', 'waves'].includes(flow.profile)
    || !inRange(flow.start, 0, 1e9) || !inRange(flow.duration, 1, 1e9)
    || !inRange(flow.period, 1, 1e9) || (flow.profile === 'waves' && flow.period <= flow.duration)
    || !inRange(flow.peakRate, 0, 100000)) throw new RangeError('Check peak rate, start, duration and repeat interval.');
  if (!inRange(flow.minLines, 1, 5) || !inRange(flow.maxLines, flow.minLines, 5)
    || !inRange(flow.unitsPerLine, 1, 4)) throw new RangeError('Use 1–5 distinct items and 1–4 units per item.');
  return { ...flow };
}

export function rateAt(base: number, flow: Flow | undefined, tick: number): number {
  if (!flow || flow.profile === 'steady' || tick < flow.start) return base;
  const elapsed = tick - flow.start;
  return (flow.profile === 'waves' ? elapsed % flow.period : elapsed) < flow.duration ? flow.peakRate : base;
}

/** Deterministic order stream. Arrivals depend only on the order RNG and the tick. */
export class OrderGenerator {
  private readonly config: SimConfig;
  private readonly random: Random;
  private weights: readonly number[];
  private alternate: readonly number[] | null = null;
  private switchTick = 1000;
  private preset: SimConfig['demandPreset'];
  private rate = 0;
  private flow?: Flow;
  private basket: SimConfig;
  private readonly chooseProfile: Random;
  private ramp?: DemandTransition & {
    rate: number;
    sources: { share: number; basket: SimConfig; weights: readonly number[] }[];
  };

  constructor(config: SimConfig, random: Random, weights?: readonly number[]) {
    this.config = config;
    this.basket = config;
    this.random = random;
    this.chooseProfile = mulberry32(config.seed ^ 0x517cc1b7);
    this.weights = [];
    this.preset = config.demandPreset;
    this.configure(config);
    if (weights) this.weights = weights.slice();
  }

  configure(next: DemandSettings, tick = 0, duration = 0): boolean {
    if (!Number.isSafeInteger(duration) || duration < 0 || duration > 1_000_000) {
      throw new RangeError('Use 0–1000000 ticks for the demand transition.');
    }
    if (!PRESETS.has(next.demandPreset)) throw new RangeError('Invalid demand preset');
    const changeAt = next.demandSwitchTick ?? 1000;
    if (!Number.isSafeInteger(changeAt) || changeAt < 0) throw new RangeError('Invalid switch tick');
    if (!Array.isArray(next.demandWeights)) throw new RangeError('Invalid demand weights');
    const weights = demandWeights(next.demandPreset, next.demandWeights, this.config.productCount);
    const flow = next.flow && validateFlow(next.flow);
    if (flow && (flow.maxLines > this.config.orderMaxLines || flow.unitsPerLine > this.config.orderLineMaxUnits))
      throw new RangeError('Basket exceeds the scenario limit.');
    const sameFlow = this.flow && flow
      ? (Object.keys(BASE_FLOW) as (keyof Flow)[]).every(key => flow[key] === this.flow![key])
      : this.flow === flow;
    const sameDuration = !this.ramp || tick >= this.ramp.end || this.ramp.end - this.ramp.start === duration;
    if (sameDuration && sameFlow && this.preset === next.demandPreset && this.rate === next.orderRate
      && this.switchTick === changeAt && weights.every((w, i) => w === this.weights[i])) return false;

    // Freeze the actual mix at the edit tick. A second edit blends from that
    // mix, even when the previous transition was still in progress.
    const rate = this.currentRate(tick);
    const share = this.progress(tick);
    const sources = this.ramp && share < 1
      ? this.ramp.sources.map(s => ({ ...s, share: s.share * (1 - share) })).filter(s => s.share > Number.EPSILON)
      : [];
    if (share > 0) sources.push({ share, basket: this.basket, weights: this.weightsAt(tick) });
    this.setRate(next.orderRate);
    this.ramp = duration && rate && next.demandPreset !== 'manual' && weights.some(w => w > 0)
      ? { start: tick, end: tick + duration, rate, sources } : undefined;
    this.flow = flow;
    this.basket = flow ? { ...this.config, orderMinLines: flow.minLines, orderMaxLines: flow.maxLines,
      orderLineMaxUnits: flow.unitsPerLine } : this.config;
    this.weights = weights;
    this.alternate = next.demandPreset === 'switch'
      ? demandWeights('switch', [], this.config.productCount, true) : null;
    this.switchTick = changeAt;
    this.preset = next.demandPreset;
    return true;
  }

  transition(tick: number): DemandTransition | undefined {
    const r = this.ramp;
    return r && tick < r.end ? { start: r.start, end: r.end } : undefined;
  }

  private progress(tick: number): number {
    const r = this.ramp;
    return r ? Math.min(1, Math.max(0, (tick - r.start) / (r.end - r.start))) : 1;
  }

  weightsAt(tick: number): readonly number[] {
    return this.alternate && tick >= this.switchTick ? this.alternate : this.weights;
  }

  settings(tick: number): DemandSettings {
    return {
      demandPreset: this.preset, demandWeights: [...this.weightsAt(tick)],
      demandSwitchTick: this.switchTick, orderRate: this.rate,
      ...(this.flow && { flow: { ...this.flow } }),
    };
  }

  setRate(ratePerThousand: number): void {
    if (!Number.isFinite(ratePerThousand) || ratePerThousand < 0 || ratePerThousand > 100_000) {
      throw new RangeError('Rate must be between 0 and 100000 orders per 1000 ticks');
    }
    this.rate = ratePerThousand;
  }

  /** Stochastic rounding: E[N] = rate/1000, not a truncated geometric series. */
  currentRate(tick: number): number {
    const target = this.weights.some(weight => weight > 0) ? rateAt(this.rate, this.flow, tick) : 0;
    const r = this.ramp;
    return r && tick < r.end ? r.rate + (target - r.rate) * this.progress(tick) : target;
  }

  // The announced schedule is available to the operator. No future orders are inspected.
  peakDue(tick: number, lead: number): boolean {
    const f = this.flow;
    if (!f || f.profile === 'steady' || f.peakRate <= this.rate || this.preset === 'manual') return false;
    if (tick < f.start) return f.start - tick <= lead;
    const elapsed = tick - f.start;
    return f.profile === 'peak' ? elapsed < f.duration
      : elapsed % f.period < f.duration || f.period - elapsed % f.period <= lead;
  }

  arrivals(tick = 0): number {
    const expected = this.currentRate(tick) / 1000;
    const whole = Math.floor(expected);
    const fraction = expected - whole;
    return whole + Number(fraction > 0 && this.random() < fraction);
  }

  // Independent sampling keeps the real stream reproducible across live edits.
  expectedUnits(tick: number): number[] {
    const random = mulberry32(0x9f82eaa1);
    const mix = Array<number>(this.config.productCount).fill(0);
    const weights = this.weightsAt(tick);
    for (let n = 0; n < 1024; n++) {
      for (const line of sampleOrderLines(random, this.basket, weights)) mix[line.product] += line.quantity / 1024;
    }
    return mix;
  }

  next(tick: number): LineSpec[] {
    // Mix whole baskets. Interpolating raw SKU weights would distort the
    // transition between profiles with very different weight sums.
    if (this.ramp && tick < this.ramp.end) {
      const old = 1 - this.progress(tick);
      let choice = this.chooseProfile();
      for (const source of this.ramp.sources) {
        choice -= source.share * old;
        if (choice < 0) return sampleOrderLines(this.random, source.basket, source.weights);
      }
    }
    return sampleOrderLines(this.random, this.basket, this.weightsAt(tick));
  }
}

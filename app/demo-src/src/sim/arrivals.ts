import { findProductIndex, productCode } from './catalog.ts';
import { normalizeLines, OrderGenerator, type LineSpec, type NormalizedLines } from './orders.ts';
import { mulberry32 } from './rng.ts';
import type { SimConfig, TimedOrder } from './types.ts';

type Source = NonNullable<TimedOrder['source']>;
type Entry = { tick: number; source: Source; lines: readonly LineSpec[] };

/** No coercion at the JSON/worker boundary. Merge only well-formed positive integer rows. */
export function parseOrderLines(input: unknown, limits: Parameters<typeof normalizeLines>[1]): NormalizedLines {
  if (!Array.isArray(input)) return { ok: false, reason: 'Expected a list of products' };
  const numeric: LineSpec[] = [];
  for (const row of input) {
    if (!row || typeof row !== 'object' || ('product' in row) === ('code' in row)) {
      return { ok: false, reason: 'Specify exactly one product index or code per line' };
    }
    const product = 'product' in row ? row.product : findProductIndex(row.code);
    numeric.push({ product, quantity: row.quantity });
  }
  return normalizeLines(numeric, limits);
}

export function parseOrderText(text: string, limits: Parameters<typeof normalizeLines>[1]): NormalizedLines {
  const tokens = text.trim().split(/[\s,;]+/);
  const rows = [];
  for (const token of tokens) {
    const m = /^([a-z]+)(?:([×:*])?(\d+))?$/i.exec(token);
    if (!m) return { ok: false, reason: 'Use A×2 B×1 or A2 B1' };
    let code = m[1].toUpperCase();
    // An actual SKU wins ambiguities. Keep the legacy ASCII A×2 spelling Ax2.
    if (!m[2] && m[3] && code.endsWith('X') && findProductIndex(code) < 0) code = code.slice(0, -1);
    rows.push({ code, quantity: Number(m[3] ?? 1) });
  }
  return parseOrderLines(rows, limits);
}

/**
 * Freeze demand before any compared strategy runs. Extending the horizon
 * preserves its prefix and cannot use stock, movement or dispatch state.
 */
export function generatedInputTrace(config: SimConfig, horizon: number): TimedOrder[] {
  if (!Number.isSafeInteger(horizon) || horizon < 0 || horizon > 1_000_000) {
    throw new RangeError('Horizon must be an integer from 0 to 1000000.');
  }
  const generator = new OrderGenerator(config, mulberry32(config.seed ^ 0x9e3779b9));
  const trace: TimedOrder[] = [];
  for (let tick = 0; tick < horizon; tick++) {
    for (let left = generator.arrivals(tick); left > 0; left--) {
      const row = generator.next(tick);
      if (!row.length) continue;
      if (trace.length >= 1_000_000) throw new RangeError('The generated trace has more than 1000000 orders.');
      trace.push({ tick, source: 'generated', lines: row.map(({ product, quantity }) => ({ code: productCode(product), quantity })) });
    }
  }
  return trace;
}

function asEntry(tick: number, input: unknown, config: SimConfig, source: Source = 'scheduled'): Entry {
  if (!Number.isSafeInteger(tick) || tick < 0) throw new RangeError('Tick must be a non-negative integer');
  if (source !== 'manual' && source !== 'generated' && source !== 'scheduled') throw new RangeError('Unknown input source');
  const normalized = parseOrderLines(input, config);
  if (!normalized.ok) throw new RangeError(normalized.reason);
  return { tick, source, lines: normalized.lines };
}

/**
 * Authoritative external input, independent of dispatch and of the pruned
 * entity maps. Keep only accepted rows in the log; export is explicit and
 * deep-copied. Replay is exclusive so even a recording with no rows is exact.
 */
export class Arrivals {
  readonly replay: boolean;
  readonly units: number[];
  private readonly config: SimConfig;
  private readonly pending = new Map<number, Entry[]>();
  private readonly accepted: Entry[] = [];
  private nextTicket = 0;

  constructor(config: SimConfig) {
    this.config = config;
    this.units = new Array(config.productCount).fill(0);
    this.replay = config.inputTrace !== undefined;
    if (this.replay) {
      if (!Array.isArray(config.inputTrace)) throw new RangeError('Expected an array of timed orders');
      for (const [i, row] of config.inputTrace.entries()) {
        try {
          if (!row || typeof row !== 'object') throw new RangeError('Invalid order');
          this.enqueue(asEntry(row.tick, row.lines, config, row.source));
        } catch (error) {
          throw new RangeError('Order ' + (i + 1) + ': ' + (error instanceof Error ? error.message : String(error)));
        }
      }
    }
  }

  private enqueue(entry: Entry): number {
    const batch = this.pending.get(entry.tick);
    if (batch) batch.push(entry);
    else this.pending.set(entry.tick, [entry]);
    return this.nextTicket++;
  }

  schedule(tick: number, lines: readonly LineSpec[], now: number): number {
    if (this.replay) throw new RangeError('Replay does not accept additional orders');
    if (tick < now) throw new RangeError('The scheduled tick is in the past');
    return this.enqueue(asEntry(tick, lines, this.config));
  }

  due(tick: number): readonly Entry[] {
    const entries = this.pending.get(tick);
    this.pending.delete(tick);
    return entries ?? [];
  }

  record(tick: number, lines: readonly LineSpec[], source: Source): void {
    this.accepted.push({ tick, source, lines });
    for (const line of lines) this.units[line.product] += line.quantity;
  }

  export(): TimedOrder[] {
    return this.accepted.map(({ tick, source, lines }) => ({
      tick, source, lines: lines.map(({ product, quantity }) => ({ code: productCode(product), quantity })),
    }));
  }
}

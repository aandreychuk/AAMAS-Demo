import type { ProductIndex } from './catalog.ts';
import type { GridMap } from './grid.ts';
import type { LineSpec } from './orders.ts';
import type { Cell, Pallet, ParkingChoice, ParkingPopularityRank, ParkingPopularityState, StorageLocation } from './types.ts';

export const DEFAULT_POPULARITY_WINDOW_TICKS = 300;
export const MAX_POPULARITY_WINDOW_TICKS = 10_000;

// A staged pallet occupies a storage cell until the approach is clear.
// Reserve at most one fifth of spare space (at least one cell if available).
export function stagingCapacity(spare: number): number {
  return spare > 0 ? Math.max(1, Math.floor(spare / 5)) : 0;
}

export function popularityWindow(value: number | undefined): number {
  const ticks = value === undefined ? DEFAULT_POPULARITY_WINDOW_TICKS : value;
  if (!Number.isSafeInteger(ticks) || ticks < 1 || ticks > MAX_POPULARITY_WINDOW_TICKS) {
    throw new RangeError('Popularity window must be 1–' + MAX_POPULARITY_WINDOW_TICKS + ' ticks');
  }
  return ticks;
}

/** One bucket per tick, independent of how many orders arrived or are still open. */
class DemandWindow {
  private readonly buckets: Float64Array;
  readonly totals: number[];
  readonly length: number;
  private readonly products: number;
  tick = -1;

  constructor(length: number, products: number) {
    this.length = length;
    this.products = products;
    this.buckets = new Float64Array(length * products);
    this.totals = new Array(products).fill(0);
  }

  advance(tick: number): void {
    if (tick >= this.tick + this.length) {
      this.buckets.fill(0);
      this.totals.fill(0);
    } else {
      for (let expired = this.tick + 1; expired <= tick; expired++) {
        const offset = (expired % this.length) * this.products;
        for (let product = 0; product < this.products; product++) {
          this.totals[product] -= this.buckets[offset + product];
          this.buckets[offset + product] = 0;
        }
      }
    }
    this.tick = tick;
  }

  record(lines: readonly LineSpec[]): void {
    const offset = (this.tick % this.length) * this.products;
    for (const { product, quantity } of lines) {
      this.buckets[offset + product] += quantity;
      this.totals[product] += quantity;
    }
  }

  reset(): void {
    this.buckets.fill(0);
    this.totals.fill(0);
    this.tick = -1;
  }
}

/** Fixed minimum loaded distance from any packing station via permanent
 * aisles: leave the station through its approach, then enter the slot last.
 * A free corner of the storage grid never creates a shortcut in this ranking.
 */
function stationDistances(map: GridMap, slots: readonly StorageLocation[], stations: readonly Cell[],
  approaches: ReadonlyMap<Cell, Cell> | undefined, dense: boolean): Int32Array {
  const aisle = (cell: Cell): boolean => !map.isWall(cell) && !map.isService(cell) && (dense || !map.isStorage(cell));
  const sources: Cell[] = [];
  for (const station of stations) {
    const entry = approaches?.get(station);
    if (entry !== undefined) sources.push(entry);
    else for (const adjacent of map.neighbors(station)) if (aisle(adjacent)) sources.push(adjacent);
  }
  const byCell = map.bfs(sources, aisle);
  const byId = new Int32Array(slots.length);
  for (const { id, cell } of slots) {
    let best = dense && byCell[cell] >= 0 ? byCell[cell] + 1 : Infinity;
    for (const adjacent of map.neighbors(cell)) {
      if (byCell[adjacent] >= 0) best = Math.min(best, byCell[adjacent] + 2);
    }
    // createWarehouseMap has already guaranteed a permanent approach.
    if (!Number.isFinite(best) && !dense) throw new Error('Storage location lacks a permanent route: ' + id);
    byId[id] = Number.isFinite(best) ? best : 2147483647;
  }
  return byId;
}

/** Give each SKU one target slot per pallet plus a proportional share of spare
 * slots. Largest remainders win; ties are the catalog order, not the current demand.
 */
function zoneSizes(slots: number, palletCounts: readonly number[]): number[] {
  const total = palletCounts.reduce((sum, count) => sum + count, 0);
  const spare = slots - total;
  const sizes = palletCounts.map(count => count + Math.floor(spare * count / total));
  const order = palletCounts.map((count, product) => ({ product, remainder: (spare * count) % total }));
  order.sort((a, b) => b.remainder - a.remainder || a.product - b.product);
  const leftover = slots - sizes.reduce((sum, size) => sum + size, 0);
  for (let i = 0; i < leftover; i++) sizes[order[i].product]++;
  return sizes;
}

export class ParkingPlanner {
  private readonly distanceToStation: Int32Array;
  private readonly passing = new Set<number>();
  private readonly distanceToReload?: Int32Array;
  private readonly slotRank: Int32Array;
  private readonly palletsPerProduct: number[];
  private capacity: number[];
  private readonly demand: DemandWindow;

  constructor(map: GridMap, locations: readonly StorageLocation[], pallets: readonly Pallet[],
    stations: readonly Cell[], approaches: ReadonlyMap<Cell, Cell> | undefined, productCount: number, windowTicks: number, dense = false,
    reloads?: readonly Cell[], leavePassingSpace = false) {
    const counts = new Array<number>(productCount).fill(0);
    for (const pallet of pallets) counts[pallet.product]++;
    this.palletsPerProduct = counts;
    this.capacity = zoneSizes(locations.length, counts);
    this.distanceToStation = stationDistances(map, locations, stations, approaches, dense);
    if (reloads?.length) this.distanceToReload = stationDistances(map, locations, reloads, approaches, dense);
    if (leavePassingSpace) {
      // Prefer to keep regular gaps along opposing loaded routes, starting
      // at the packing end. Only use spare capacity, never exclude a slot.
      const spare = locations.length - pallets.length;
      let budget = spare - stagingCapacity(spare);
      const bands = new Map<number, number[]>();
      let first = Infinity;
      for (const { id } of locations) {
        const d = this.distanceToStation[id];
        first = Math.min(first, d);
        const band = bands.get(d);
        if (band) band.push(id); else bands.set(d, [id]);
      }
      for (const d of [...bands.keys()].sort((a, b) => a - b)) {
        if ((d - first) % 4 !== 0) continue;
        const band = bands.get(d)!;
        if (band.length > budget) break;
        for (const id of band) this.passing.add(id);
        budget -= band.length;
      }
    }
    this.slotRank = new Int32Array(locations.length);
    const byDistance = [...locations].sort((a, b) => this.distanceToStation[a.id] - this.distanceToStation[b.id] || a.id - b.id);
    byDistance.forEach(({ id }, index) => { this.slotRank[id] = index; });
    this.demand = new DemandWindow(windowTicks, productCount);
  }

  advance(tick: number): void { this.demand.advance(tick); }
  recount(pallets: readonly Pallet[]): void {
    this.palletsPerProduct.fill(0);
    for (const p of pallets) this.palletsPerProduct[p.product]++;
    this.capacity = zoneSizes(this.slotRank.length, this.palletsPerProduct);
  }
  accept(lines: readonly LineSpec[]): void { this.demand.record(lines); }
  reset(): void { this.demand.reset(); }

  private ranking(): ParkingPopularityRank[] {
    const ranking = this.demand.totals.map((units, product) => ({
      product, units, pallets: this.palletsPerProduct[product], zoneStart: 0, zoneEnd: 0,
    }));
    // A SKU can temporarily lose all its pallets after a refill changes their contents.
    ranking.sort((a, b) => b.units * Math.max(1, a.pallets) - a.units * Math.max(1, b.pallets) || a.product - b.product);
    let offset = 0;
    for (const row of ranking) {
      row.zoneStart = offset;
      row.zoneEnd = offset += this.capacity[row.product];
    }
    return ranking;
  }

  private zone(locationId: number, ranking: readonly ParkingPopularityRank[]): ParkingPopularityRank {
    const rank = this.slotRank[locationId];
    return ranking.find(row => rank < row.zoneEnd)!;
  }

  state(locations: readonly StorageLocation[], pallets: readonly Pallet[]): ParkingPopularityState {
    const ranking = this.ranking();
    let coldInHotZones = 0;
    if (ranking[0].units > 0) {
      for (const { id, palletId } of locations) {
        if (palletId >= 0 && this.demand.totals[pallets[palletId].product] === 0 && this.zone(id, ranking).units > 0) coldInHotZones++;
      }
    }
    return {
      windowTicks: this.demand.length,
      fromTick: Math.max(0, this.demand.tick - this.demand.length + 1),
      toTick: this.demand.tick,
      ranking,
      coldInHotZones,
    };
  }

  /** Return candidates that are physically usable *now*. The nearest member of
   * the SKU's preferred zone wins; if none is legal, use the nearest legal
   * slot anywhere. Existing pallets and all prior reservations are untouched.
   */
  select(locations: readonly StorageLocation[], distances: Int32Array, product: ProductIndex,
    popularity: ParkingPopularityState | undefined, next?: 'inbound' | 'packing', stationFirst = false): { selected: ParkingChoice | undefined; preferred: boolean; choices: ParkingChoice[] } {
    let nearest: ParkingChoice | undefined;
    let preferred: ParkingChoice | undefined;
    const choices: ParkingChoice[] = [];
    const future = next === 'inbound' ? this.distanceToReload : next === 'packing' ? this.distanceToStation : undefined;
    // For replenishment, include the next pickup and loaded leg in the placement estimate.
    const score = (p: ParkingChoice) => p.cost + 2 * (future?.[p.locationId] ?? 0);
    const better = (candidate: ParkingChoice, old: ParkingChoice | undefined) => {
      if (!old) return true;
      if (candidate.passingSpace !== old.passingSpace) return !candidate.passingSpace;
      if (stationFirst && candidate.stationDistance !== old.stationDistance) {
        return (candidate.stationDistance ?? Infinity) < (old.stationDistance ?? Infinity);
      }
      return score(candidate) < score(old) || (score(candidate) === score(old) && candidate.locationId < old.locationId);
    };
    for (const { id, cell, palletId, reservedBy, bufferBy } of locations) {
      const cost = distances[cell];
      if (palletId >= 0 || reservedBy >= 0 || bufferBy !== undefined || cost < 0) continue;
      const choice: ParkingChoice = popularity || stationFirst
        ? { locationId: id, cost, stationDistance: this.distanceToStation[id],
          ...(popularity ? { zoneProduct: this.zone(id, popularity.ranking).product } : {}) }
        : { locationId: id, cost, ...(this.passing.has(id) && { passingSpace: true }) };
      choices.push(choice);
      if (better(choice, nearest)) nearest = choice;
      if (choice.zoneProduct === product && better(choice, preferred)) preferred = choice;
    }
    return { selected: preferred ?? nearest, preferred: preferred !== undefined, choices };
  }
}

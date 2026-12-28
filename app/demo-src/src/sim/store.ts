import type { Box, Order, Pallet, Robot, Station, StorageLocation, Trip } from './types.ts';
import type { SimDelta, SimSnapshot } from './world.ts';
import type { DashboardTelemetry } from './statistics.ts';

type Id = { readonly id: number };

/** Returns `true` when `message` is older than what the store already holds (01.6). */
function stale(current: { generation: number; tick: number }, generation: number, tick: number): boolean {
  return generation < current.generation || (generation === current.generation && tick < current.tick);
}

/**
 * UI-side mirror of the simulator (01.6). Snapshots replace the state; deltas
 * upsert changed entities and drop removed ones. A delta from an older tick or
 * generation is ignored so a late message cannot roll the view back. The caller
 * requests a fresh snapshot when it detects a gap.
 */
export class SimStore {
  readonly orders = new Map<number, Order>();
  readonly pallets = new Map<number, Pallet>();
  readonly locations = new Map<number, StorageLocation>();
  readonly stations = new Map<number, Station>();
  readonly boxes = new Map<number, Box>();
  readonly trips = new Map<number, Trip>();
  readonly robots = new Map<number, Robot>();
  demandWeights: number[] = [];
  demand: SimSnapshot['demand'] | null = null;
  products: unknown = null;
  config: SimSnapshot['config'] | null = null;
  denseClearing: SimSnapshot['denseClearing'] | null = null;
  relocations: SimSnapshot['relocations'] = [];
  stats: SimSnapshot['stats'] | null = null;
  telemetry: DashboardTelemetry | null = null;
  get parkingChoices() { return this.telemetry?.parkingChoices ?? []; }
  firstError: SimSnapshot['firstError'] = null;
  private gap: { generation: number; tick: number } | null = null;
  private boxesTick = -1;
  get gapped(): boolean { return this.gap !== null; }
  generation = -1;
  tick = -1;
  beltTick = -1;
  /** Boxes as published by the worker for the 3D scene (station platforms and belt). */
  beltBoxes: Array<{ id: number; stationId: number; state: Box['state']; items: number[]; beltSlot: number; beltZ: number }> = [];

  /** Keep displaying the last complete state while a single replacement is in flight. */
  private miss(generation: number, tick: number, onGap?: () => void): false {
    const first = !this.gap;
    if (!this.gap || !stale(this.gap, generation, tick)) this.gap = { generation, tick };
    if (first) onGap?.();
    return false;
  }

  /** The worker publishes the state before its visual and telemetry messages. */
  matches(generation: number, tick: number, onGap?: () => void): boolean {
    if (stale(this, generation, tick)) return false;
    if (generation !== this.generation || tick !== this.tick) {
      return onGap ? this.miss(generation, tick, onGap) : false;
    }
    return !this.gapped;
  }

  apply(message: SimSnapshot | SimDelta, onGap?: () => void): boolean {
    const { generation, tick } = message;
    if (stale(this, generation, tick)) return false;
    if (generation === this.generation && tick === this.tick) return false;
    if (message.type === 'sim-delta') {
      if (this.gapped || generation !== this.generation || tick !== this.tick + 1) {
        return this.miss(generation, tick, onGap);
      }
    } else {
      if (this.gap && stale(this.gap, generation, tick)) return false;
      this.gap = null;
      this.beltTick = this.boxesTick = -1;
      this.beltBoxes = [];
    }
    if (generation !== this.generation) this.telemetry = null;
    this.denseClearing = message.denseClearing ?? null;
    this.relocations = message.relocations ?? [];
    this.firstError = message.firstError;
    this.generation = message.generation;
    this.tick = message.tick;
    const replace = <T extends Id>(target: Map<number, T>, values: readonly T[]): void => {
      if (message.type === 'sim-snapshot') target.clear();
      for (const value of values) target.set(value.id, value);
    };
    replace(this.orders, message.orders);
    replace(this.pallets, message.pallets);
    replace(this.locations, message.locations);
    replace(this.stations, message.stations);
    replace(this.boxes, message.boxes);
    replace(this.trips, message.trips);
    replace(this.robots, message.robots);
    if (message.type === 'sim-delta') {
      for (const id of message.removedOrders) this.orders.delete(id);
      for (const id of message.removedBoxes) this.boxes.delete(id);
      for (const id of message.removedTrips) this.trips.delete(id);
    } else {
      this.products = message.products;
      this.config = message.config;
      this.stats = message.stats;
    }
    this.setDemand(message.demand);
    return true;
  }

  setDemand(demand: SimSnapshot['demand']): void {
    this.demand = demand;
    this.demandWeights = [...demand.demandWeights];
    if (this.config) {
      this.config.orderRate = demand.orderRate;
      this.config.demandPreset = demand.demandPreset;
    }
  }

  setBeltBoxes(generation: number, tick: number, beltTick: number, boxes: this['beltBoxes'], onGap?: () => void): boolean {
    if (!this.matches(generation, tick, onGap) || tick <= this.boxesTick || beltTick < this.beltTick) return false;
    this.boxesTick = tick;
    this.beltTick = beltTick;
    this.beltBoxes = boxes;
    return true;
  }

  order(id: number): Order | undefined { return this.orders.get(id); }
  box(id: number): Box | undefined { return this.boxes.get(id); }
  station(id: number): Station | undefined { return this.stations.get(id); }
  trip(id: number): Trip | undefined { return this.trips.get(id); }
  pallet(id: number): Pallet | undefined { return this.pallets.get(id); }
}

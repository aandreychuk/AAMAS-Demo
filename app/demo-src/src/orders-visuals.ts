import type { beltGraph } from './sim/routed-belt.ts';
import type { SimStore } from './sim/store.ts';
import type { ArmOperation, Box, SimConfig, Station, StationState } from './sim/types.ts';

export type SceneTimings = Pick<SimConfig, 'setupTicks' | 'pickTicks' | 'boxFeedTicks' | 'boxReleaseTicks' | 'grabTicks' | 'parkTicks' | 'reloadDwellTicks'>;
export type ScenePoint = { x: number; y: number; z: number };
export const PACKED_ITEM_BASE_Y = 0.17;
export const PALLET_ITEM_CENTER_Y = 1.04;
export const BOX_BASE_Y = 0.18;
export const PALLET_LIFT_Y = 0.10;
export const PARKING_BAY_RETRACT_Y = -0.62;
export const PACKING_BOX_HEIGHT = 0.53;
const GRIP_OFFSET_Y = 0.16;
// The outer carton rim spans 0.865 world units in a 1.056-unit cell.
const CARTON_CLEARANCE_CELLS = 0.83;

type SceneFrame = {
  tick: number;
  generation: number;
  stations: ReadonlyMap<number, Station>;
  boxes: ReadonlyMap<number, Box>;
  orders: Readonly<SimStore['orders']>;
  pallets: Readonly<SimStore['pallets']>;
  /** Static inventory only changes when the sampled map or parked stock changes. */
  parkedKey: string;
  locations: Readonly<SimStore['locations']>;
  robots: Readonly<SimStore['robots']>;
  relocations: ReadonlyMap<number, SimStore['relocations'][number]>;
  trips: Readonly<SimStore['trips']>;
};
export type SceneSample = {
  state: SceneFrame;
  target: SceneFrame;
  elapsed: number;
  step: number;
};

export const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const ease = (x: number): number => {
  const t = clamp01(x);
  return t * t * (3 - 2 * t);
};
const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;
const blend = (a: ScenePoint, b: ScenePoint, t: number): ScenePoint => ({
  x: lerp(a.x, b.x, t), y: lerp(a.y, b.y, t), z: lerp(a.z, b.z, t),
});

/** Discrete ownership from one completed tick, with motion only along a consecutive pair. */
export class OrdersSceneHistory {
  private before?: SceneFrame;
  private after?: SceneFrame;

  capture(store: SimStore, replacing: boolean): void {
    this.before = !replacing && this.after?.generation === store.generation && this.after.tick === store.tick - 1
      ? this.after : undefined;
    this.after = {
      tick: store.tick, generation: store.generation,
      stations: new Map(store.stations),
      boxes: new Map([...store.boxes].filter(([, box]) => box.state !== 'shipped')),
      relocations: new Map(store.relocations.map(move => [move.id, move])),
      robots: new Map(store.robots), pallets: new Map(store.pallets), trips: new Map(store.trips),
      parkedKey: [...store.pallets.values()].filter((pallet) => pallet.cell >= 0)
        .map(({ id, cell, product, remaining }) => `${id}:${cell}:${product}:${remaining}`).join(','),
      orders: new Map(store.orders), locations: new Map(store.locations),
    };
  }

  snap(): void { this.before = undefined; }

  sample(tick: number, alpha: number): SceneSample | undefined {
    if (this.before?.tick === tick) return { state: this.before, target: this.before, elapsed: 0, step: tick };
    if (this.after?.tick !== tick) return;
    if (!this.before || alpha >= 1) return { state: this.after, target: this.after, elapsed: 0, step: tick };
    const elapsed = clamp01(alpha);
    return { state: this.before, target: this.after, elapsed, step: this.before.tick + elapsed };
  }
}

/** World meters relative to their container center. */
export function palletItemSlot(slot: number): { x: number; z: number } {
  return { x: (slot % 4) * 0.18 - 0.27, z: Math.floor(slot / 4) * 0.22 - 0.22 };
}
export function palletItemOffset(slot: number): ScenePoint {
  return { ...palletItemSlot(slot), y: PALLET_ITEM_CENTER_Y };
}
export function attachItem(parent: ScenePoint, slot: ScenePoint): ScenePoint {
  return { x: parent.x + slot.x, y: parent.y + slot.y, z: parent.z + slot.z };
}
export function packedItemSlot(slot: number): ScenePoint {
  return { x: (slot % 3 - 1) * 0.225, y: PACKED_ITEM_BASE_Y + Math.floor(slot / 9) * 0.2, z: (Math.floor(slot / 3) % 3 - 1) * 0.225 };
}

export type ArmPose = { elbow: ScenePoint; grip: ScenePoint; item: number };
const highY = 1.94;

function overWall(from: ScenePoint, to: ScenePoint, phase: number): ScenePoint {
  const topStart = { ...from, y: highY };
  const topEnd = { ...to, y: highY };
  return phase < 0.27 ? blend(from, topStart, ease(phase / 0.27))
    : phase < 0.73 ? blend(topStart, topEnd, ease((phase - 0.27) / 0.46))
      : blend(topEnd, to, ease((phase - 0.73) / 0.27));
}

/** The axle points from the dock to the carton. Slot offsets remain in world coordinates. */
export function armPose(arm: ArmOperation | undefined, elapsed: number, timing: SceneTimings, cellSize: number, cellDepth = 0): ArmPose {
  // Signed distance mirrors the endpoints while keeping the slot offsets in world coordinates.
  const restGrip = { x: Math.sign(cellSize) * 0.1, y: 1.84, z: Math.sign(cellDepth) * 0.1 };
  let grip = restGrip;
  if (arm && arm.sourceSlot >= 0 && arm.targetSlot >= 0) {
    const pickup = attachItem({ x: -cellSize, y: PALLET_LIFT_Y + GRIP_OFFSET_Y, z: -cellDepth }, palletItemOffset(arm.sourceSlot));
    const boxGrip = (slot: number) => {
      const target = packedItemSlot(slot);
      return { x: cellSize + target.x, y: BOX_BASE_Y + target.y + GRIP_OFFSET_Y, z: target.z + cellDepth };
    };
    const target = boxGrip(arm.targetSlot);
    if (arm.phase === 'pick') {
      const duration = timing.pickTicks - Math.floor(timing.pickTicks / 2);
      const phase = clamp01((timing.pickTicks - arm.remaining + elapsed) / duration);
      const origin = arm.unit > 0 ? boxGrip(arm.targetSlot - 1) : restGrip;
      grip = arm.unit > 0 ? overWall(origin, pickup, phase) : blend(origin, pickup, ease(phase));
    } else if (arm.phase === 'place') {
      const duration = Math.max(1, Math.floor(timing.pickTicks / 2));
      const phase = clamp01((duration - arm.remaining + elapsed) / duration);
      grip = overWall(pickup, target, phase);
    } else if (arm.phase === 'retract') {
      const phase = clamp01((timing.setupTicks - arm.remaining + elapsed) / timing.setupTicks);
      grip = overWall(target, restGrip, phase);
    }
  }
  return {
    grip,
    elbow: { x: grip.x * 0.53, y: 1.29 + 0.22 * clamp01(grip.y - 0.8), z: grip.z * 0.47 },
    item: arm?.hand ?? -1,
  };
}

export function cargoCenter(grip: ScenePoint): ScenePoint { return { ...grip, y: grip.y - GRIP_OFFSET_Y }; }

export const stationSignal = (station: StationState): 'ready' | 'loading' | 'packing' | 'outbound' => {
  if (station === 'transferring') return 'packing';
  if (station === 'waitingWindow' || station === 'releasing' || station === 'changingBox') return 'outbound';
  return station === 'idle' ? 'ready' : 'loading';
};

export type CartonPose = { id: number; x: number; z: number; y: number; lid: number; box: Box };
export type BoxLayout = { packX: number; packZ?: number; network?: ReturnType<typeof beltGraph>; beltX: number; width: number; beltEndZ: number; beltSpeed: number };

export function cartonPose(box: Box, sample: SceneSample, timing: SceneTimings, layout: BoxLayout): CartonPose | undefined {
  const station = sample.state.stations.get(box.stationId);
  if (!station || box.state === 'shipped') return;
  const { elapsed, step } = sample;
  const stationZ = layout.packZ ?? Math.floor(station.cell / layout.width);
  const target = sample.target.boxes.get(box.id);
  const outfeedX = layout.beltX - Math.sign(layout.beltX - layout.packX) * 0.9; // Parked carton clears the main lane.
  let x = layout.packX, y = BOX_BASE_Y, z = stationZ;
  if (box.state === 'feeding') {
    y = lerp(PARKING_BAY_RETRACT_Y, BOX_BASE_Y, ease((timing.boxFeedTicks - station.countdown + elapsed) / timing.boxFeedTicks));
  } else if (layout.network) {
    const { points, next } = layout.network;
    if (box.state === 'releasing' && target?.state === 'onBelt') {
      const end = points[target.beltSlot];
      const t = ease((elapsed - 0.75) * 4);
      x = lerp(x, end.x, t);
      z = lerp(z, end.z, t);
    } else if (box.state === 'onBelt') {
      const start = box.beltSlot;
      const moving = sample.state !== sample.target && target?.beltSlot !== start;
      const via = !moving ? start : target ? target.beltVia ?? start : next[start];
      const mid = via < 0 ? start : via;
      const end = target?.beltSlot ?? mid;
      // Reserve the last quarter of the tick for loading a new carton at the junction.
      const travel = clamp01(elapsed / 0.75) * 2;
      const a = points[travel < 1 ? start : mid], b = points[travel < 1 ? mid : end];
      const t = travel < 1 ? travel : travel - 1;
      x = lerp(a.x, b.x, t);
      z = lerp(a.z, b.z, t);
      if (!target) y = lerp(BOX_BASE_Y, -0.85, ease(travel - (via < 0 ? 0 : 1)));
    }
  } else if (box.state === 'releasing') {
    x = lerp(layout.packX, outfeedX, ease((timing.boxReleaseTicks - station.countdown + elapsed) / timing.boxReleaseTicks));
    if (target?.state === 'onBelt') {
      const distance = Math.max(0, target.beltZ - stationZ);
      const join = clamp01(1 - distance / layout.beltSpeed);
      // Two opposite stations can merge in the same tick. Wait until the preceding
      // slot clears this row before sliding the second carton into the shared lane.
      let slide = join;
      for (const ahead of sample.target.boxes.values()) {
        if (ahead.state !== 'onBelt' || ahead.beltZ <= target.beltZ) continue;
        const gap = ahead.beltZ - target.beltZ;
        slide = Math.min(slide, Math.max(0, gap - CARTON_CLEARANCE_CELLS) / layout.beltSpeed);
      }
      x = lerp(x, layout.beltX, ease(1 + (elapsed - join) / Math.max(slide, 0.001)));
      z += Math.min(distance, Math.max(0, elapsed - join) * layout.beltSpeed);
    }
  } else if (box.state === 'onBelt') {
    x = layout.beltX;
    z = box.beltZ;
    if (target?.state === 'onBelt') z = lerp(box.beltZ, target.beltZ, elapsed);
    else if (!target && sample.state !== sample.target) {
      // Draw the last fractional exit once, then omit the shipped ID.
      z = lerp(box.beltZ, layout.beltEndZ, Math.min(1, elapsed * 1.8));
      y = lerp(BOX_BASE_Y, -0.85, ease((elapsed - 0.48) / 0.52));
    }
  }
  // Start closing after the arm lifts clear of the upper rim.
  const lid = box.closedAt < 0 ? 0
    : ease(((step - (box.closedAt + 1)) / timing.setupTicks - 0.49) / 0.51);
  return { id: box.id, box, x, z, y, lid };
}

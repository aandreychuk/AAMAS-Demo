import type { Box, SimConfig } from './types.ts';

export const ORDER_CELL_SIZE = 1.056;
export const ORDER_BOX_DEPTH = 0.84;
export const DEFAULT_BELT_SPEED = 2;
export const DEFAULT_BELT_PITCH = 1;
export const WAREHOUSE_TICK_RATE = 5;

type BeltTiming = Pick<SimConfig, 'boxFeedTicks' | 'setupTicks' | 'pickTicks' | 'boxReleaseTicks' | 'boxChangeTicks'>;

export function minimumStationCycle(config: BeltTiming): number {
  // Best case: one item, instantaneous robot arrival and no wait for a slot.
  return config.boxFeedTicks + 2 * config.setupTicks + config.pickTicks + config.boxReleaseTicks + config.boxChangeTicks;
}

export function warehouseBeltEnd(height: number, speed: number): number {
  // Even the last row has one full step of travel available after handoff.
  return height - 1 + speed;
}

const EPS = 1e-8;

type ReadyBox = { readonly z: number; readonly box: Box };

/**
 * Fixed-pitch virtual positions. Only real boxes occupy slots. Each tick
 * sweeps a continuous spatial interval, so even at more than one position
 * per tick the stations see every opportunity. No slot can be booked ahead.
 */
export class Belt {
  readonly startZ: number;
  readonly endZ: number;
  readonly pitch: number;
  readonly stepCells: number;
  readonly loopLength: number;
  readonly slotCount: number;
  readonly slotBox: Int32Array;
  private readonly occupiedAtStart: Uint8Array;
  beltTick = 0;
  running = true;

  constructor(startZ: number, endZ: number, pitch: number, stepCells: number) {
    this.startZ = startZ;
    this.endZ = endZ;
    this.pitch = pitch;
    this.stepCells = stepCells;
    if (!Number.isFinite(startZ) || !Number.isFinite(endZ) || endZ <= startZ) throw new RangeError('Invalid belt bounds');
    if (!Number.isFinite(pitch) || pitch < ORDER_BOX_DEPTH / ORDER_CELL_SIZE) throw new RangeError('Belt pitch is smaller than the box');
    if (!Number.isFinite(stepCells) || stepCells <= 0 || stepCells > endZ - startZ) throw new RangeError('Invalid belt speed');
    // Keep at least one full pitch outside the visible run. In particular
    // loopLength, not just the distance between internal slots, is a multiple of pitch.
    this.slotCount = Math.ceil((endZ - startZ) / pitch) + 1;
    if (this.slotCount > 10000) throw new RangeError('Too many belt slots');
    this.loopLength = this.slotCount * pitch;
    this.slotBox = new Int32Array(this.slotCount).fill(-1);
    this.occupiedAtStart = new Uint8Array(this.slotCount);
  }

  validateStation(z: number): void {
    if (!Number.isFinite(z) || z < this.startZ || z > this.endZ - this.stepCells + EPS) {
      throw new RangeError('Station z=' + z + ' is outside the belt handoff range');
    }
  }

  reset(): void {
    this.beltTick = 0;
    this.running = true;
    this.slotBox.fill(-1);
    this.occupiedAtStart.fill(0);
  }

  zAt(slot: number, beltTick = this.beltTick): number {
    const raw = (beltTick * this.stepCells - slot * this.pitch) % this.loopLength;
    return this.startZ + (raw < 0 ? raw + this.loopLength : raw);
  }

  /** Advance the belt and detach boxes whose centers passed the exit. */
  advance(getBox: (id: number) => Box | undefined): number[] {
    if (!this.running) return [];
    const previousTick = this.beltTick++;
    const exited: number[] = [];
    for (let slot = 0; slot < this.slotCount; slot++) {
      const boxId = this.slotBox[slot];
      this.occupiedAtStart[slot] = Number(boxId >= 0);
      if (boxId < 0) continue;
      const box = getBox(boxId);
      if (!box || box.state !== 'onBelt' || box.beltSlot !== slot) throw new Error('Belt slot ' + slot + ' lost box ' + boxId);
      const next = this.zAt(slot, previousTick) + this.stepCells;
      // Compare *before* wraparound. A box can exit and its slot re-enter in the same tick.
      if (next > this.endZ + EPS) {
        this.slotBox[slot] = -1;
        box.beltSlot = -1;
        exited.push(boxId);
      } else {
        box.beltZ = next;
      }
    }
    return exited;
  }

  /** Load the earliest empty position in this tick's sweep, oldest box first. */
  loadReady(ready: readonly ReadyBox[], worldTick: number): Box[] {
    if (!this.running || this.beltTick === 0 || ready.length === 0) return [];
    const previousTick = this.beltTick - 1;
    const loaded: Box[] = [];
    const waiters = [...ready].sort((a, b) => a.box.closedAt - b.box.closedAt || b.z - a.z || a.box.stationId - b.box.stationId);
    for (const { z, box } of waiters) {
      if (box.state !== 'releasing' || !box.items.length || box.closedAt < 0 || box.releasedAt >= 0 || box.beltSlot >= 0) {
        throw new Error('Box ' + box.id + ' is not ready for belt handoff');
      }
      let chosen = -1;
      let first = Infinity;
      for (let slot = 0; slot < this.slotCount; slot++) {
        if (this.slotBox[slot] >= 0) continue;
        const previous = this.zAt(slot, previousTick);
        let distance = z - previous;
        if (distance <= EPS) distance += this.loopLength;
        else if (this.occupiedAtStart[slot]) continue; // It was still loaded when it crossed this station.
        if (distance <= this.stepCells + EPS && distance < first) {
          chosen = slot;
          first = distance;
        }
      }
      if (chosen < 0) continue;
      this.slotBox[chosen] = box.id;
      box.state = 'onBelt';
      box.beltSlot = chosen;
      box.beltZ = this.zAt(chosen);
      // The order timeline uses world ticks, never the independent belt clock.
      box.releasedAt = worldTick;
      loaded.push(box);
    }
    return loaded;
  }
}

import { offset, stationTiles, vectors, type CustomSpec } from './custom-floor.ts';
import { DEFAULT_BELT_PITCH, DEFAULT_BELT_SPEED } from './belt.ts';
import type { Box } from './types.ts';

/** One physical slot per drawn tile plus one outside each exit. Shared by simulation and graphics. */
export function beltGraph(spec: CustomSpec) {
  const { width, floor } = spec;
  const index = new Map(floor.belts.map(({ cell }, i) => [cell, i]));
  const points = floor.belts.map(({ cell }) => ({ x: cell % width, z: Math.floor(cell / width) }));
  const next = floor.belts.map(({ cell, dir }, i) => {
    const dest = offset(spec, cell, dir);
    if (dest >= 0) return index.get(dest)!;
    const { dx, dy } = vectors[dir];
    return points.push({ x: points[i].x + dx, z: points[i].z + dy }) - 1;
  });
  while (next.length < points.length) next.push(-1);
  const entries = floor.arms.map(t => index.get(stationTiles(spec, t).tap)!);
  return { points, next, entries };
}

/** Directed paths can turn and merge. Advance downstream boxes first, one grid edge at
 * a time, and let the oldest competing carton enter a junction first. */
export class RoutedBelt {
  readonly graph: ReturnType<typeof beltGraph>;
  readonly slotCount: number;
  readonly slotBox: Int32Array;
  readonly startZ = -1;
  readonly endZ: number;
  readonly pitch = DEFAULT_BELT_PITCH;
  readonly stepCells = DEFAULT_BELT_SPEED;
  private readonly distance: Int32Array;
  private readonly vacated: Int32Array;
  running = true;
  beltTick = 0;

  constructor(spec: CustomSpec) {
    this.graph = beltGraph(spec);
    this.endZ = spec.height;
    this.slotCount = this.graph.points.length;
    this.slotBox = new Int32Array(this.slotCount).fill(-1);
    this.vacated = new Int32Array(this.slotCount);
    this.distance = new Int32Array(this.slotCount);
    for (let id = 0; id < this.slotCount; id++) {
      let slot = id;
      const path = [];
      while (slot >= 0 && !this.distance[slot]) {
        path.push(slot);
        if (path.length > this.slotCount) throw new RangeError('Conveyor loop.');
        slot = this.graph.next[slot];
      }
      let length = slot < 0 ? 0 : this.distance[slot];
      while (path.length) this.distance[path.pop()!] = ++length;
    }
  }

  reset() {
    this.slotBox.fill(-1);
    this.beltTick = 0;
    this.running = true;
  }
  zAt(slot: number) { return this.graph.points[slot].z; }

  advance(getBox: (id: number) => Box | undefined) {
    if (!this.running) return [];
    this.beltTick++;
    const active: Box[] = [], exited: number[] = [];
    this.slotBox.forEach((id, slot) => {
      if (id < 0) return;
      const box = getBox(id);
      if (!box || box.state !== 'onBelt' || box.beltSlot !== slot) throw new Error('Invalid conveyor occupancy.');
      active.push(box);
    });
    for (let step = 0; step < this.stepCells; step++) {
      this.vacated.fill(-1);
      active.sort((a, b) => (this.distance[a.beltSlot] ?? 0) - (this.distance[b.beltSlot] ?? 0)
        || a.closedAt - b.closedAt || a.id - b.id);
      for (const box of active) {
        const from = box.beltSlot;
        if (from < 0) continue;
        const to = this.graph.next[from];
        if (to < 0) {
          // The carton sinks outside the floor before the next one can follow.
          this.vacated[from] = from;
          this.slotBox[from] = box.beltSlot = -1;
          exited.push(box.id);
          continue;
        }
        if (this.slotBox[to] < 0) {
          const previous = this.vacated[to];
          const { points } = this.graph;
          // Do not follow a box round a right-angle turn in the same substep.
          if (previous < 0 || (previous !== to && (points[previous].x === points[from].x || points[previous].z === points[from].z))) {
            this.slotBox[from] = -1;
            this.slotBox[to] = box.id;
            this.vacated[from] = to;
            box.beltSlot = to;
            box.beltZ = this.zAt(to);
          }
        }
        if (step === 0) box.beltVia = box.beltSlot;
      }
    }
    return exited;
  }

  loadReady(ready: readonly { z: number; box: Box }[], worldTick: number) {
    const loaded: Box[] = [];
    if (!this.running || !this.beltTick) return loaded;
    for (const { box } of [...ready].sort((a, b) => a.box.closedAt - b.box.closedAt || a.box.id - b.box.id)) {
      const slot = this.graph.entries[box.stationId];
      if (this.slotBox[slot] >= 0) continue;
      this.slotBox[slot] = box.id;
      box.beltSlot = slot;
      box.beltZ = this.zAt(slot);
      box.releasedAt = worldTick;
      box.state = 'onBelt';
      loaded.push(box);
    }
    return loaded;
  }
}

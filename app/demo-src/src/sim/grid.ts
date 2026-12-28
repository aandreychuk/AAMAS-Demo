import type { Cell } from './types.ts';

const DX = [1, -1, 0, 0];
const DY = [0, 0, 1, -1];

export type Passable = (cell: Cell) => boolean;

/**
 * Static map: walls, service cells and storage locations. Dynamic obstacles
 * (parked pallets, robots) are passed as arrays so the map itself never changes.
 */
export class GridMap {
  readonly width: number;
  readonly height: number;
  readonly size: number;
  readonly walls: Uint8Array;
  readonly service: Uint8Array;
  readonly storage: Uint8Array;
  readonly serviceApproaches: ReadonlyMap<Cell, Cell>;
  private readonly neighborsCache: Int32Array[];

  constructor(width: number, height: number, walls: ReadonlySet<Cell>, service: readonly Cell[], storage: readonly Cell[],
    serviceApproaches?: ReadonlyMap<Cell, Cell>) {
    this.width = width;
    this.height = height;
    this.size = width * height;
    this.walls = new Uint8Array(this.size);
    this.service = new Uint8Array(this.size);
    this.storage = new Uint8Array(this.size);
    this.serviceApproaches = new Map(serviceApproaches);
    for (const cell of walls) this.walls[cell] = 1;
    for (const cell of service) this.service[cell] = 1;
    for (const cell of storage) this.storage[cell] = 1;
    this.neighborsCache = new Array(this.size);
  }

  xOf(cell: Cell): number { return cell % this.width; }
  yOf(cell: Cell): number { return Math.floor(cell / this.width); }
  cell(x: number, y: number): Cell { return y * this.width + x; }

  isWall(cell: Cell): boolean { return this.walls[cell] === 1; }
  isService(cell: Cell): boolean { return this.service[cell] === 1; }
  isStorage(cell: Cell): boolean { return this.storage[cell] === 1; }

  neighbors(cell: Cell): Int32Array {
    const cached = this.neighborsCache[cell];
    if (cached) return cached;
    const x = this.xOf(cell);
    const y = this.yOf(cell);
    const result: number[] = [];
    for (let direction = 0; direction < 4; direction++) {
      const nx = x + DX[direction];
      const ny = y + DY[direction];
      if (nx < 0 || ny < 0 || nx >= this.width || ny >= this.height) continue;
      const next = ny * this.width + nx;
      if (this.walls[next]) continue;
      // Bays are endpoints, even when the next goal is the bay beside us.
      // Both forward and reverse BFS must see the very same doorway.
      if (this.service[cell] || this.service[next]) {
        if (this.service[cell] && this.service[next]) continue;
        const approach = this.serviceApproaches.get(this.service[cell] ? cell : next);
        if (approach !== undefined && approach !== (this.service[cell] ? next : cell)) continue;
      }
      result.push(next);
    }
    const array = Int32Array.from(result);
    this.neighborsCache[cell] = array;
    return array;
  }

  /**
   * Passability for an empty robot: floor and all storage cells, even occupied; service cells
   * only when they are the robot's assigned target.
   */
  passableEmpty(cell: Cell, allowedService: ReadonlySet<Cell>): boolean {
    if (!Number.isInteger(cell) || cell < 0 || cell >= this.size || this.walls[cell]) return false;
    if (this.service[cell] && !allowedService.has(cell)) return false;
    return true;
  }

  /**
   * Passability for a loaded robot: additionally, parked pallets block. A
   * reservation alone never blocks movement (02.4).
   */
  passableLoaded(cell: Cell, parked: Uint8Array, allowedService: ReadonlySet<Cell>): boolean {
    if (!this.passableEmpty(cell, allowedService)) return false;
    return parked[cell] === 0;
  }

  bfs(sources: readonly Cell[], passable: Passable): Int32Array {
    const distance = new Int32Array(this.size).fill(-1);
    const queue = new Int32Array(this.size);
    let head = 0;
    let tail = 0;
    for (const source of sources) {
      if (source < 0 || distance[source] === 0) continue;
      distance[source] = 0;
      queue[tail++] = source;
    }
    while (head < tail) {
      const current = queue[head++];
      const next = distance[current] + 1;
      for (const neighbor of this.neighbors(current)) {
        if (distance[neighbor] >= 0 || !passable(neighbor)) continue;
        distance[neighbor] = next;
        queue[tail++] = neighbor;
      }
    }
    return distance;
  }
}

/** Manhattan distance in cells, used only for tie-breaking. */
export function manhattan(map: GridMap, a: Cell, b: Cell): number {
  return Math.abs(map.xOf(a) - map.xOf(b)) + Math.abs(map.yOf(a) - map.yOf(b));
}

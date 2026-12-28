import type { MovementRequest, Simulator } from './world.ts';
import type { GridMap } from './grid.ts';

// The warehouse workers require the setStationApproach export.
export const WAREHOUSE_CORE_PATH = 'runtime/mapf-core.wasm?v=4';

export type MovementGridCore = {
  configure(width: number, height: number, agents: number): void;
  setWall(cell: number, value: number): void;
  setStation(cell: number, value: number): void;
  setStationApproach(cell: number, entry: number): void;
  resetHistory(): void;
};

/** All Orders hosts use the same validated graph, including headless comparisons. */
export function configureMovementGrid(core: MovementGridCore, map: GridMap, agents: number): void {
  core.configure(map.width, map.height, agents);
  for (let cell = 0; cell < map.size; cell++) {
    if (map.walls[cell]) core.setWall(cell, 1);
    if (!map.service[cell]) continue;
    const entry = map.serviceApproaches.get(cell);
    if (entry === undefined) core.setStation(cell, 1);
    else core.setStationApproach(cell, entry);
  }
  core.resetHistory();
}

export type FleetCore = MovementGridCore & {
  clearPallets(): void;
  setPallet(cell: number, value: number): void;
  setAgentState(id: number, cell: number, goal: number, loaded: number, failed: number, pinned: number): void;
  setTow(current: number, goal: number, pickup: number, shared: number, carrying: number): void;
  setManualControl(id: number, action: number): void;
  getTowNext(): number;
};

/** Publish failures before cost-to-go and chat are built, including in headless runs. */
export function syncFleet(core: FleetCore, sim: Simulator, request: MovementRequest): void {
  core.clearPallets();
  for (let cell = 0; cell < request.parked.length; cell++) if (request.parked[cell]) core.setPallet(cell, 1);
  for (const r of sim.robots) {
    core.setAgentState(r.id, r.cell, request.goals[r.id], request.loaded[r.id], Number(!!r.recovery), request.pinned[r.id]);
  }
  const tow = sim.recovery;
  if (!tow.state) {
    core.setTow(-1, -1, -1, -1, 0);
    return;
  }
  const { goal, pickup, shared, carrying } = tow.plan(sim);
  core.setTow(tow.cell, goal, pickup, shared, carrying);
}

/** Preserve a quick tap until the next movement decision, even across async inference. */
export class ManualDrive {
  agent = -1;
  private held = 0;
  private tap = 0;

  select(id: number): void { this.agent = id; this.held = this.tap = 0; }
  steer(id: number, value: number): void {
    if (id !== this.agent || id < 0 || !Number.isInteger(value) || value < 0 || value > 4) return;
    this.held = value;
    if (value) this.tap = value;
  }
  apply(core: FleetCore, sim: Simulator): void {
    if (this.agent >= 0 && (!sim.robots[this.agent] || sim.robots[this.agent].recovery)) this.select(-1);
    core.setManualControl(this.agent, this.tap || this.held);
    this.tap = 0;
  }
}

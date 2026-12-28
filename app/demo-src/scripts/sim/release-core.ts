import { PlanningMover, type ScoreProvider } from '../../src/sim/planning-mover.ts';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseScenarioStarts, warehouseConfig, warehouseStarts, type SimSettings, type WarehouseLayout } from '../../src/sim/scenario.ts';
const root = resolve(import.meta.dirname, '../..');
const layout = JSON.parse(readFileSync(resolve(root, 'runtime/scenarios/warehouse-lifelong-44x33.layout.json'), 'utf8')) as WarehouseLayout;
const starts = parseScenarioStarts(readFileSync(resolve(root, 'runtime/scenarios/warehouse-lifelong-44x33.scen'), 'utf8'), layout.width);
const compiled = new WebAssembly.Module(new Uint8Array(readFileSync(resolve(root, 'public/runtime/mapf-core.wasm'))));

export function releaseConfig(agents: number, settings: SimSettings = {}) {
  return warehouseConfig(layout, warehouseStarts(layout, starts, agents), settings);
}

export type { ScoreProvider };
export class ReleaseMover extends PlanningMover {
  constructor(policy?: ScoreProvider, includeStandby = true) {
    super(compiled, policy, includeStandby);
  }
}

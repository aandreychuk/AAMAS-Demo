import { OrdersMovementYield } from './orders-movement-yield.ts';
import { configureMovementGrid, ManualDrive, syncFleet, type FleetCore } from './wasm-grid.ts';
import type { Simulator } from './world.ts';

type Core = FleetCore & {
  memory: WebAssembly.Memory;
  buildInputs(): void;
  observationsPointer(): number;
  chatPointer(): number;
  probabilitiesPointer(): number;
  plan(): void;
  nextPositionsPointer(): number;
};

export type ScoreProvider = (tokens: Int32Array, chat: Int32Array, scores: Float32Array) => void;

/** Same inputs, local yield and PIBT for all policies. Default to local BFS scores. */
export class PlanningMover {
  readonly drive = new ManualDrive();
  private readonly policy?: ScoreProvider;
  private core: Core;
  private configured?: Simulator;
  private generation = -1;
  private readonly movementYield: OrdersMovementYield;
  get recoveries(): number { return this.movementYield.attempts; }
  constructor(compiled: WebAssembly.Module, policy?: ScoreProvider, includeStandby = true) {
    this.movementYield = new OrdersMovementYield(includeStandby);
    this.policy = policy;
    this.core = new WebAssembly.Instance(compiled, { env: { abort: () => { throw new Error('Production WASM aborted'); } } }).exports as unknown as Core;
  }
  get bytes(): number { return this.core.memory.buffer.byteLength; }

  prepare(sim: Simulator, slots = sim.robots.length) {
    const { core } = this;
    const { map, robots } = sim;
    if (this.configured !== sim || sim.generation !== this.generation) {
      this.configured = sim;
      this.generation = sim.generation;
      configureMovementGrid(core, map, robots.length);
    }
    const request = sim.movementRequest();
    syncFleet(core, sim, request);
    core.buildInputs();
    const memory = core.memory.buffer;
    const tokens = new Int32Array(memory, core.observationsPointer(), slots * 256);
    const scores = new Float32Array(memory, core.probabilitiesPointer(), slots * 5);
    const chat = new Int32Array(memory, core.chatPointer(), slots * 13);
    return { tokens, scores, chat, request };
  }

  step(sim: Simulator): Int32Array {
    const frame = this.prepare(sim);
    const { tokens, scores, chat } = frame;
    if (this.policy) {
      this.policy(tokens, chat, scores);
    } else {
      this.bfsScores(tokens, scores, sim.robots.length);
    }
    return this.plan(sim, frame);
  }

  plan(sim: Simulator, { request, scores }: ReturnType<PlanningMover['prepare']>) {
    const { core } = this;
    const guidance = this.movementYield.adjust(sim, request, scores);
    this.drive.apply(core, sim);
    core.plan();
    sim.recovery.acceptPlan(core.getTowNext());
    const next = new Int32Array(core.memory.buffer, core.nextPositionsPointer(), sim.robots.length).slice();
    this.movementYield.observe(sim, request, next, guidance);
    return next;
  }

  private bfsScores(tokens: Int32Array, scores: Float32Array, count: number): void {
    // 11×11 row-major offsets around the center (WASM cost tokens), then wait, ↑, ↓, ←, →.
    const actionOffsets = [60, 49, 71, 59, 61];
    for (let id = 0; id < count; id++) {
      for (let action = 0; action < actionOffsets.length; action++) {
        const token = tokens[id * 256 + actionOffsets[action]];
        // Token 41 is impassable; 20 represents zero distance change.
        scores[id * 5 + action] = token === 41 ? (action === 0 ? 0.02 : 0)
          : 0.6 - ((token === 42 ? -40 : token === 43 ? 40 : token - 20) / 100) - (action === 0 ? 0.001 : 0);
      }
    }
  }
}

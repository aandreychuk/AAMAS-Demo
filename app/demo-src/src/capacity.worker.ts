import { presetLayout } from './sim/floor.ts';
import { prepareMlx, runMlx } from './local-mlx';
import { generatedInputTrace } from './sim/arrivals';
import type { Search, Row } from './sim/capacity';
import { presetSettings } from './sim/presets';
import { PlanningMover } from './sim/planning-mover';
import { parseScenarioStarts, warehouseConfig, warehouseStarts } from './sim/scenario';
import { WAREHOUSE_CORE_PATH } from './sim/wasm-grid';
import { Simulator } from './sim/world';
import { TrialMeter, horizon } from './sim/trial';
import layout from '../runtime/scenarios/warehouse-lifelong-44x33.layout.json';
import scenario from '../runtime/scenarios/warehouse-lifelong-44x33.scen?raw';

async function evaluate(search: Search, saved: Row[]) {
  const { model, window, preset } = search;
  const map = presetLayout(preset, layout);
  const starts = warehouseStarts(map, parseScenarioStarts(scenario, layout.width), preset.agents);
  const slots = [100,150,200,300,1000].find(n => n >= preset.agents)!;
  const response = await fetch(new URL(import.meta.env.BASE_URL + WAREHOUSE_CORE_PATH, self.location.origin));
  if (!response.ok) throw new Error('Cannot load the movement core');
  const compiled = await WebAssembly.compile(await response.arrayBuffer());
  if (model !== 'bfs') await prepareMlx('warehouse', slots, model);
  const length = horizon(window);
  const complete = new Set(saved.map(row => row.index + ':' + row.seed));
  for (const seed of search.seeds) {
    for (const [index, candidate] of search.candidates.entries()) {
      if (complete.has(index + ':' + seed)) continue;
      const { robots, arms, rate } = candidate;
      const config = warehouseConfig(map, starts, { ...presetSettings(preset), seed, orderRate: rate,
        staffing: { robots, arms, automatic: false, deadline: window.deadline } });
      const inputTrace = generatedInputTrace(config, length);
      const sim = new Simulator({ ...config, inputTrace });
      const meter = new TrialMeter(sim, window);
      const mover = new PlanningMover(compiled);
      for (let t = 0; t < length; t++) {
        if (t % 25 === 0) self.postMessage({ progress: t / length, index, seed });
        sim.beforeMovement();
        if (model === 'bfs') sim.afterMovement(mover.step(sim));
        else {
          const frame = mover.prepare(sim, slots);
          const response = await runMlx('warehouse', slots, model, frame.tokens, frame.chat);
          frame.scores.set(response.values);
          sim.afterMovement(mover.plan(sim, frame));
        }
        if (sim.journal.firstError) throw new Error(sim.journal.firstError.message);
        meter.observe(sim);
      }
      self.postMessage({ row: { index, seed, result: meter.finish(sim) } });
    }
  }
  self.postMessage({ done: true });
}

self.onmessage = (event: MessageEvent<{ search: Search; saved: Row[] }>) => {
  evaluate(event.data.search, event.data.saved).catch(e => self.postMessage({ error: String(e) }));
};

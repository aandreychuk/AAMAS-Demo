import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { Simulator } from '../../src/sim/world.ts';
import { TrialMeter, horizon } from '../../src/sim/trial.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';
import { neuralScores } from './policy-pipe.ts';

const { values: args } = parseArgs({ options: {
  model: { type: 'string', default: 'bfs' }, seed: { type: 'string' }, output: { type: 'string' },
  matrix: { type: 'string' }, 'resume-from': { type: 'string', default: '0' },
} });
assert.ok(args.output && args.matrix && ['bfs','dmm','tmm'].includes(args.model));
const path = args.output;
const seed = Number(args.seed);
assert.ok(Number.isSafeInteger(seed) && seed >= 0 && seed <= 0xffffffff);
const spec = JSON.parse(readFileSync(args.matrix, 'utf8'));
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const length = horizon(spec.window);
const offset = Number(args['resume-from']);
assert.ok(Number.isInteger(offset) && offset >= 0 && offset <= spec.cases.length);
const saved = offset ? JSON.parse(readFileSync(path, 'utf8')) : null;
const report = { ...spec, seed, model: args.model, complete: false, runs: [] as object[] };
if (saved) {
  assert.equal(saved.seed, seed);
  assert.equal(saved.model, args.model);
  assert.deepEqual(saved.window, spec.window);
  assert.deepEqual(saved.common, spec.common);
  assert.equal(saved.robots, spec.robots);
  assert.deepEqual(saved.cases.slice(0, offset), spec.cases.slice(0, offset));
}
for (const [i, scenario] of spec.cases.entries()) {
  const { name, standby = true, robots = spec.robots, arms = 31, automatic = false, ...changes } = scenario;
  const config = releaseConfig(spec.robots, { ...spec.common, ...changes, seed,
    staffing: { robots, arms, automatic, deadline: spec.window.deadline } });
  const inputTrace = generatedInputTrace(config, length);
  const fingerprint = hash(inputTrace);
  if (i < offset) {
    const row = saved.runs[i];
    assert.ok(row.name === name && !row.error && row.tick === length && row.fingerprint === fingerprint);
    report.runs.push(row);
    continue;
  }
  const sim = new Simulator({ ...config, inputTrace });
  const stock = hash([sim.pallets, sim.robots, config.stationCells]);
  const meter = new TrialMeter(sim, spec.window);
  const mover = new ReleaseMover(args.model === 'bfs' ? undefined : neuralScores, standby);
  for (let t = 0; t < length; t++) {
    sim.beforeMovement();
    sim.afterMovement(mover.step(sim));
    if (sim.journal.firstError) throw new Error(JSON.stringify(sim.journal.firstError));
    if (t % 100 === 0 || t === length - 1) assert.deepEqual(checkInvariants(sim), []);
    meter.observe(sim);
  }
  assert.equal(hash(sim.exportInputTrace()), fingerprint);
  const result = meter.finish(sim);
  report.runs.push({ name, seed, tick: sim.tick, fingerprint, stock, result, error: null });
  report.complete = i + 1 === spec.cases.length;
  writeFileSync(path + '.part', JSON.stringify(report, null, 2) + '\n');
  renameSync(path + '.part', path);
  if (args.model === 'bfs') console.log(seed, name, result.outRate, result.p95, result.stable);
}

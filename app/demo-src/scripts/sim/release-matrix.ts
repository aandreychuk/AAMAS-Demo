/** Stage 12 named acceptance matrix. Always retain a failing scenario in the output. */
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const app = resolve(import.meta.dirname, '../..');
const suites = [
  { path: 'scripts/sim/run.ts', expected: ['s01', 's02', 's03', 's04', 's05', 'stage06', 's07', 's08', 's09', 's11', 'stage02', 'stage09', 'stage10'] },
  { path: 'scripts/sim/release-overload.ts', expected: ['S10'] },
  { path: 'scripts/sim/release-matching.ts', expected: ['S13'] },
];
const results = suites.map(({ path, expected }) => {
  const child = spawnSync(process.execPath, [path], { cwd: app, encoding: 'utf8', env: process.env, maxBuffer: 8 * 1024 * 1024 });
  process.stdout.write(child.stdout ?? '');
  process.stderr.write(child.stderr ?? '');
  const lines = child.stdout?.split(/\r?\n/) ?? [];
  return { path, exit: child.status, signal: child.signal, error: child.error?.message ?? null,
    reported: expected.map(check => ({ check, passed: lines.includes('PASS ' + check) })) };
});
const good = (check: string) => results.some(result => result.reported.some(row => row.check === check && row.passed));
const cases = [
  ['S01', ['s01']], ['S02', ['s02']], ['S03', ['s03']], ['S04', ['s04']], ['S05', ['s05']],
  ['S06', ['stage06']], ['S07', ['s07']], ['S08', ['s08']], ['S09', ['s09']], ['S10', ['S10']],
  ['S11', ['s11']], ['S12', ['stage02', 'stage09']], ['S13', ['stage10', 'S13']],
].map(([id, checks]) => ({ id: id as string, checks: checks as string[], passed: (checks as string[]).every(good) }));
// A raw regression failure is not masked by PASS messages from some rows.
const passed = results.every(result => result.exit === 0) && cases.every(row => row.passed);
const report = { schema: 'demo-aamas/release-matrix-v1', backend: 'state and production WASM/heuristic, no neural inference',
  cases, results, passed };
console.log(JSON.stringify(report, null, 2));
if (process.env.DEMO_MATRIX_JSON) writeFileSync(process.env.DEMO_MATRIX_JSON, JSON.stringify(report, null, 2) + '\n');
process.exitCode = Number(!passed);

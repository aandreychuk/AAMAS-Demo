// Real DMM model checks on CPU/WASM, independent of the fake inference worker fixtures.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import * as ort from 'onnxruntime-web';

const size = Number(process.argv[2] ?? 100);
const warmRuns = Number(process.argv[3] ?? 5);
if (![100, 1000].includes(size) || !Number.isInteger(warmRuns) || warmRuns < 1 || warmRuns > 100) {
  throw new Error('Usage: node scripts/verify_stage12_dmm.mjs [100|1000] [warm-runs:1–100]');
}
const src = new URL('../', import.meta.url);
const modelName = size === 100 ? 'fastdmm-0.8m.onnx' : 'fastdmm-0.8m-fp16-1000.onnx';
const model = new URL('public/runtime/' + modelName, src);
const input = size === 100
  ? JSON.parse(readFileSync(new URL('../warehouse-input-100.json', src), 'utf8'))
  : { observations: new Uint8Array(size * 256).fill(66), chat: new Int32Array(size * 13).fill(-1), neighbor_padding: new Uint8Array(size * 13).fill(1) };
const reference = size === 100
  ? JSON.parse(readFileSync(new URL('../warehouse-fp32-reference-100.json', src), 'utf8')).flat(Infinity)
  : null;
ort.env.wasm.numThreads = 1;
const loadStart = performance.now();
const session = await ort.InferenceSession.create(readFileSync(model), { executionProviders: ['wasm'] });
const loadMs = performance.now() - loadStart;
try {
  const feeds = {
    observations: new ort.Tensor('int64', BigInt64Array.from(input.observations, BigInt), [1, size, 256]),
    chat: new ort.Tensor('int64', BigInt64Array.from(input.chat, BigInt), [1, size, 13]),
    neighbor_padding: new ort.Tensor('bool', Uint8Array.from(input.neighbor_padding), [1, size, 13]),
  };
  const warmRunsMs = [];
  let prediction;
  for (let run = 0; run <= warmRuns; run++) {
    const begin = performance.now();
    prediction = (await session.run(feeds)).action_probabilities;
    if (run) warmRunsMs.push(performance.now() - begin);
  }
  assert.deepEqual(prediction.dims, [size, 5]);
  if (reference) assert.equal(reference.length, size * 5);
  let maxProbabilitySumError = 0, maxReferenceError = 0, matchingActions = 0;
  for (let agent = 0; agent < size; agent++) {
    let sum = 0, action = 0, expectedAction = 0;
    for (let i = 0; i < 5; i++) {
      const idx = agent * 5 + i;
      const score = prediction.data[idx];
      assert.ok(Number.isFinite(score) && score >= 0 && score <= 1, 'Invalid action probability');
      sum += score;
      if (score > prediction.data[agent * 5 + action]) action = i;
      if (reference) {
        maxReferenceError = Math.max(maxReferenceError, Math.abs(reference[idx] - score));
        if (reference[idx] > reference[agent * 5 + expectedAction]) expectedAction = i;
      }
    }
    maxProbabilitySumError = Math.max(maxProbabilitySumError, Math.abs(sum - 1));
    if (reference && action === expectedAction) matchingActions++;
  }
  assert.ok(maxProbabilitySumError <= 1e-4, 'Invalid probability normalization');
  if (reference) {
    assert.equal(matchingActions, size, 'Action differs from the saved reference');
    assert.ok(maxReferenceError <= 1e-5, 'Probabilities differ from the saved reference');
  }
  console.log(JSON.stringify({
    backend: 'ONNX Runtime Web / WASM CPU (one thread)', model: modelName, slots: size,
    input: reference ? 'saved-warehouse-fixture' : 'padded-shape-smoke', loadMs, warmRunsMs,
    rssMiB: process.memoryUsage().rss / 2 ** 20, maxProbabilitySumError,
    ...(reference ? { maxReferenceError, matchingActions } : {}),
  }, null, 2));
} finally {
  await session.release();
}

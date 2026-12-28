/**
 * Test-only loopback endpoint for the production orders worker. It executes
 * the checked-in DMM ONNX on WASM and Agent13DMM FP32 from its original weights.
 * The application, its packaged MLX service, and the binary wire are unchanged.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { once } from 'node:events';
import { extname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as ort from 'onnxruntime-web';

const SLOTS = 100;
const OBS = SLOTS * 256;
const CHAT = SLOTS * 13;
const MOVES = 5;
const INPUT_BYTES = (OBS + CHAT) * 4;
const OUTPUT_BYTES = SLOTS * MOVES * 4;
const app = resolve(import.meta.dirname, '../../..');
const assets = process.env.DEMO_CPU_ASSETS_DIR;
const dmmAsset = assets ? resolve(assets, 'fastdmm-0.8m.onnx') : resolve(app, 'demo-src/public/runtime/fastdmm-0.8m.onnx');
const asset = (name) => resolve(assets || app, name);
const CPU = { dmm: 'ONNX Runtime Web/WASM FP32', tmm: 'NumPy FP32' };

function checked(values) {
  assert.equal(values.length, SLOTS * MOVES, 'incorrect CPU policy output shape');
  for (let i = 0; i < values.length;) {
    let mass = 0;
    for (let action = 0; action < MOVES; action++) {
      const p = values[i++];
      assert.ok(Number.isFinite(p) && p >= 0 && p <= 1, 'invalid policy probability');
      mass += p;
    }
    assert.ok(Math.abs(mass - 1) < 1e-4, 'policy probabilities must sum to one');
  }
  return values;
}

function pack(values) {
  const payload = Buffer.alloc(OUTPUT_BYTES);
  for (let i = 0; i < values.length; i++) payload.writeFloatLE(values[i], i * 4);
  return payload;
}

function unpack(payload) {
  const values = new Float32Array(SLOTS * MOVES);
  for (let i = 0; i < values.length; i++) values[i] = payload.readFloatLE(i * 4);
  return values;
}

function tokenPayload(observations, chat) {
  assert.equal(observations.length, OBS);
  assert.equal(chat.length, CHAT);
  const buffer = Buffer.alloc(INPUT_BYTES);
  for (let i = 0; i < OBS; i++) buffer.writeInt32LE(observations[i], i * 4);
  for (let i = 0; i < CHAT; i++) buffer.writeInt32LE(chat[i], (OBS + i) * 4);
  return buffer;
}

async function requestTokens(req) {
  if (Number(req.headers['content-length']) !== INPUT_BYTES) throw new RangeError('Unexpected input size');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > INPUT_BYTES) throw new RangeError('Unexpected input size');
    chunks.push(chunk);
  }
  if (size !== INPUT_BYTES) throw new RangeError('Unexpected input size');
  const payload = Buffer.concat(chunks, INPUT_BYTES);
  for (let i = 0; i < OBS + CHAT; i++) {
    const token = payload.readInt32LE(i * 4);
    if (i < OBS ? token < 0 || token > 66 : token < -1 || token >= SLOTS) {
      throw new RangeError('Invalid policy token');
    }
  }
  return payload;
}

async function onnxPolicy() {
  ort.env.wasm.numThreads = 1;
  const session = await ort.InferenceSession.create(dmmAsset, { executionProviders: ['wasm'] });
  return {
    close: () => session.release(),
    async infer(payload) {
      const observations = new BigInt64Array(OBS);
      const chat = new BigInt64Array(CHAT);
      const padding = new Uint8Array(CHAT);
      for (let i = 0; i < OBS; i++) observations[i] = BigInt(payload.readInt32LE(i * 4));
      for (let i = 0; i < CHAT; i++) {
        const id = payload.readInt32LE((OBS + i) * 4);
        chat[i] = BigInt(id);
        padding[i] = Number(id < 0);
      }
      const result = await session.run({
        observations: new ort.Tensor('int64', observations, [1, SLOTS, 256]),
        chat: new ort.Tensor('int64', chat, [1, SLOTS, 13]),
        neighbor_padding: new ort.Tensor('bool', padding, [1, SLOTS, 13]),
      });
      return result.action_probabilities.data;
    },
  };
}

function numpyPolicy() {
  const child = spawn(process.env.PYTHON || 'python3', [
    '-B', resolve(import.meta.dirname, 'cpu_agent13.py'),
    asset('agent13-config.json'), asset('agent13-weights.npz'), String(SLOTS),
  ], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, OPENBLAS_NUM_THREADS: process.env.DEMO_CPU_BLAS_THREADS || '2' },
  });
  let failure;
  child.on('error', (error) => { failure = error; child.stdout.destroy(error); });
  child.stdin.on('error', (error) => { failure = error; });
  const reader = child.stdout[Symbol.asyncIterator]();
  return {
    close: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, 'close').catch(() => undefined);
        child.stdin.end();
        await ended;
      }
    },
    async infer(payload) {
      if (failure) throw failure;
      await new Promise((ok, reject) => child.stdin.write(payload, (error) => error ? reject(error) : ok()));
      const chunks = [];
      let size = 0;
      while (size < OUTPUT_BYTES) {
        const chunk = await reader.next();
        if (chunk.done) throw failure ?? new Error('Agent13 CPU subprocess closed before returning a full response');
        chunks.push(chunk.value);
        size += chunk.value.length;
      }
      assert.equal(size, OUTPUT_BYTES, 'Agent13 output is not one binary frame');
      return unpack(Buffer.concat(chunks, OUTPUT_BYTES));
    },
  };
}

const mime = new Map([
  ['.html', 'text/html; charset=utf-8'], ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'], ['.css', 'text/css; charset=utf-8'],
  ['.wasm', 'application/wasm'], ['.json', 'application/json'], ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'], ['.ico', 'image/x-icon'],
]);

async function serveBuild(root, pathname, head, res) {
  let file;
  try {
    const path = pathname === '/' ? '/index.html' : decodeURIComponent(pathname);
    const requested = resolve(root, '.' + path);
    if (!requested.startsWith(root + sep)) return false;
    file = await realpath(requested);
    if (!file.startsWith(root + sep)) return false;
  } catch {
    return false;
  }
  try {
    const payload = await readFile(file);
    res.writeHead(200, {
      'Content-Type': mime.get(extname(file)) ?? 'application/octet-stream',
      'Content-Length': payload.length, 'X-Content-Type-Options': 'nosniff',
    }).end(head ? undefined : payload);
    return true;
  } catch {
    return false;
  }
}

/** Start the real-policy endpoint for a controlled worker run (100 slots only). */
export async function startCpuPolicyServer({ port = 0, staticBuild = false } = {}) {
  const site = staticBuild ? await realpath(resolve(app, 'site')) : null;
  const policies = new Map();
  let queue = Promise.resolve();
  const warmup = tokenPayload(Array(OBS).fill(66), Array(CHAT).fill(-1));
  const getPolicy = (model) => {
    if (!policies.has(model)) policies.set(model, (async () => {
      const policy = model === 'dmm' ? await onnxPolicy() : numpyPolicy();
      try {
        checked(await policy.infer(warmup));
        return policy;
      } catch (error) {
        await policy.close();
        throw new Error('Cannot initialize ' + CPU[model] + ': ' + error.message, { cause: error });
      }
    })());
    return policies.get(model);
  };
  const server = createServer((req, res) => {
    const origin = 'http://127.0.0.1:' + server.address().port;
    if (req.headers.host !== new URL(origin).host || (req.headers.origin && req.headers.origin !== origin)) {
      res.writeHead(403).end(); return;
    }
    const url = new URL(req.url, origin);
    if (!url.pathname.startsWith('/__mlx/') && site && ['GET', 'HEAD'].includes(req.method)) {
      void serveBuild(site, url.pathname, req.method === 'HEAD', res).then((ok) => { if (!ok) res.writeHead(404).end(); });
      return;
    }
    const model = url.searchParams.get('model') ?? 'dmm';
    if (url.pathname !== '/__mlx/warehouse/100' || !Object.hasOwn(CPU, model) || !['GET', 'POST'].includes(req.method)) {
      res.writeHead(404).end('CPU test endpoint only supports warehouse/100 for dmm and tmm'); return;
    }
    // Read before scheduling inference so a partial body cannot pin the compute queue.
    const input = req.method === 'POST' ? requestTokens(req) : Promise.resolve(null);
    void input.then((payload) => {
      const run = queue.then(async () => {
        const policy = await getPolicy(model);
        if (!payload) {
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ backend: CPU[model], device: 'CPU', slots: SLOTS }));
          return;
        }
        const started = performance.now();
        const values = checked(await policy.infer(payload));
        const elapsed = Math.max(0.001, performance.now() - started).toFixed(3);
        // The worker expects this legacy header even when its test backend isn't MLX.
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'X-MLX-Inference-Ms': elapsed, 'Cache-Control': 'no-store' }).end(pack(values));
      });
      queue = run.catch(() => {});
      return run;
    }).catch((error) => {
      res.writeHead(error instanceof RangeError ? 400 : 500).end(error.message);
    });
  });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  return {
    port: server.address().port,
    async close() {
      server.close();
      await queue;
      await Promise.allSettled([...policies.values()].map(async (policy) => (await policy).close()));
    },
  };
}

async function referenceCheck(port) {
  const input = JSON.parse(await readFile(asset('warehouse-input-100.json'), 'utf8'));
  const reference = JSON.parse(await readFile(asset('warehouse-fp32-reference-100.json'), 'utf8'));
  assert.equal(reference.length, SLOTS * MOVES);
  const response = await fetch('http://127.0.0.1:' + port + '/__mlx/warehouse/100?model=dmm', {
    method: 'POST', body: tokenPayload(input.observations, input.chat),
    headers: { 'Content-Type': 'application/octet-stream' },
  });
  if (!response.ok) throw new Error('DMM reference request failed: ' + await response.text());
  const result = unpack(Buffer.from(await response.arrayBuffer()));
  let agreement = 0;
  for (let i = 0; i < SLOTS * MOVES; i += MOVES) {
    const argmax = (x) => x.indexOf(Math.max(...x));
    if (argmax(result.slice(i, i + MOVES)) === argmax(reference.slice(i, i + MOVES))) agreement++;
  }
  const maxAbsError = Math.max(...result.map((p, i) => Math.abs(p - reference[i])));
  assert.ok(agreement >= 95, 'DMM action agreement with reference fell below 95%');
  console.log(JSON.stringify({ model: 'dmm', backend: CPU.dmm, referenceActionAgreement: agreement + '/' + SLOTS, maxAbsError }));
}

async function main() {
  const serve = process.argv[2] === '--serve';
  const testing = await startCpuPolicyServer({ port: Number(process.env.FASTDMM_MLX_PORT || (serve ? 4192 : 0)), staticBuild: serve });
  if (serve) {
    console.log('CPU test endpoint ready on http://127.0.0.1:' + testing.port);
    process.once('SIGINT', () => void testing.close());
    process.once('SIGTERM', () => void testing.close());
    return;
  }
  try {
    await referenceCheck(testing.port);
    process.env.FASTDMM_MLX_PORT = String(testing.port);
    console.log(JSON.stringify({ orderLifecycleBackends: CPU }));
    const { verifyMlx } = await import('./worker-checks.ts');
    await verifyMlx();
  } finally {
    await testing.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main();

import * as ort from 'onnxruntime-web';

import type { PolicyModel } from './local-mlx';

type BrowserPolicyRuntime = { backend: string; device: string };

const OBS_TOKENS = 256;
const CHAT_SLOTS = 13;
const ACTIONS = 5;
const sessions = new Map<number, Promise<ort.InferenceSession>>();
let configured = false;

function staticBase(): string {
  return import.meta.env.BASE_URL || '/';
}

function configureOrt(): void {
  if (configured) return;
  configured = true;
  // GitHub Pages serves the worker and the model from the project-site base
  // path. Keeping the WASM binaries in a public directory avoids a CDN or a
  // local server requirement and also works from a sub-path during development.
  ort.env.wasm.wasmPaths = new URL(`${staticBase()}ort/`, self.location.origin).toString();
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
}

function modelUrl(slots: number): URL {
  const name = slots > 100 ? 'fastdmm-0.8m-1000.onnx' : 'fastdmm-0.8m.onnx';
  return new URL(`${staticBase()}runtime/${name}`, self.location.origin);
}

async function sessionFor(slots: number): Promise<ort.InferenceSession> {
  configureOrt();
  let session = sessions.get(slots);
  if (!session) {
    const url = modelUrl(slots);
    session = ort.InferenceSession.create(url.toString(), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    sessions.set(slots, session);
  }
  return session;
}

export function browserPolicySlots(count: number): number {
  return count <= 100 ? 100 : 1000;
}

export async function prepareBrowserPolicy(slots: number, model: PolicyModel): Promise<BrowserPolicyRuntime> {
  if (model !== 'dmm') {
    throw new Error('TMM is available with the local inference service. Select DMM for the browser demo.');
  }
  await sessionFor(slots);
  return { backend: 'ONNX Runtime Web', device: 'WebAssembly' };
}

export async function runBrowserPolicy(
  slots: number, model: PolicyModel, observations: Int32Array, chat: Int32Array,
): Promise<{ values: Float32Array; nativeMs: number }> {
  if (model !== 'dmm') {
    throw new Error('TMM is available with the local inference service. Select DMM for the browser demo.');
  }
  const started = performance.now();
  const session = await sessionFor(slots);
  const obs = new BigInt64Array(observations.length);
  const neighborIds = new BigInt64Array(chat.length);
  const padding = new Uint8Array(chat.length);
  for (let i = 0; i < observations.length; i++) obs[i] = BigInt(observations[i]);
  for (let i = 0; i < chat.length; i++) {
    const id = chat[i];
    neighborIds[i] = BigInt(id);
    padding[i] = id < 0 ? 1 : 0;
  }
  const result = await session.run({
    observations: new ort.Tensor('int64', obs, [1, slots, OBS_TOKENS]),
    chat: new ort.Tensor('int64', neighborIds, [1, slots, CHAT_SLOTS]),
    neighbor_padding: new ort.Tensor('bool', padding, [1, slots, CHAT_SLOTS]),
  });
  const output = result.action_probabilities;
  if (!output || output.data.length !== slots * ACTIONS) {
    throw new Error('Unexpected browser DMM output shape.');
  }
  return { values: Float32Array.from(output.data as Float32Array), nativeMs: Math.max(0.001, performance.now() - started) };
}

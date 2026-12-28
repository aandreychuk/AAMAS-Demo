import * as ort from 'onnxruntime-web';

import type { PolicyModel } from './local-mlx';

type BrowserPolicyRuntime = { backend: string; device: string };

const OBS_TOKENS = 256;
const CHAT_SLOTS = 13;
const ACTIONS = 5;
const sessions = new Map<string, Promise<ort.InferenceSession>>();
type BrowserPolicySpec = { file: (slots: number) => string; batched: boolean };
// Adding another browser policy only requires an asset and one entry here.
const browserPolicies: Record<PolicyModel, BrowserPolicySpec> = {
  dmm: { file: slots => slots === 100 ? 'fastdmm-0.8m.onnx' : `fastdmm-0.8m-${slots}.onnx`, batched: true },
  tmm: { file: slots => `agent13-tmm-${slots}.onnx`, batched: false },
};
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

function modelUrl(slots: number, model: PolicyModel): URL {
  const name = browserPolicies[model].file(slots);
  return new URL(`${staticBase()}runtime/${name}`, self.location.origin);
}

async function sessionFor(slots: number, model: PolicyModel): Promise<ort.InferenceSession> {
  configureOrt();
  const key = `${model}:${slots}`;
  let session = sessions.get(key);
  if (!session) {
    const url = modelUrl(slots, model);
    session = ort.InferenceSession.create(url.toString(), {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    });
    sessions.set(key, session);
  }
  return session;
}

export function browserPolicySlots(count: number): number {
  return count <= 100 ? 100 : 1000;
}

export async function prepareBrowserPolicy(slots: number, model: PolicyModel): Promise<BrowserPolicyRuntime> {
  await sessionFor(slots, model);
  return { backend: 'ONNX Runtime Web', device: 'WebAssembly' };
}

export async function runBrowserPolicy(
  slots: number, model: PolicyModel, observations: Int32Array, chat: Int32Array,
): Promise<{ values: Float32Array; nativeMs: number }> {
  const started = performance.now();
  const session = await sessionFor(slots, model);
  const obs = new BigInt64Array(observations.length);
  const neighborIds = new BigInt64Array(chat.length);
  const padding = new Uint8Array(chat.length);
  for (let i = 0; i < observations.length; i++) obs[i] = BigInt(observations[i]);
  for (let i = 0; i < chat.length; i++) {
    const id = chat[i];
    neighborIds[i] = BigInt(id);
    padding[i] = id < 0 ? 1 : 0;
  }
  const spec = browserPolicies[model];
  // TMM takes two rank-2 tensors. DMM also expects a batch axis and a padding mask.
  const feeds: Record<string, ort.Tensor> = !spec.batched
    ? {
      observations: new ort.Tensor('int64', obs, [slots, OBS_TOKENS]),
      chat: new ort.Tensor('int64', neighborIds, [slots, CHAT_SLOTS]),
    }
    : {
      observations: new ort.Tensor('int64', obs, [1, slots, OBS_TOKENS]),
      chat: new ort.Tensor('int64', neighborIds, [1, slots, CHAT_SLOTS]),
      neighbor_padding: new ort.Tensor('bool', padding, [1, slots, CHAT_SLOTS]),
    };
  const result = await session.run(feeds);
  const output = result.action_probabilities;
  if (!output || output.data.length !== slots * ACTIONS) {
    throw new Error(`Unexpected browser ${model.toUpperCase()} output shape.`);
  }
  return { values: Float32Array.from(output.data as Float32Array), nativeMs: Math.max(0.001, performance.now() - started) };
}

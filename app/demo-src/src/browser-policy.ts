import * as ort from 'onnxruntime-web/wasm';

import type { PolicyModel } from './local-mlx';

type BrowserPolicyRuntime = { backend: string; device: string };

const OBS_TOKENS = 256;
const CHAT_SLOTS = 13;
const ACTIONS = 5;
type BrowserProvider = 'webgpu' | 'wasm';
type BrowserPolicySpec = {
  file: (slots: number) => string;
  webgpuFiles?: (slots: number) => readonly string[];
  webgpu?: boolean;
  batched: boolean;
};
type BrowserSession = { session: ort.InferenceSession; provider: BrowserProvider };
const sessions = new Map<string, Promise<BrowserSession>>();
const wasmSessions = new Map<string, Promise<BrowserSession>>();
let webgpuOrt: typeof ort | null = null;
// Adding another browser policy only requires an asset and one entry here.
const browserPolicies: Record<PolicyModel, BrowserPolicySpec> = {
  dmm: {
    file: slots => slots === 100 ? 'fastdmm-0.8m.onnx' : `fastdmm-0.8m-${slots}.onnx`,
    // This graph fuses the attention and normalization blocks used by the
    // WebGPU provider. The 1,000-slot graph falls back to the regular export.
    webgpuFiles: slots => slots === 100
      ? ['fastdmm-0.8m-webgpu-fp16.onnx', 'fastdmm-0.8m-webgpu.onnx']
      : [],
    batched: true,
  },
  // The Agent13 export contains integer/control-flow operators that are not
  // reliably executable by ONNX Runtime Web's WebGPU provider. Keep TMM on
  // WASM so changing models never stalls on a provider compilation attempt.
  tmm: { file: slots => `agent13-tmm-${slots}.onnx`, webgpu: false, batched: false },
};
let configured = false;
let webGpuAvailable: Promise<boolean> | null = null;
let selectedProvider: BrowserProvider = 'wasm';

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
  // SharedArrayBuffer is unavailable on ordinary GitHub Pages, so threaded
  // WASM would fall back or fail there. Use a few workers when a host supplies
  // the required cross-origin isolation headers.
  const isolated = Boolean((globalThis as typeof globalThis & { crossOriginIsolated?: boolean }).crossOriginIsolated);
  ort.env.wasm.numThreads = isolated ? Math.max(1, Math.min(4, self.navigator.hardwareConcurrency || 1)) : 1;
  ort.env.wasm.proxy = false;
}

function modelUrl(slots: number, model: PolicyModel, name = browserPolicies[model].file(slots)): URL {
  return new URL(`${staticBase()}runtime/${name}`, self.location.origin);
}

function hasWebGpu(): Promise<boolean> {
  if (webGpuAvailable) return webGpuAvailable;
  webGpuAvailable = (async () => {
    const gpu = (self.navigator as Navigator & {
      gpu?: { requestAdapter: () => Promise<unknown> };
    }).gpu;
    if (!gpu || typeof gpu.requestAdapter !== 'function') return false;
    try {
      return Boolean(await gpu.requestAdapter());
    } catch {
      return false;
    }
  })();
  return webGpuAvailable;
}

async function createSession(
  slots: number,
  model: PolicyModel,
  provider: BrowserProvider,
  name: string,
): Promise<BrowserSession> {
  const runtime = provider === 'webgpu'
    ? (webgpuOrt ??= await import('onnxruntime-web/webgpu'))
    : ort;
  const url = modelUrl(slots, model, name);
  if (provider === 'webgpu') runtime.env.webgpu.powerPreference = 'high-performance';
  const session = await runtime.InferenceSession.create(url.toString(), {
    executionProviders: provider === 'webgpu' ? ['webgpu'] : ['wasm'],
    graphOptimizationLevel: 'all',
  });
  return { session, provider };
}

async function sessionFor(slots: number, model: PolicyModel): Promise<BrowserSession> {
  configureOrt();
  const key = `${model}:${slots}`;
  let session = sessions.get(key);
  if (!session) {
    session = (async () => {
      const spec = browserPolicies[model];
      const candidates: Array<{ provider: BrowserProvider; name: string }> = [];
      if (spec.webgpu !== false && await hasWebGpu()) {
        const optimized = spec.webgpuFiles?.(slots) ?? [];
        for (const name of optimized) candidates.push({ provider: 'webgpu', name });
        const regular = spec.file(slots);
        if (!optimized.includes(regular)) candidates.push({ provider: 'webgpu', name: regular });
      }
      candidates.push({ provider: 'wasm', name: spec.file(slots) });

      let lastError: unknown;
      for (const candidate of candidates) {
        try {
          const result = await createSession(slots, model, candidate.provider, candidate.name);
          selectedProvider = result.provider;
          return result;
        } catch (error) {
          lastError = error;
        }
      }
      throw lastError instanceof Error ? lastError : new Error('No browser inference backend is available.');
    })().catch(error => {
      sessions.delete(key);
      throw error;
    });
    sessions.set(key, session);
  }
  const result = await session;
  // A cached session can come from either provider. Keep the reported
  // provider tied to the session we actually return after a model switch.
  selectedProvider = result.provider;
  return result;
}

async function wasmSessionFor(slots: number, model: PolicyModel): Promise<BrowserSession> {
  configureOrt();
  const key = `${model}:${slots}`;
  let session = wasmSessions.get(key);
  if (!session) {
    session = createSession(slots, model, 'wasm', browserPolicies[model].file(slots))
      .catch(error => {
        wasmSessions.delete(key);
        throw error;
      });
    wasmSessions.set(key, session);
  }
  const result = await session;
  selectedProvider = result.provider;
  return result;
}

export function browserPolicySlots(count: number): number {
  return count <= 100 ? 100 : 1000;
}

export async function prepareBrowserPolicy(slots: number, model: PolicyModel): Promise<BrowserPolicyRuntime> {
  await sessionFor(slots, model);
  return { backend: 'ONNX Runtime Web', device: selectedProvider === 'webgpu' ? 'WebGPU' : 'WebAssembly' };
}

export async function runBrowserPolicy(
  slots: number, model: PolicyModel, observations: Int32Array, chat: Int32Array,
): Promise<{ values: Float32Array; nativeMs: number; provider: BrowserProvider }> {
  const started = performance.now();
  let runtime = await sessionFor(slots, model);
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
  let result: ort.InferenceSession.ReturnType;
  try {
    result = await runtime.session.run(feeds);
  } catch (error) {
    // Some models can be compiled by WebGPU but still contain an operator or
    // tensor type that the provider cannot execute. Keep model switching live
    // by replacing that cached session with the WASM implementation and retrying
    // the same inference once.
    if (runtime.provider !== 'webgpu') throw error;
    runtime = await wasmSessionFor(slots, model);
    const key = `${model}:${slots}`;
    sessions.set(key, Promise.resolve(runtime));
    result = await runtime.session.run(feeds);
  }
  const output = result.action_probabilities;
  if (!output || output.data.length !== slots * ACTIONS) {
    throw new Error(`Unexpected browser ${model.toUpperCase()} output shape.`);
  }
  return {
    values: Float32Array.from(output.data as Float32Array),
    nativeMs: Math.max(0.001, performance.now() - started),
    provider: runtime.provider,
  };
}

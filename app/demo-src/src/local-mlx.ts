type Scene = 'warehouse' | 'maze';
export type PolicyModel = 'dmm' | 'tmm';

const STATIC_RUNTIME = import.meta.env.VITE_STATIC_RUNTIME === '1';

export function isPolicyModel(value: unknown): value is PolicyModel {
  return value === 'dmm' || value === 'tmm';
}

export function modelBackend(model: PolicyModel): string {
  return model === 'tmm' ? 'MLX FP32' : 'MLX FP16';
}

export function browserRuntimeEnabled(): boolean {
  return STATIC_RUNTIME;
}

let desiredLight = false;
let sentLight: boolean | null = null;
let sendingLight = false;
let retryLightAt = 0;

export function setControllerLight(hasBrokenAgents: boolean, refresh = false): void {
  desiredLight = hasBrokenAgents;
  if (refresh) sentLight = null;
  if (!sendingLight && desiredLight !== sentLight && performance.now() >= retryLightAt) {
    void sendControllerLight();
  }
}

async function sendControllerLight(): Promise<void> {
  sendingLight = true;
  try {
    while (desiredLight !== sentLight) {
      const state = desiredLight;
      const response = await fetch('/__mlx/controller-light', {
        method: 'POST', body: state ? '1' : '0', signal: AbortSignal.timeout(2000),
      });
      if (!response.ok) throw new Error(`Controller light request failed (${response.status})`);
      sentLight = state;
    }
  } catch {
    // Try again on a later simulation frame without interrupting the demo.
    retryLightAt = performance.now() + 1000;
  } finally {
    sendingLight = false;
  }
}

function modelUrl(scene: Scene, slots: number, model: PolicyModel): URL {
  const url = new URL(`/__mlx/${scene}/${slots}`, self.location.origin);
  url.searchParams.set('model', model);
  return url;
}

export type ModelRuntimeInfo = { backend: string; device: string };

export function legacyModelRuntime(model: PolicyModel): ModelRuntimeInfo {
  return { backend: modelBackend(model), device: 'Metal' };
}

export async function prepareMlx(scene: Scene, slots: number, model: PolicyModel): Promise<void>;
export async function prepareMlx(scene: Scene, slots: number, model: PolicyModel, reportBackend: true): Promise<ModelRuntimeInfo>;
export async function prepareMlx(scene: Scene, slots: number, model: PolicyModel, reportBackend = false): Promise<void | ModelRuntimeInfo> {
  if (STATIC_RUNTIME) {
    if (scene !== 'warehouse') throw new Error('The static browser build supports the warehouse demo only.');
    const { prepareBrowserPolicy } = await import('./browser-policy');
    const ready = await prepareBrowserPolicy(slots, model);
    return reportBackend ? ready : undefined;
  }
  const response = await fetch(modelUrl(scene, slots, model), { signal: AbortSignal.timeout(30000) });
  if (!response.ok) throw new Error('Local MLX initialization failed (' + response.status + ')');
  // Classic and Maze retain the original prepare-only protocol.
  if (!reportBackend) return;
  const fallback = legacyModelRuntime(model);
  const label = (value: unknown): string | null => {
    if (typeof value !== 'string' || value.length > 64) return null;
    const trimmed = value.trim();
    return /^[A-Za-z0-9][A-Za-z0-9 ._+/():-]*$/.test(trimmed) ? trimmed : null;
  };
  try {
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) return fallback;
    const metadata = data as Partial<Record<keyof ModelRuntimeInfo, unknown>>;
    const backend = label(metadata.backend);
    const device = label(metadata.device);
    return backend && device ? { backend, device } : fallback;
  } catch {
    // Older native servers and test doubles legitimately return no metadata.
    return fallback;
  }
}

export async function runMlx(scene: Scene, slots: number, model: PolicyModel, observations: Int32Array, chat: Int32Array, voteNoise?: Float32Array) {
  if (STATIC_RUNTIME) {
    if (scene !== 'warehouse' || voteNoise) throw new Error('The static browser build supports warehouse inference only.');
    const { runBrowserPolicy } = await import('./browser-policy');
    return runBrowserPolicy(slots, model, observations, chat);
  }
  const tokenBytes = observations.byteLength + chat.byteLength;
  const input = new ArrayBuffer(tokenBytes + (voteNoise?.byteLength ?? 0));
  const tokens = new Int32Array(input, 0, observations.length + chat.length);
  tokens.set(observations);
  tokens.set(chat, observations.length);
  if (voteNoise) new Float32Array(input, tokenBytes).set(voteNoise);
  const response = await fetch(modelUrl(scene, slots, model), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: input,
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Local MLX inference failed (${response.status}): ${await response.text()}`);
  const nativeMs = Number(response.headers.get('X-MLX-Inference-Ms'));
  const values = new Float32Array(await response.arrayBuffer());
  const expected = scene === 'warehouse' ? slots * 5 : 4 * slots * 6;
  if (values.length !== expected || !Number.isFinite(nativeMs) || nativeMs <= 0) {
    throw new Error('Unexpected response from local MLX');
  }
  return { values, nativeMs };
}

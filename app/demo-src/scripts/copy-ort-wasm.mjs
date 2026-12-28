import { cp, mkdir, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const source = resolve(root, 'node_modules/onnxruntime-web/dist');
const target = resolve(root, 'public/ort');
await mkdir(target, { recursive: true });
for (const name of await readdir(source)) {
  // ORT 1.30 loads the selected WASM build through a sibling ESM loader
  // (for example ort-wasm-simd-threaded.jsep.mjs). Pages must contain both
  // that module and its matching binary.
  if (name.startsWith('ort-wasm-') && (name.endsWith('.wasm') || name.endsWith('.mjs'))) {
    await cp(resolve(source, name), resolve(target, name));
  }
}

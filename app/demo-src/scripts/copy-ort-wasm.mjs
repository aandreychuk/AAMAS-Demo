import { cp, mkdir, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const source = resolve(root, 'node_modules/onnxruntime-web/dist');
const target = resolve(root, 'public/ort');
await mkdir(target, { recursive: true });
for (const name of await readdir(source)) {
  if (name.endsWith('.wasm')) await cp(resolve(source, name), resolve(target, name));
}

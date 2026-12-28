import type { PolicyModel } from './local-mlx';

const storageKey = 'demo-orders-model';
let model: PolicyModel = 'dmm';
try {
  if (import.meta.env.VITE_STATIC_RUNTIME !== '1' && localStorage.getItem(storageKey) === 'tmm') model = 'tmm';
} catch { /* Storage may be disabled. */ }

export function selectedModel(): PolicyModel {
  return model;
}

export function chooseModel(next: PolicyModel): void {
  if (import.meta.env.VITE_STATIC_RUNTIME === '1' && next !== 'dmm') return;
  if (model === next) return;
  model = next;
  try { localStorage.setItem(storageKey, model); } catch { /* Storage may be disabled. */ }
  window.dispatchEvent(new Event('demo:modelchange'));
}

export function bindModelToggles(root: HTMLElement): void {
  if (import.meta.env.VITE_STATIC_RUNTIME === '1') {
    for (const button of root.querySelectorAll<HTMLElement>('button[data-model-toggle]')) button.hidden = true;
    return;
  }
  for (const button of root.querySelectorAll<HTMLButtonElement>('button[data-model-toggle]')) {
    button.addEventListener('click', () => {
      chooseModel(model === 'dmm' ? 'tmm' : 'dmm');
    });
  }
}

import type { PolicyModel } from './local-mlx';

const storageKey = 'demo-orders-model';
let model: PolicyModel = 'dmm';
try {
  if (localStorage.getItem(storageKey) === 'tmm') model = 'tmm';
} catch { /* Storage may be disabled. */ }

export function selectedModel(): PolicyModel {
  return model;
}

export function chooseModel(next: PolicyModel): void {
  if (model !== next) {
    model = next;
    try { localStorage.setItem(storageKey, model); } catch { /* Storage may be disabled. */ }
  }
  // Re-dispatch even when the value is unchanged. This repairs a lost worker
  // command after a restart without asking the user to select the other model
  // first.
  window.dispatchEvent(new Event('demo:modelchange'));
}

export function bindModelToggles(root: HTMLElement): void {
  for (const button of root.querySelectorAll<HTMLButtonElement>('button[data-model-toggle]')) {
    button.addEventListener('click', () => {
      chooseModel(model === 'dmm' ? 'tmm' : 'dmm');
    });
  }
}

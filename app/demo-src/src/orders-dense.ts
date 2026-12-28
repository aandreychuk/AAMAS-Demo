import { goalText } from './orders-dispatch-demo';
import { DEFAULT_STRATEGIES, type ScenarioPreset } from './sim/presets';
import type { SimStore } from './sim/store';

/** Small controlled example using the real floor and the normal 44×33 format. */
export function denseCornerPreset(): ScenarioPreset {
  const storage = [39, 38, 83, 49, 94, 95, 96, 97, 98, 99, 100];
  return {
    schema: 'demo-aamas/preset-v1', width: 44, height: 33, agents: 3, storage,
    stock: storage.slice(0, 8).map((cell, product) => ({ cell, product, remaining: 12 })),
    run: { seed: 1, fillRatio: 0.8, productCount: 8, maxTripsPerStation: 1,
      pickTicks: 3, storagePolicy: 'original', denseStorage: true, clearingPolicy: 'serial' },
    strategies: DEFAULT_STRATEGIES,
    demand: { demandPreset: 'manual', orderRate: 0, demandWeights: Array<number>(8).fill(1), demandSwitchTick: 1000 },
  };
}

type Kind = 'order' | 'station' | 'pallet' | 'robot';
export function createDensePanel(container: HTMLElement, bridge: { store: SimStore },
  inspect: (kind: Kind, id: number) => void, loadExample: () => void) {
  const panel = document.createElement('details');
  panel.id = 'orders-dense';
  panel.className = 'orders-dispatch-demo';
  panel.innerHTML = '<summary>Dense storage &amp; route clearing</summary><div></div>' +
    '<details><summary>Controlled clearing experiment</summary><p>A corner pallet is boxed in. ' +
    'Load the example settings, select Apply &amp; restart, then submit A × 1.</p>' +
    '<button type="button" id="dense-corner-preset">Load example settings</button></details>';
  panel.querySelector('#dense-corner-preset')!.addEventListener('click', loadExample);
  const body = panel.querySelector('div')!;
  container.prepend(panel);
  let previous = '', planOpen = false;
  const titles = { idle: 'Waiting for a blocked job', waiting: 'Waiting to clear a route', moving: 'Moving blocking pallets',
    cleared: 'Route cleared', unresolved: 'No clearing plan available' };
  const stages = { toPallet: 'Approaching pallet', grab: 'Lifting pallet', toStorage: 'Carrying to buffer', park: 'Placing pallet' };
  function update(): void {
    const { store } = bridge;
    const state = store.denseClearing;
    const active = !!store.config?.denseStorage;
    const key = JSON.stringify([active, state, store.relocations]);
    if (key === previous) return;
    previous = key;
    body.replaceChildren();
    const add = (message: string, host: HTMLElement = body) => {
      const p = document.createElement('p');
      p.textContent = message;
      host.append(p);
      return p;
    };
    const link = (host: HTMLElement, kind: Kind, id: number) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = kind[0].toUpperCase() + kind.slice(1) + ' #' + id;
      b.addEventListener('click', () => inspect(kind, id));
      host.append(' ', b);
    };
    if (!active) { add('Enable dense storage in Layout to allow pallet storage in travel lanes.'); return; }
    if (!state) return;
    if (state.status === 'waiting' || state.status === 'moving') add('Map markers: amber = blocked route ends; green = reserved buffers.');
    body.dataset.status = state.status;
    body.dataset.selected = state.selected ?? '';
    const cell = (id: number) => goalText(id, store.config?.width ?? 44);
    add(titles[state.status]);
    if (state.request) {
      const r = state.request;
      const target = add('Requested loaded route: ' + cell(r.from) + ' → ' + cell(r.to));
      link(target, 'order', r.orderId); link(target, 'pallet', r.palletId); link(target, 'station', r.stationId);
    }
    if (state.selected) add('Selected: ' + state.selected + ' · ' + state.policy + ' policy'
      + (state.waveCount ? ' · ' + state.waveCount + ' move groups' : ''));
    if (state.reason) add('Planner: ' + state.reason.replace(/-/g, ' '));
    for (const policy of ['serial', 'parallel'] as const) {
      const plan = state[policy];
      if (!plan) continue;
      add((policy === 'serial' ? 'Serial (one robot)' : 'Parallel (multiple robots)') + ': ' +
        (plan.status === 'found' ? plan.ticks + ' estimated ticks · ' + plan.waves.length + ' move groups'
          : plan.status === 'clear' ? 'already clear' : plan.status === 'budget' ? 'search limit reached' : 'no feasible plan found'));
    }
    const chosen = state.selected ? state[state.selected] : null;
    if (chosen?.waves.length) {
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = 'Selected plan actions';
      details.append(summary);
      chosen.waves.forEach((moves, index) => {
        add('Group ' + (index + 1) + (moves.length > 1 ? ' · moves run together' : ' · one move'), details);
        for (const move of moves) {
          const row = add(cell(move.from) + ' → ' + cell(move.to) + ' · ' + move.ticks + ' estimated ticks', details);
          link(row, 'robot', move.robotId); link(row, 'pallet', move.palletId);
        }
      });
      details.open = planOpen;
      details.addEventListener('toggle', () => { planOpen = details.open; });
      body.append(details);
    }
    for (const move of store.relocations) {
      const row = add(stages[move.stage] + ': ' + cell(move.from) + ' → ' + cell(move.to) + ' (reserved buffer)');
      link(row, 'robot', move.robotId); link(row, 'pallet', move.palletId);
    }
  }
  update();
  return { update };
}

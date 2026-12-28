import './orders-panel.css';
import { formatFixed } from './i18n';
import { parseOrderText } from './sim/arrivals';
import { DEFAULT_PRODUCT_COUNT, PRODUCTS, productCode } from './sim/catalog';
import { BASE_FLOW, ORDER_LIMITS } from './sim/orders';
import type { SimStore } from './sim/store';
import type { DemandState, Flow } from './sim/types';

type Bridge = { store: SimStore; send: (action: string, extra?: Record<string, unknown>) => void };
type Response = { type: string; message?: string; demand?: DemandState; arrivalTick?: number; trace?: unknown[] };
const reasons: Record<string, string> = {
  storageBlocked: 'Waiting for a storage route to clear',
  noStation: 'No free station',
  noStock: 'Waiting for available stock',
  noRobot: 'No idle robot',
  noStorage: 'No free location',
  stationBusy: 'Trip limit K reached',
  beltWindow: 'Waiting for a belt slot',
  movement: 'Waiting for movement',
  service: 'Waiting for service',
  invalid: 'Invalid order',
};
const states: Record<string, string> = {
  queued: 'Queued', assigned: 'Assigned', assembling: 'Packing',
  assembled: 'Packed', onBelt: 'On belt', shipped: 'Shipped',
  rejected: 'Rejected',
};
const milestones = [
  'Arrived', 'Assigned', 'Last unit',
  'On belt', 'Shipped',
] as const;

/** Orders only. The worker remains authoritative; form edits never reset the run. */
export function createOrdersPanel(bridge: Bridge) {
  const panel = document.createElement('div');
  panel.innerHTML = `
    <section class="orders-panel" id="manual-order" popover aria-label="New order">
    <fieldset id="order-entry-fields" disabled>
      <form id="order-entry">
        <label for="order-text">Manual order by SKU</label>
        <div class="order-row"><input id="order-text" autofocus required placeholder="A×2 B×1" autocomplete="off">
          <button>Add</button></div>
        <small>1–5 types, 1–4 units each, up to 18 total</small>
      </form>
    </fieldset>
    <output id="order-feedback" aria-live="polite"></output>
    </section>
    <section class="orders-panel" id="live-demand">
    <div id="demand-replay" hidden>Replaying recorded arrivals</div>
    <fieldset id="order-demand-fields" disabled>
      <section class="workspace-card"><div class="ops-title"><h2>Incoming orders</h2><small id="ops-arrival-rate"></small></div><form id="demand-settings">
        <div class="order-row">
          <label><span>Product popularity</span>
            <select id="demand-preset">
              <option value="uniform">Uniform</option>
              <option value="bestseller">Bestseller · A</option>
              <option value="pareto">Pareto</option>
              <option value="switch">Switch A → B</option>
              <option value="weighted">Custom weights</option>
              <option value="overlap-high">High SKU overlap</option>
              <option value="overlap-mid">Medium SKU overlap</option>
              <option value="overlap-low">Low SKU overlap</option>
              <option value="manual">Manual only</option>
            </select>
          </label>
          <label><span>Per 1000 ticks</span>
            <input id="demand-rate" type="number" step="any" min="0" max="100000" required>
          </label>
        </div>
        <details id="flow-options"><summary>Order size and load profile</summary>
        <div class="order-row">
          <label>Load profile<select id="flow-profile"><option value="steady">Steady</option><option value="peak">One peak</option><option value="waves">Repeating peaks</option></select></label>
          <label>Distinct items<div class="ops-pair"><input id="flow-min" type="number" min="1" max="5" aria-label="Minimum items" required>–<input id="flow-max" type="number" min="1" max="5" aria-label="Maximum items" required></div></label>
          <label>Units / item<select id="flow-units"><option value="1">1</option><option value="2">1–2</option><option value="3">1–3</option><option value="4">1–4</option></select></label>
        </div>
        <div class="setup-grid" id="ops-peak" hidden>
          <label>Peak / 1000<input id="flow-peak" type="number" min="0" max="100000" required></label>
          <label>Start at tick<input id="flow-start" type="number" min="0" max="1000000000" required></label>
          <label>Duration in ticks<input id="flow-duration" type="number" min="1" max="1000000000" required></label>
          <label>Repeat every<input id="flow-period" type="number" min="2" max="1000000000" required></label>
        </div>
        </details>
        <label id="demand-switch-row" hidden><span>Switch at tick</span>
          <input id="demand-switch" type="number" min="0" step="1" required></label>
        <div id="demand-weights" class="order-grid" hidden>${PRODUCTS.map(({ code }) =>
          `<label>${code}<input type="number" min="0" step="any" value="1" required></label>`
        ).join('')}</div>
        <div class="order-row" id="flow-ramp">
          <label>Transition (ticks)<input id="flow-duration-change" type="number" min="0" max="1000000" step="1" required></label>
          <small>0 for an instant change</small>
        </div>
        <button>Apply to future orders</button>
        <div id="flow-transition" hidden>
          <progress aria-label="Demand transition" max="1" value="0"></progress>
          <span></span>
        </div>
        <output id="flow-feedback" role="status"></output>
      </form></section>
    </fieldset>
    </section>
    <section class="orders-panel" id="order-analysis">
    <details class="workspace-card"><summary>SKU demand share</summary>
    <div id="demand-total"></div>
    <div class="order-grid">${PRODUCTS.map(({ code, color }) =>
      `<div><b style="color:${color}">${code}</b> <span class="order-share"></span></div>`
    ).join('')}</div></details>
    </section>
    <div id="order-lookup">
    <div class="order-row"><label for="order-id">Order ID</label>
      <input id="order-id" type="number" min="0" step="1"></div>
    <div id="order-progress"></div>
    <dl id="order-times">${milestones.map(en =>
      `<dt>${en}</dt><dd></dd>`).join('')}</dl>
    </div>
    <details class="orders-panel workspace-card" id="order-trace"><summary>Arrival trace JSON</summary>
    <div class="order-row">
      <button id="trace-export" disabled>Save JSON</button>
      <button id="trace-replay" disabled>Replay JSON</button>
    </div>
    <input id="trace-file" type="file" accept=".json,application/json" hidden>
    <button id="trace-live" hidden>Back to live demand</button>
    <small>Replay and return both restart at tick 0.</small><output id="trace-feedback" role="status"></output></details>`;
  // Keep the form bindings when the workspace places each section in its own pane.
  const fields = new Map(Array.from(panel.querySelectorAll<HTMLElement>('[id]'), node => [node.id, node]));
  const el = <T extends HTMLElement = HTMLElement>(selector: string) => fields.get(selector.slice(1)) as T;
  const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };
  const manual = el<HTMLInputElement>('#order-text');
  const rate = el<HTMLInputElement>('#demand-rate');
  const preset = el<HTMLSelectElement>('#demand-preset');
  const changeAt = el<HTMLInputElement>('#demand-switch');
  const weights = Array.from(panel.querySelectorAll<HTMLInputElement>('#demand-weights input'));
  const shares = panel.querySelectorAll<HTMLElement>('.order-share');
  const orderId = el<HTMLInputElement>('#order-id');
  const times = panel.querySelectorAll<HTMLElement>('#order-times dd');
  const feedback = el('#order-feedback');
  const field = (id: string) => el<HTMLInputElement>('#flow-' + id);
  const transitionTicks = field('duration-change');
  const transition = el('#flow-transition');
  const progress = transition.querySelector('progress')!;
  const progressText = transition.querySelector('span')!;
  const profile = el<HTMLSelectElement>('#flow-profile');
  const units = el<HTMLSelectElement>('#flow-units');
  profile.addEventListener('change', () => {
    if (Number(field('start').value) < store.tick) field('start').value = String(store.tick + 50);
    showFields();
  });
  const file = el<HTMLInputElement>('#trace-file');
  const { store } = bridge;
  const skuCount = () => store.demand?.units.length ?? DEFAULT_PRODUCT_COUNT;

  function report(message: string, error = false): void {
    text(feedback, message);
    feedback.classList.toggle('order-error', error);
  }
  function showFields(): void {
    el('#ops-peak').hidden = profile.value === 'steady' || preset.value === 'manual';
    field('period').parentElement!.hidden = profile.value !== 'waves';
    el('#ops-peak').querySelectorAll('input').forEach(input =>
      input.disabled = el('#ops-peak').hidden || input.parentElement!.hidden);
    rate.disabled = preset.value === 'manual';
    el('#flow-ramp').hidden = transitionTicks.disabled = rate.disabled;
    el('#demand-switch-row').hidden = changeAt.disabled = preset.value !== 'switch';
    el('#demand-weights').hidden = preset.value !== 'weighted';
    const count = skuCount();
    weights.forEach((weight, i) => {
      weight.disabled = preset.value !== 'weighted' || i >= count;
      weight.parentElement!.hidden = i >= count;
    });
    shares.forEach((node, i) => { node.parentElement!.hidden = i >= count; });
    manual.placeholder = count > 26 ? 'A×2 AA×1' : 'A×2 B×1';
  }
  function configure(demand: DemandState): void {
    orderButton.disabled = el<HTMLFieldSetElement>('#order-entry-fields').disabled = demand.replay;
    if (demand.replay) el('#manual-order').hidePopover();
    text(el('#trace-feedback'), '');
    el<HTMLFieldSetElement>('#order-demand-fields').disabled = demand.replay;
    el('#demand-replay').hidden = el('#trace-live').hidden = !demand.replay;
    el<HTMLButtonElement>('#trace-export').disabled = el<HTMLButtonElement>('#trace-replay').disabled = false;
    rate.value = String(demand.orderRate);
    const flow = demand.flow ?? BASE_FLOW;
    el<HTMLDetailsElement>('#flow-options').open = flow.profile !== 'steady';
    profile.value = flow.profile;
    units.value = String(flow.unitsPerLine);
    for (const [key, value] of Object.entries({ min: flow.minLines, max: flow.maxLines, start: flow.start,
      duration: flow.duration, period: flow.period, peak: flow.peakRate })) field(key).value = String(value);
    text(el('#flow-feedback'), '');
    preset.value = demand.demandPreset;
    changeAt.value = String(demand.demandSwitchTick ?? 1000);
    if (demand.demandPreset === 'weighted') {
      weights.forEach((input, i) => { input.value = String(demand.demandWeights[i] ?? 0); });
    }
    showFields();
  }
  function update(newRun = false): void {
    const demand = store.demand;
    if (!demand) return;
    if (newRun) {
      manual.value = orderId.value = '';
      transitionTicks.value = String(store.config?.inbound?.interval ?? 0);
      report('');
      configure(demand);
    }
    const ramp = demand.transition;
    transition.hidden = !ramp;
    if (ramp) {
      progress.value = Math.max(0, Math.min(1, (store.tick - ramp.start) / (ramp.end - ramp.start)));
      text(progressText, Math.floor(progress.value * 100) + '% new demand / ' + (ramp.end - store.tick) + ' ticks left');
    }
    const effective = demand.effectiveRate ?? demand.orderRate;
    text(el('#ops-arrival-rate'), demand.replay ? 'Replay' : Math.round(effective * 10) / 10 + ' / 1000 now');
    const total = demand.units.reduce((a, b) => a + b, 0);
    text(el('#demand-total'), 'Incoming units' + ': ' + total);
    shares.forEach((node, i) => {
      const units = demand.units[i] ?? 0;
      text(node, total ? formatFixed(100 * units / total, 1) + '%' : '–');
      node.title = String(units);
    });
    orderId.placeholder = demand.orders ? String(demand.orders - 1) : '–';
    const order = store.order(orderId.value === '' ? demand.orders - 1 : orderId.valueAsNumber);
    el('#order-times').hidden = !order;
    if (!order) {
      text(el('#order-progress'), demand.orders ? 'Order unavailable' : 'No arrivals yet');
      return;
    }
    const items = order.lines.map(l => productCode(l.product) + '×' + l.requested).join(' ');
    const reason = reasons[order.waitReason];
    text(el('#order-progress'), items + ' · ' + states[order.state] + (reason ? ' · ' + reason : ''));
    const ticks = [order.createdAt, order.assignedAt, order.assembledAt, store.box(order.boxId)?.releasedAt ?? -1, order.shippedAt];
    times.forEach((node, i) => text(node, ticks[i] < 0 ? '–' : String(ticks[i])));
  }
  update();
  const orderButton = document.querySelector<HTMLButtonElement>('#new-order-button')!;
  el('#manual-order').addEventListener('beforetoggle', event => {
    if ((event as ToggleEvent).newState === 'open') report('');
  });
  orderId.addEventListener('input', () => update());
  preset.addEventListener('change', showFields);
  el('#order-entry').addEventListener('submit', event => {
    event.preventDefault();
    const result = parseOrderText(manual.value, { ...ORDER_LIMITS, productCount: skuCount() });
    if (!result.ok) {
      report(result.reason, true);
      return;
    }
    bridge.send('order', { lines: result.lines.map(row => ({ code: productCode(row.product), quantity: row.quantity })) });
  });
  el('#demand-settings').addEventListener('submit', event => {
    event.preventDefault();
    const flow: Flow = { profile: profile.value as Flow['profile'], minLines: field('min').valueAsNumber,
      maxLines: field('max').valueAsNumber, unitsPerLine: Number(units.value),
      peakRate: field('peak').valueAsNumber, duration: field('duration').valueAsNumber,
      start: field('start').valueAsNumber, period: field('period').valueAsNumber };
    if (flow.profile === 'peak' && flow.start + flow.duration <= store.tick) {
      text(el('#flow-feedback'), 'Peak already ended. Choose a later start tick.');
      return;
    }
    bridge.send('demand', { transitionTicks: transitionTicks.disabled ? 0 : transitionTicks.valueAsNumber, settings: {
      flow,
      demandPreset: preset.value,
      orderRate: rate.disabled ? store.demand!.orderRate : rate.valueAsNumber,
      demandSwitchTick: changeAt.disabled ? store.demand!.demandSwitchTick : changeAt.valueAsNumber,
      demandWeights: weights.slice(0, skuCount()).map(input => input.valueAsNumber),
    } });
  });
  el('#trace-export').addEventListener('click', () => bridge.send('trace-export'));
  el('#trace-live').addEventListener('click', () => bridge.send('trace-live'));
  el('#trace-replay').addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const selected = file.files?.[0];
    if (!selected) return;
    file.value = '';
    try {
      const inputTrace: unknown = JSON.parse(await selected.text());
      if (!Array.isArray(inputTrace)) throw new TypeError();
      bridge.send('trace-replay', { settings: { inputTrace } });
    } catch { text(el('#trace-feedback'), 'Expected a JSON array of timed orders'); }
  });

  function reply(message: Response): boolean {
    switch (message.type) {
      case 'demand-error': report(message.message ?? 'Invalid input', true);
        text(el('#flow-feedback'), message.message ?? 'Invalid input'); break;
      case 'order-queued':
        manual.value = '';
        report('Queued for tick ' + message.arrivalTick);
        break;
      case 'demand-applied': {
        const demand = message.demand!;
        store.setDemand(demand);
        configure(demand);
        text(el('#flow-feedback'), demand.transition ? '' : 'Applied at tick ' + store.tick);
        update();
        break;
      }
      case 'input-trace': {
        const link = document.createElement('a');
        link.download = 'orders-' + store.generation + '-' + store.tick + '.json';
        link.href = URL.createObjectURL(new Blob([JSON.stringify(message.trace)], { type: 'application/json' }));
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 5000);
        break;
      }
      default: return false;
    }
    return true;
  }
  return { update, reply, manual: el('#manual-order'), demand: el('#live-demand'),
    lookup: el('#order-lookup'), analysis: el('#order-analysis'), trace: el('#order-trace') };
}

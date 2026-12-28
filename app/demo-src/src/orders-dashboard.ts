import { floorPresets, floorPreset } from './sim/floor-presets';
import { createDensePanel, denseCornerPreset } from './orders-dense';
import './orders-dashboard.css';
import { createOrdersPanel } from './orders-panel';
import { mountOperations } from './orders-operations';
import { mountPlanner } from './orders-planner';
import { DEFAULT_INBOUND } from './sim/inbound';
import { formatFixed, formatNumber } from './i18n';
import { chooseModel, selectedModel } from './demo-model';
import { isPolicyModel } from './local-mlx';
import { DEFAULT_STRATEGIES, decodePreset, type ScenarioPreset } from './sim/presets';
import { REPORT_WINDOW, type Scope, type TimingMeans } from './sim/statistics';
import { DEFAULT_POPULARITY_WINDOW_TICKS, MAX_POPULARITY_WINDOW_TICKS } from './sim/parking';
import { DEFAULT_PICK_TICKS, MAX_PICK_TICKS, MIN_PICK_TICKS } from './sim/scenario';
import { DEFAULT_PRODUCT_COUNT, MAX_PRODUCT_COUNT, PRODUCTS } from './sim/catalog';
import { createOrdersDispatchDemo, goalText, tripPolicyName, tripReasonName } from './orders-dispatch-demo';
import type { DispatchExample } from './sim/dispatch-demo';
import type { SimStore } from './sim/store';

type Bridge = { store: SimStore; send: (action: string, extra?: Record<string, unknown>) => void };
const STORAGE_KEY = 'demo-aamas/preset-v1';
const number = (value: number | null, digits = 1): string => value === null ? '—' : formatFixed(value, digits);
const ratio = (count: number, sample: number, scale = 1): number | null => sample ? count * scale / sample : null;
const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };
const saveJson = (filename: string, value: unknown): void => {
  const link = document.createElement('a');
  link.download = filename;
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }));
  link.href = url;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
};

const tabs = [['orders', 'Telemetry'], ['setup', 'Setup'], ['events', 'Events']] as const;
type Tab = typeof tabs[number][0];
type WorkspaceArea = Tab | 'inspect';

type InspectKind = 'order' | 'box' | 'pallet' | 'station' | 'robot';
export function createOrdersWorkspace(bridge: Bridge, validatePreset: (preset: ScenarioPreset) => void,
  inspect: (kind: InspectKind, id: number) => void = () => {}) {
  const inspector = document.querySelector<HTMLElement>('#app .inspector')!;
  const objectPopup = document.querySelector<HTMLElement>('#object-popup')!;
  const popupContent = document.querySelector<HTMLElement>('#object-popup-content')!;
  const root = document.createElement('section');
  root.className = 'orders-workspace';
  root.innerHTML = `
    <fieldset id="warehouse-presets" disabled>
      <legend>Scenario preset</legend>
      <div class="preset-choice-row">
      <label>
        <select id="warehouse-preset-choice" aria-label="Warehouse preset">
          <option value="balanced">Balanced · Compact · 24 robots · 8 SKUs</option>
          <option value="adaptive">Adaptive · Split · 40 robots · 16 SKUs</option>
          <option value="uniform350">Uniform 350 · Central · 100 robots · 32 SKUs</option>
          <option value="high">High demand · Hub · 100 robots · 32 SKUs</option>
          <option value="showcase">Central cross-dock · 52×39 · 100 robots · 32 SKUs</option>
        </select>
      </label>
      <button type="button" id="warehouse-preset-start">Start new run</button>
      </div>
      <div id="warehouse-preset-summary" aria-live="polite"></div>
      <output id="warehouse-preset-status" aria-live="polite"></output>
    </fieldset>
    <div class="workspace-tabs" role="tablist" aria-label="Warehouse workspace">${tabs.map(([id, label]) =>
      '<button type="button" id="warehouse-tab-' + id + '" role="tab" aria-controls="warehouse-panel-' + id + '">' + label + '</button>').join('')}</div>
    ${tabs.map(([id]) => '<div class="orders-page" role="tabpanel" id="warehouse-panel-' + id +
      '" tabindex="0" aria-labelledby="warehouse-tab-' + id + '" hidden></div>').join('')}
    <div class="orders-page" id="warehouse-panel-inspect" aria-label="Object inspector" hidden></div>`;
  inspector.prepend(root);
  const content = (name: WorkspaceArea) => root.querySelector<HTMLElement>('#warehouse-panel-' + name)!;
  const nav = root.querySelector<HTMLElement>('.workspace-tabs')!;
  const normalPreset = root.querySelector<HTMLFieldSetElement>('#warehouse-presets')!;
  const panel = createOrdersPanel(bridge);
  inspector.after(panel.manual);
  const telemetry = content('orders');
  telemetry.insertAdjacentHTML('beforeend', '<button id="warehouse-dense-alert" type="button" hidden></button>');
  const queue = document.createElement('details');
  queue.className = 'orders-panel workspace-card workspace-queue';
  queue.innerHTML = '<summary>Order queue and lookup</summary><ol id="workspace-queue"></ol>'
    + '<button type="button" id="warehouse-more-orders" hidden>Show more orders</button>';
  const experiments = document.createElement('details');
  experiments.id = 'warehouse-experiments';
  experiments.className = 'workspace-card';
  const trials = document.createElement('div');
  experiments.innerHTML = '<summary>Capacity planning and experiments</summary>';
  experiments.append(trials);
  inspector.querySelector<HTMLElement>('.demo-guide')!.hidden = true;
  const densePanel = createDensePanel(trials, bridge, inspect, () => handle(() => {
    stage(denseCornerPreset());
    show('setup');
    report('Controlled clearing example ready. Apply & restart, then submit A × 1.');
  }));
  const dispatchDemo = createOrdersDispatchDemo(trials, bridge, id => inspect('order', id));
  trials.insertAdjacentHTML('afterbegin', '<h2>Controlled experiments</h2><p>Small, repeatable scenarios. They are separate from full-size warehouse presets.</p>');
  const agentInspector = inspector.querySelector('.agent-inspector');
  if (agentInspector) popupContent.append(agentInspector);
  inspector.querySelector<HTMLElement>('.telemetry-panel')!.hidden = true;
  const diagnostics = document.createElement('details');
  diagnostics.className = 'workspace-card';
  diagnostics.id = 'warehouse-performance';
  diagnostics.innerHTML = '<summary>Performance details</summary>';
  inspector.querySelectorAll<HTMLElement>(':scope > .legend').forEach(node => popupContent.append(node));

  const setup = content('setup');
  setup.innerHTML = `
    <div class="live-settings">
      <div class="ops-title"><h2>Live controls</h2>
      <label>Model
        <select id="order-run-model"><option value="dmm">DMM${import.meta.env.VITE_STATIC_RUNTIME === '1' ? ' · browser' : ''}</option><option value="tmm">TMM${import.meta.env.VITE_STATIC_RUNTIME === '1' ? ' · browser' : ''}</option></select>
      </label></div>
    </div>
    <h2 class="restart-heading">New run</h2>
    <form id="order-run-setup" novalidate>
      <section class="workspace-card workspace-run-controls">
        <fieldset id="warehouse-primary-fields" disabled>
          <legend hidden>Run settings</legend>
          <label>Trip policy
            <select id="order-run-trip-policy">
              <option value="single">A · One order</option>
              <option value="planned">B · Plan known orders</option>
              <option value="adaptive">C · Adapt on return</option>
            </select>
          </label>
          <label>Pallet return
            <select id="order-run-policy">
              <option value="original">Original location</option>
              <option value="nearest">Nearest free</option>
              <option value="station">Near packing arms</option>
              <option value="popularity">Popularity</option>
            </select>
          </label>
          <label>Fleet size
            <input id="order-run-robots" type="number" min="1" max="1000" step="1" required>
          </label>
          <label><span>Product types</span>
            <input id="order-run-product-count" type="number" step="1" required aria-describedby="order-run-stock">
          </label>
        </fieldset>
        <div id="order-preset-preview" hidden></div>
      </section>
      <fieldset id="warehouse-extra-fields" disabled>
        <legend hidden>New run options</legend>
        <details class="workspace-card" id="supply-options"><summary>Inbound supply</summary>
          <label class="ops-auto"><span>Limit incoming stock</span><input id="supply-enabled" type="checkbox"></label>
          <div class="setup-grid" id="supply-limits">
            <label>Buffer, units<input id="supply-capacity" type="number" min="12" step="1" max="1000000" required></label>
            <label>Lead time, ticks<input id="supply-lead" type="number" min="0" step="1" max="1000000" required></label>
            <label>Stock target, %<input id="supply-target" type="number" min="1" max="100" step="1" required></label>
            <label>SKU interval, ticks<input id="supply-interval" type="number" min="1" step="1" max="1000000" required></label>
          </div>
          <p>Stock target sets the desired average share of pallet capacity filled with goods. It excludes the inbound buffer. Shortages can trigger earlier orders.</p>
          <p>Lead time starts when the whole batch fits. Stock occupies space until loading finishes. Robots can top up partially filled pallets with the same product. Only empty pallets can change product.</p>
          <p>Nearest free balances the robot route with the next operation. Near packing arms reserves the closest free slots for freshly refilled pallets. Adaptive staging keeps gaps for passing when space allows.</p>
        </details>
        <details class="workspace-card" id="warehouse-advanced-options"><summary>Dispatch, staging and timing</summary>
        <div class="setup-grid">
          <label><span>Seed</span><input id="order-run-seed" type="number" min="0" max="4294967295" step="1" required></label>
          <label><span>Trips per station (K)</span>
            <select id="order-run-k"><option>1</option><option>2</option><option>3</option></select>
          </label>
          <label><span>Initial fill, %</span>
            <input id="order-run-fill" type="number" min="1" max="90" step="any" required></label>
        </div>
        <div class="setup-grid">
          <label><span>Order selection</span>
            <select id="order-run-order-strategy" aria-describedby="order-run-strategy-note">
              <option value="flow">Flow</option>
              <option value="fifo">FIFO · oldest first</option>
              <option value="distance">Distance</option>
            </select>
          </label>
          <label><span>Pallet selection</span>
            <select id="order-run-pallet-strategy" aria-describedby="order-run-strategy-note">
              <option value="greedy">Greedy</option>
              <option value="random">Seeded random</option>
            </select>
          </label>
          <label><span>Robot assignment</span>
            <select id="order-run-dispatch-strategy" aria-describedby="order-run-strategy-note">
              <option value="greedy">Greedy</option>
              <option value="hungarian">Hungarian</option>
            </select>
          </label>
        </div>
        <label id="order-run-staging-row" class="workspace-staging-option">
          <input id="order-run-stage-next" type="checkbox" aria-describedby="order-run-staging-note">
          <span>Stage the next pallet</span>
        </label>
        <p id="order-run-staging-note"></p>
        <p id="order-run-trip-note">
          Trip and parking policies are independent. Adaptive trips may take a new visit while returning.
        </p>
        <div class="setup-grid" id="order-run-popularity-settings" hidden>
          <label><span>Demand window, ticks</span>
            <input id="order-run-popularity-window" type="number" step="1" min="1" required></label>
        </div>
        <div class="setup-grid">
          <label><span>Pack one item, ticks</span>
            <input id="order-run-pick-ticks" type="number" step="1" required aria-describedby="order-run-pick-note order-run-pick-current">
          </label>
          <p id="order-run-pick-current">—</p>
        </div>
        <p id="order-run-pick-note">Item transfer only. Arm setup and retraction do not change. Applies after restart. Try 3 ticks for faster packing.</p>
        <label>Dense clearing policy
          <select id="order-run-clearing-policy">
            <option value="auto">Auto · compare plans</option>
            <option value="serial">Serial · one robot</option>
            <option value="parallel">Parallel · several robots</option>
          </select>
        </label>
        <p>Enable dense storage in Layout. These settings apply to the next run.</p>
        <p id="order-run-strategies"></p>
        <details id="order-run-strategy-note"><summary>How to compare strategies</summary>
          <p>Flow matches the oldest waiting orders to nearby stock. Use Adaptive trips, Greedy pallets and staging at K=1 on a regular layout to coordinate handoffs.</p>
          <p>Use the same arrival trace to compare throughput, time to assembly, and actual travel. Inspect shows what the dispatcher knew: path estimates, not travel time.</p>
          <p>Both robot matchers compare only empty travel for the same trip batch. Popularity parking reacts to actual arrivals.</p>
        </details>
        <p id="order-run-replay-status" hidden></p>
        <p id="order-run-stock"></p>
        </details>
        <details class="workspace-card" id="warehouse-preset-files"><summary>Save or load custom presets</summary>
        <p>Saves settings and starting inventory. Use Arrival trace JSON to save the order stream.</p>
        <div class="setup-grid">
          <button type="button" id="order-preset-save">Save locally</button>
          <button type="button" id="order-preset-load">Load local preset</button>
          <button type="button" id="order-preset-export">Download JSON</button>
          <button type="button" id="order-preset-import">Open JSON</button>
        </div>
        <input id="order-preset-file" type="file" accept=".json,application/json" hidden>
        </details>
        <button id="warehouse-apply-settings" class="primary" type="submit">Apply &amp; restart</button>
      </fieldset>
      <output id="order-run-feedback" aria-live="polite"></output>
    </form>`;
  const live = setup.querySelector<HTMLElement>('.live-settings')!;
  live.append(panel.demand);
  setup.prepend(normalPreset);
  setup.append(panel.trace, experiments);
  const measure = document.createElement('section');
  measure.innerHTML = `
    <h3>Assembly &amp; shipping</h3>
    <p id="measure-pending">—</p>
    <p id="measure-unshipped">—</p>
    <p id="measure-reroute-reasons" hidden></p>
    <table class="orders-measure" id="orders-main-measure">
      <thead><tr><th>Metric</th><th>Entire run</th><th id="measure-window">—</th></tr></thead>
      <tbody>
        <tr><th scope="row">Packed / 1000 ticks</th><td></td><td></td></tr>
        <tr><th scope="row">Mean to assembly, ticks</th><td></td><td></td></tr>
        <tr><th scope="row">P95 to assembly, ticks</th><td></td><td></td></tr>
        <tr><th scope="row">Mean to shipment, ticks</th><td></td><td></td></tr>
        <tr><th scope="row">P95 to shipment, ticks</th><td></td><td></td></tr>
        <tr><th scope="row">Total travel, cells</th><td></td><td></td></tr>
        <tr><th scope="row">Loaded travel, cells</th><td></td><td></td></tr>
        <tr><th scope="row">Empty travel, cells</th><td></td><td></td></tr>
        <tr><th scope="row">Empty share of travel</th><td></td><td></td></tr>
        <tr><th scope="row">Orders shipped</th><td></td><td></td></tr>
        <tr><th scope="row">Arm utilization</th><td></td><td></td></tr>
        <tr><th scope="row">Units per visit</th><td></td><td></td></tr>
        <tr><th scope="row">Physical trips started</th><td></td><td></td></tr>
        <tr><th scope="row">Station visits</th><td></td><td></td></tr>
        <tr><th scope="row">Pallet lifts</th><td></td><td></td></tr>
        <tr><th scope="row">Goal changes accepted</th><td></td><td></td></tr>
        <tr><th scope="row">Goal changes rejected</th><td></td><td></td></tr>
        <tr><th scope="row">Dispatch, ms</th><td></td><td></td></tr>
        <tr><th scope="row">Inference, ms</th><td></td><td></td></tr>
        <tr><th scope="row">Tick computation, ms</th><td></td><td></td></tr>
        <tr><th scope="row">Frame render, ms</th><td></td><td></td></tr>
      </tbody>
    </table>
    <p>Window: up to the last 100 completed ticks (100 frames for rendering). P95 is bucketed for delays of 4096 ticks or more.</p>
    <details class="orders-popularity-report">
      <summary>Demand &amp; parking</summary>
      <p id="order-parking-window">—</p>
      <p id="order-parking-cold-count">—</p>
      <table class="orders-measure">
        <thead><tr><th>SKU</th><th>Units / pallet</th><th>Slots (rank)</th></tr></thead>
        <tbody id="order-parking-ranking"></tbody>
      </table>
      <p>Slots are ranked by distance to the nearest station. Demand is divided by the SKU's pallet count.</p>
    </details>
    <details class="orders-popularity-report">
      <summary>Recent shipments</summary>
      <table class="orders-measure"><thead><tr>
        <th>Order</th><th>Packed</th><th>Shipped</th>
        <th>Elapsed</th>
      </tr></thead><tbody id="order-recent-shipments"></tbody></table>
      <p>Shipment is when a box leaves the belt. Elapsed time is measured from order arrival.</p>
    </details>
    `;
  diagnostics.append(measure);
  const events = content('events');
  events.innerHTML = `
    <div class="ops-title"><h2>Event log</h2>
      <button type="button" id="log-hold" aria-pressed="false" title="Freeze the list while the simulation continues">Freeze log</button></div>
    <div class="log-tools">
      <select id="log-filter" aria-label="Filter recent events">
        <option value="all">All events</option>
        <option value="orders">Orders and boxes</option>
        <option value="robots">Robots and traffic</option>
        <option value="supply">Supply</option>
        <option value="alerts">Warnings and errors</option>
      </select>
      <button type="button" id="order-metrics-export" class="workspace-primary" disabled>Download metrics &amp; log</button>
    </div>
    <p class="log-window">Last 48 events, newest first</p>
    <ol id="order-summary-log" aria-label="Recent warehouse events"></ol>`;
  const secondaryTelemetry = document.createElement('details');
  secondaryTelemetry.className = 'workspace-card telemetry-secondary';
  secondaryTelemetry.innerHTML = '<summary>Detailed lookup and diagnostics</summary>';
  secondaryTelemetry.append(queue, panel.lookup, panel.analysis, diagnostics);
  events.append(secondaryTelemetry);
  let draft: ScenarioPreset | null = null;
  let awaiting = false;
  let frameCount = 0, frameSum = 0, frameWindowSum = 0;
  let frameIndex = 0, frameWindowCount = 0;
  const recentFrames = new Float64Array(REPORT_WINDOW);
  const { store } = bridge;
  function openTrials(): void {
    show('setup');
    experiments.open = true;
    experiments.scrollIntoView({ block: 'start' });
  }
  const operations = mountOperations(telemetry, live, bridge, id => inspect('station', id), openTrials,
    () => { show('orders'); telemetry.scrollTop = 0; });
  const planner = mountPlanner(trials, bridge, livePreset, saveJson);
  const select = <T extends HTMLElement>(id: string) => document.querySelector<T>('#' + id)!;
  const model = select<HTMLSelectElement>('order-run-model');
  model.value = selectedModel();
  model.addEventListener('change', () => { if (isPolicyModel(model.value)) chooseModel(model.value); });
  window.addEventListener('demo:modelchange', () => { model.value = selectedModel(); });
  const seed = select<HTMLInputElement>('order-run-seed');
  const fill = select<HTMLInputElement>('order-run-fill');
  const k = select<HTMLSelectElement>('order-run-k');
  const robots = select<HTMLInputElement>('order-run-robots');
  const policy = select<HTMLSelectElement>('order-run-policy');
  const clearingPolicy = select<HTMLSelectElement>('order-run-clearing-policy');
  const tripPolicy = select<HTMLSelectElement>('order-run-trip-policy');
  const stageNext = select<HTMLInputElement>('order-run-stage-next');
  const bounded = select<HTMLInputElement>('supply-enabled');
  const capacity = select<HTMLInputElement>('supply-capacity');
  const lead = select<HTMLInputElement>('supply-lead');
  const interval = select<HTMLInputElement>('supply-interval');
  const stockTarget = select<HTMLInputElement>('supply-target');
  const showSupply = () => {
    select('supply-limits').hidden = !bounded.checked;
    for (const input of [capacity, lead, interval, stockTarget]) input.disabled = !bounded.checked;
  };
  bounded.onchange = showSupply;
  const readInbound = () => bounded.checked ? {
    capacity: capacity.valueAsNumber, leadTicks: lead.valueAsNumber, interval: interval.valueAsNumber, targetFill: stockTarget.valueAsNumber,
  } : undefined;
  const stagingNote = select('order-run-staging-note');
  let stagingOnDenseLayout = false;
  function showStagingSupport(): void {
    stageNext.disabled = stagingOnDenseLayout || Number(k.value) !== 1;
    text(stagingNote, stagingOnDenseLayout ? 'Pallet staging is not available in dense layouts.'
      : Number(k.value) !== 1 ? 'Set Trips per station (K) to 1 to use pallet staging.'
      : 'Reserve free storage slots for upcoming deliveries. Flow can stage two pallets. One robot at the arm.');
  }
  k.addEventListener('change', showStagingSupport);
  const orderStrategy = select<HTMLSelectElement>('order-run-order-strategy');
  const productCount = select<HTMLInputElement>('order-run-product-count');
  productCount.min = String(DEFAULT_PRODUCT_COUNT);
  productCount.max = String(MAX_PRODUCT_COUNT);
  productCount.value = String(DEFAULT_PRODUCT_COUNT);
  const palletStrategy = select<HTMLSelectElement>('order-run-pallet-strategy');
  const dispatchStrategy = select<HTMLSelectElement>('order-run-dispatch-strategy');
  const windowTicks = select<HTMLInputElement>('order-run-popularity-window');
  windowTicks.max = String(MAX_POPULARITY_WINDOW_TICKS);
  windowTicks.value = String(DEFAULT_POPULARITY_WINDOW_TICKS);
  const packingTicks = select<HTMLInputElement>('order-run-pick-ticks');
  packingTicks.min = String(MIN_PICK_TICKS);
  packingTicks.max = String(MAX_PICK_TICKS);
  packingTicks.value = String(DEFAULT_PICK_TICKS);
  const toggleParkingFields = () => {
    windowTicks.disabled = policy.value !== 'popularity';
    select('order-run-popularity-settings').hidden = windowTicks.disabled;
  };
  policy.addEventListener('change', toggleParkingFields);
  toggleParkingFields();
  const feedback = select('order-run-feedback');
  const presetFile = select<HTMLInputElement>('order-preset-file');
  const runForm = select<HTMLFormElement>('order-run-setup');
  const additionalFields = select<HTMLFieldSetElement>('warehouse-extra-fields');
  const metricsExport = select<HTMLButtonElement>('order-metrics-export');

  const primaryFields = select<HTMLFieldSetElement>('warehouse-primary-fields');

  const normalPresetStatus = select('warehouse-preset-status');
  function renderPresetSummary(preset: ScenarioPreset | null): void {
    const summary = select('warehouse-preset-summary');
    if (!preset) {
      summary.innerHTML = '<p class="preset-summary-empty">Choose a preset to see its key parameters.</p>';
      return;
    }
    const inbound = preset.run.inbound;
    const rows: Array<[string, string, string]> = [
      ['fleet', 'Fleet', formatNumber(preset.agents) + ' robots'],
      ['products', 'Catalog', formatNumber(preset.run.productCount) + ' SKUs'],
      ['demand', 'Demand', formatNumber(preset.demand.orderRate) + ' / 1k ticks'],
      ['fill', 'Initial fill', formatFixed(preset.run.fillRatio * 100, 0) + '%'],
      ['layout', 'Layout', preset.width + ' × ' + preset.height + ' cells'],
      ['supply', 'Inbound', inbound ? formatNumber(inbound.capacity) + ' units · ' + formatNumber(inbound.interval) + ' tick interval' : 'Open supply'],
    ];
    summary.innerHTML = rows.map(([key, label, value]) =>
      `<div class="preset-summary-row"><span><small>${label}</small><strong>${value}</strong></span>`
      + `<button type="button" class="preset-gear" data-configure="${key}" aria-label="Configure ${label}" title="Configure ${label}">⚙</button></div>`).join('');
  }
  function configurePresetKey(key: string): void {
    if (key === 'layout') {
      document.querySelector<HTMLButtonElement>('#layout-editor-button')?.click();
      return;
    }
    const target = key === 'fleet' || key === 'products' ? primaryFields
      : key === 'demand' ? select('live-demand')
        : key === 'fill' ? select<HTMLDetailsElement>('warehouse-advanced-options')
          : select<HTMLDetailsElement>('supply-options');
    if (target instanceof HTMLDetailsElement) target.open = true;
    target.scrollIntoView({ block: 'nearest' });
    const focus = key === 'fleet' ? robots
      : key === 'products' ? productCount
        : key === 'demand' ? select<HTMLSelectElement>('demand-preset')
          : key === 'fill' ? fill : capacity;
    focus.focus({ preventScroll: true });
  }
  select('warehouse-preset-summary').addEventListener('click', event => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>('[data-configure]');
    if (button) configurePresetKey(button.dataset.configure ?? '');
  });
  let startingWarehouse = false;
  function disableSettings(disabled: boolean): void {
    additionalFields.disabled = primaryFields.disabled = normalPreset.disabled = disabled;
  }

  let active: Tab = 'orders', current: Tab | 'inspect' = 'orders';
  const offsets: Partial<Record<Tab, number>> = {};
  const tabButton = (name: Tab) => select<HTMLButtonElement>('warehouse-tab-' + name);
  function show(target: WorkspaceArea, keyboard = false): void {
    const enteringInspect = target === 'inspect' && current !== 'inspect';
    if (target !== current && current !== 'inspect') offsets[current] = content(current).scrollTop;
    if (target !== 'inspect') active = target;
    current = target;
    nav.hidden = target === 'inspect';
    for (const [id] of tabs) {
      content(id).hidden = id !== target;
      tabButton(id).setAttribute('aria-selected', String(id === active));
      tabButton(id).tabIndex = id === active ? 0 : -1;
    }
    content('inspect').hidden = target !== 'inspect';
    if (target !== 'inspect') content(target).scrollTop = offsets[target] ?? 0;
    else if (enteringInspect) objectPopup.hidden = false;
    if (target === 'setup') renderActiveStrategies();
    if (target === 'events' || target === 'orders') renderMetrics();
    if (keyboard && target !== 'inspect') tabButton(target).focus({ preventScroll: true });
  }
  for (const [id] of tabs) tabButton(id).addEventListener('click', () => show(id));
  nav.addEventListener('keydown', event => {
    const i = tabs.findIndex(([id]) => id === active);
    const j = event.key === 'ArrowRight' ? (i + 1) % tabs.length
      : event.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length
        : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : -1;
    if (j < 0) return;
    event.preventDefault();
    event.stopPropagation();
    show(tabs[j][0], true);
  });
  select('warehouse-dense-alert').addEventListener('click', () => {
    openTrials();
    trials.querySelector<HTMLDetailsElement>('#orders-dense')!.open = true;
  });
  const filter = select<HTMLSelectElement>('log-filter');
  const hold = select<HTMLButtonElement>('log-hold');
  let frozen: NonNullable<typeof store.telemetry>['journal'] | null = null;
  function setFrozen(value: boolean) {
    frozen = value ? store.telemetry?.journal.slice() ?? [] : null;
    hold.setAttribute('aria-pressed', String(value));
    text(hold, value ? 'Resume log' : 'Freeze log');
  }
  hold.onclick = () => { setFrozen(!frozen); renderEvents(); };
  filter.onchange = renderEvents;
  diagnostics.addEventListener('toggle', renderMetrics);
  let visibleOrders = 6;
  select('warehouse-more-orders').addEventListener('click', () => { visibleOrders += 12; renderOrders(); });
  show('orders');
  renderOrders();

  function report(message: string, error = false): void {
    text(feedback, message);
    feedback.classList.toggle('order-error', error);
  }
  function livePreset(): ScenarioPreset | null {
    if (!store.config || !store.demand) return null;
    const {
      seed, maxTripsPerStation, fillRatio, storagePolicy, initialPallets, popularityWindowTicks, pickTicks, productCount, tripPolicy, denseStorage, clearingPolicy, stageNextPallet,
    } = store.config;
    const { orderRate, demandPreset, demandWeights, demandSwitchTick } = store.demand;
    return {
      schema: store.config.floor ? 'demo-aamas/preset-v2' : 'demo-aamas/preset-v1',
      width: store.config.width, height: store.config.height, floor: store.config.floor, agents: store.robots.size,
      storage: [...store.locations.values()].map(({ cell }) => cell), stock: initialPallets,
      run: { seed, maxTripsPerStation, fillRatio, storagePolicy, popularityWindowTicks, pickTicks, productCount, tripPolicy, denseStorage, clearingPolicy, stageNextPallet, inbound: store.config.inbound },
      strategies: { order: store.config.orderStrategy, pallet: store.config.palletStrategy, assignment: store.config.dispatchStrategy },
      demand: { orderRate, demandPreset, demandWeights, demandSwitchTick, flow: store.demand.flow },
    };
  }
  function getPreset(): ScenarioPreset {
    const source = draft ?? livePreset();
    if (!source) throw new RangeError('Start the simulation first.');
    if (!runForm.checkValidity()) {
      show('setup');
      runForm.querySelector('input:invalid, select:invalid')?.closest('details')?.setAttribute('open', '');
      runForm.reportValidity();
      throw new RangeError('Check the form settings.');
    }
    const count = productCount.valueAsNumber;
    const demandWeights = Array.from({ length: count }, (_, i) => source.demand.demandWeights[i] ?? 1);
    const chosenTripPolicy = source.run.tripPolicy === undefined && tripPolicy.value === 'single' ? undefined : tripPolicy.value;
    const preset = decodePreset({ ...source, agents: robots.valueAsNumber, demand: { ...source.demand, demandWeights }, run: {
      seed: seed.valueAsNumber, maxTripsPerStation: Number(k.value), pickTicks: packingTicks.valueAsNumber,
      productCount: count, tripPolicy: chosenTripPolicy, denseStorage: source.run.denseStorage, clearingPolicy: clearingPolicy.value,
      stageNextPallet: !stageNext.disabled && stageNext.checked,
      inbound: readInbound(),
      fillRatio: fill.valueAsNumber / 100, storagePolicy: policy.value,
      popularityWindowTicks: Number.isSafeInteger(windowTicks.valueAsNumber) && windowTicks.valueAsNumber >= 1
        && windowTicks.valueAsNumber <= MAX_POPULARITY_WINDOW_TICKS
        ? windowTicks.valueAsNumber : source.run.popularityWindowTicks ?? DEFAULT_POPULARITY_WINDOW_TICKS,
    }, strategies: { order: orderStrategy.value, pallet: palletStrategy.value, assignment: dispatchStrategy.value } });
    validatePreset(preset);
    return preset;
  }
  function populate(preset: ScenarioPreset): void {
    renderPresetSummary(preset);
    robots.value = String(preset.agents);
    seed.value = String(preset.run.seed);
    fill.value = String(preset.run.fillRatio * 100);
    k.value = String(preset.run.maxTripsPerStation);
    packingTicks.value = String(preset.run.pickTicks);
    productCount.value = String(preset.run.productCount);
    productCount.disabled = preset.stock !== null;
    clearingPolicy.value = preset.run.clearingPolicy ?? 'auto';
    tripPolicy.value = preset.run.tripPolicy ?? 'single';
    stageNext.checked = !!preset.run.stageNextPallet;
    bounded.checked = !!preset.run.inbound;
    const supply = preset.run.inbound ?? DEFAULT_INBOUND;
    capacity.value = String(supply.capacity);
    lead.value = String(supply.leadTicks);
    interval.value = String(supply.interval);
    stockTarget.value = String(supply.targetFill ?? DEFAULT_INBOUND.targetFill);
    showSupply();
    stagingOnDenseLayout = !!preset.run.denseStorage;
    showStagingSupport();
    policy.value = preset.run.storagePolicy;
    windowTicks.value = String(preset.run.popularityWindowTicks ?? DEFAULT_POPULARITY_WINDOW_TICKS);
    toggleParkingFields();
    orderStrategy.value = preset.strategies.order;
    palletStrategy.value = preset.strategies.pallet;
    dispatchStrategy.value = preset.strategies.assignment;
    fill.disabled = preset.stock !== null;
    const preview = select('order-preset-preview');
    preview.hidden = !draft;
    if (draft) text(preview, 'Preset ready: ' + formatNumber(preset.storage.length)
      + ' cells, ' + formatNumber(preset.agents) + ' robots. Apply to restart.');
    text(select('order-run-stock'), preset.stock
      ? 'Explicit stock: to change the number of types, regenerate stock from seed in Layout first.'
      : 'Starting stock is generated from the seed, fill and product types. Limited supply also accounts for demand.');
    renderActiveStrategies();
  }
  function renderActiveStrategies(): void {
    const config = store.config;
    const replay = select('order-run-replay-status');
    replay.hidden = !store.demand?.replay;
    if (!replay.hidden) text(replay, draft
      ? 'Applying this imported preset returns to live demand. Import the trace separately to replay it.'
      : 'Applying settings replays the same arrivals from tick 0.');
    if (!config) return;
    text(select('order-run-pick-current'), 'This run: ' + formatNumber(config.pickTicks)
      + ' ticks/item');
    const names = [orderStrategy, palletStrategy, dispatchStrategy, policy].map((select, i) => {
      const field = [config.orderStrategy ?? DEFAULT_STRATEGIES.order, config.palletStrategy ?? DEFAULT_STRATEGIES.pallet,
        config.dispatchStrategy ?? DEFAULT_STRATEGIES.assignment, config.storagePolicy][i];
      return [...select.options].find(option => option.value === field)?.textContent ?? field;
    });
    text(select('order-run-strategies'), 'Active run: ' + [tripPolicyName(config.tripPolicy), ...(config.stageNextPallet && !config.denseStorage && config.maxTripsPerStation === 1 ? ['Pallet staging on'] : []), ...names].join(' · '));
  }
  function stage(value: unknown): void {
    const preset = decodePreset(value);
    validatePreset(preset);
    draft = preset;
    populate(preset);
    report('');
  }
  function handle(fn: () => void): void {
    try { fn(); }
    catch (error) { report(error instanceof Error ? error.message : String(error), true); }
  }
  function presetForChoice(choice: string): ScenarioPreset {
    const uniform = choice === 'uniform350';
    const full = uniform || choice === 'high';
    const agents = full ? 100 : choice === 'adaptive' ? 40 : 24;
    const productCount = full ? 32 : choice === 'adaptive' ? 16 : 8;
    const orderRate = uniform ? 350 : choice === 'high' ? 320 : choice === 'adaptive' ? 130 : 65;
    if (Object.prototype.hasOwnProperty.call(floorPresets, choice)) return floorPreset(choice as keyof typeof floorPresets);
    const layoutChoice: Record<string, keyof typeof floorPresets> = {
      balanced: 'compact', adaptive: 'split', uniform350: 'central', high: 'hub',
    };
    const base = floorPreset(layoutChoice[choice] ?? 'compact');
    return decodePreset({
      ...base, agents,
      run: { ...base.run, seed: 7, fillRatio: 0.9, maxTripsPerStation: 1, pickTicks: DEFAULT_PICK_TICKS,
        stageNextPallet: uniform, storagePolicy: choice === 'balanced' ? 'original' : 'nearest',
        tripPolicy: choice === 'balanced' ? 'single' : 'adaptive', productCount },
      strategies: uniform ? { ...base.strategies, order: 'flow' } : base.strategies,
      demand: { ...base.demand, demandPreset: choice === 'high' ? 'overlap-high' : 'uniform', orderRate,
        demandWeights: Array(productCount).fill(1) },
    });
  }
  const presetChoice = select<HTMLSelectElement>('warehouse-preset-choice');
  const previewChoice = () => {
    try { populate(presetForChoice(presetChoice.value)); }
    catch { renderPresetSummary(null); }
  };
  presetChoice.addEventListener('change', previewChoice);
  previewChoice();
  select('warehouse-preset-start').addEventListener('click', () => {
    if (awaiting) return;
    try {
      const preset = presetForChoice(presetChoice.value);
      validatePreset(preset);
      awaiting = startingWarehouse = true;
      disableSettings(true);
      text(normalPresetStatus, 'Starting warehouse…');
      bridge.send('preset', { preset, keepReplay: false });
    } catch (error) {
      text(normalPresetStatus, error instanceof Error ? error.message : String(error));
    }
  });
  runForm.addEventListener('submit', event => {
    event.preventDefault();
    if (awaiting) return;
    handle(() => {
      const preset = getPreset();
      awaiting = true;
      disableSettings(true);
      report('Restarting…');
      bridge.send('preset', { preset, keepReplay: !draft && store.demand?.replay === true });
    });
  });
  select('order-preset-save').addEventListener('click', () => handle(() => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(getPreset()));
    report('Preset saved in this browser.');
  }));
  select('order-preset-load').addEventListener('click', () => handle(() => {
    const json = localStorage.getItem(STORAGE_KEY);
    if (!json) throw new RangeError('No saved preset in this browser.');
    stage(JSON.parse(json));
  }));
  select('order-preset-export').addEventListener('click', () => handle(() => saveJson('warehouse-preset.json', getPreset())));
  select('order-preset-import').addEventListener('click', () => presetFile.click());
  presetFile.addEventListener('change', async () => {
    const selected = presetFile.files?.[0];
    presetFile.value = '';
    if (!selected) return;
    try {
      if (selected.size > 256_000) throw new RangeError('Preset must be under 256 KB.');
      stage(JSON.parse(await selected.text()));
    } catch (error) { report(error instanceof Error ? error.message : String(error), true); }
  });

  function scope(row: Scope | undefined, timing: TimingMeans | undefined, frames: number | null): string[] {
    const fmtPercent = (value: number | null): string => value === null ? '—' : number(value) + '%';
    const mean = (name: 'dispatch' | 'inference' | 'tick'): string => number(timing?.samples ? Math.max(0, timing[name]) : null, 2);
    return [
      number(row ? ratio(row.assembled, row.ticks, 1000) : null),
      number(row?.meanAssemblyTicks ?? null),
      number(row?.p95AssemblyTicks ?? null, 0),
      number(row?.meanShippingTicks ?? null),
      number(row?.p95ShippingTicks ?? null, 0),
      row?.ticks ? formatNumber(row.cells) : '—',
      row?.ticks ? formatNumber(row.cells - row.emptyCells) : '—',
      row?.ticks ? formatNumber(row.emptyCells) : '—',
      fmtPercent(row ? ratio(row.emptyCells, row.cells, 100) : null),
      row?.ticks ? formatNumber(row.shipped) : '—',
      fmtPercent(row ? ratio(row.armTicks, row.possibleArmTicks, 100) : null),
      number(row ? ratio(row.visitUnits, row.visits) : null),
      row?.ticks ? formatNumber(row.physicalTripsCreated) : '—',
      row?.ticks ? formatNumber(row.visits) : '—',
      row?.ticks ? formatNumber(row.palletLifts) : '—',
      row?.ticks ? formatNumber(row.reroutesAccepted) : '—',
      row?.ticks ? formatNumber(row.reroutesRejected) : '—',
      mean('dispatch'), mean('inference'), mean('tick'), number(frames, 2),
    ];
  }
  function renderPopularity(): void {
    const state = store.telemetry?.popularity;
    const pending = state ? 'Demand window: ' + formatNumber(state.windowTicks)
      + ' ticks ' + '[' + state.fromTick + ', ' + state.toTick + ')' : '—';
    text(select('order-parking-window'), pending);
    text(select('order-parking-cold-count'), 'Zero-demand pallets in zones of demanded SKUs: '
      + (state ? formatNumber(state.coldInHotZones) : '—'));
    const ranking = select('order-parking-ranking');
    const rows = state?.ranking ?? [];
    while (ranking.children.length > rows.length) ranking.lastElementChild!.remove();
    rows.forEach(({ product, units, pallets, zoneStart, zoneEnd }, i) => {
      const row = ranking.children[i] ?? ranking.appendChild(document.createElement('tr'));
      const { code, color } = PRODUCTS[product];
      const ratio = pallets > 0 ? number(units / pallets, 2) : '—';
      const ranks = zoneStart < zoneEnd ? formatNumber(zoneStart + 1) + '–' + formatNumber(zoneEnd) : '—';
      for (const [j, value] of [code, ratio, ranks].entries()) {
        const cell = row.children[j] as HTMLTableCellElement | undefined ?? row.appendChild(document.createElement(j === 0 ? 'th' : 'td'));
        text(cell, value);
        if (j === 0) { cell.style.color = color; cell.scope = 'row'; }
      }
    });
  }
  function inspectLink(kind: InspectKind, id: number, label: string): HTMLElement {
    const found = kind === 'order' ? store.orders.has(id) : kind === 'box' ? store.boxes.has(id)
      : kind === 'pallet' ? store.pallets.has(id) : kind === 'station' ? store.stations.has(id) : store.robots.has(id);
    const node = document.createElement(found ? 'button' : 'span');
    node.className = 'orders-log-link';
    node.textContent = label;
    if (node instanceof HTMLButtonElement) {
      node.type = 'button';
      node.addEventListener('click', () => inspect(kind, id));
    }
    return node;
  }
  function replaceIfChanged(target: HTMLElement, rows: HTMLElement[]): void {
    if (rows.map(n => n.outerHTML).join('|') !== [...target.children].map(n => n.outerHTML).join('|')) target.replaceChildren(...rows);
  }
  function renderMetrics(): void {
    const telemetry = store.telemetry;
    const run = telemetry?.report;
    operations.update();
    planner.update();
    metricsExport.disabled = !telemetry;
    if (current === 'events') return renderEvents();
    if (current !== 'orders') return;
    const stagingFlow = select('workspace-staging-flow');
    stagingFlow.hidden = !store.config?.stageNextPallet || !!store.config.denseStorage || store.config.maxTripsPerStation !== 1;
    if (!stagingFlow.hidden) {
      let fetching = 0, delivering = 0, ready = 0;
      for (const robot of store.robots.values()) {
        const trip = store.trip(robot.tripId);
        if (!trip || trip.bufferLocationId === undefined || trip.bufferLocationId < 0 || trip.stage === 'done') continue;
        const buffer = store.locations.get(trip.bufferLocationId);
        if (robot.palletId < 0) fetching++;
        else if (robot.cell === buffer?.cell) ready++;
        else delivering++;
      }
      text(stagingFlow, 'Next pallets: ' + formatNumber(fetching) + ' picking up · '
        + formatNumber(delivering) + ' to buffer · ' + formatNumber(ready) + ' ready');
    }
    if (!diagnostics.open) return;
    text(select('measure-window'), run?.window.ticks
      ? 'Last ' + formatNumber(run.window.ticks) : 'Window');
    text(select('measure-pending'), 'Unassembled: ' + (run ? formatNumber(run.pending.count) : '—')
      + ' · mean age ' + number(run?.pending.meanAge ?? null)
      + ' · oldest ' + number(run?.pending.oldest ?? null, 0));
    const unshipped = run?.unshipped;
    text(select('measure-unshipped'), 'Unshipped: ' + (unshipped ? formatNumber(unshipped.count) : '—')
      + ' · mean age ' + number(unshipped?.meanAge ?? null)
      + ' · oldest ' + number(unshipped?.oldest ?? null, 0));
    const reasons = Object.entries(run?.total.rerouteRejectedByReason ?? {});
    const reasonNote = select('measure-reroute-reasons');
    reasonNote.hidden = !reasons.length;
    text(reasonNote, 'Goals unchanged: ' + reasons
      .map(([reason, count]) => tripReasonName(reason) + ' (' + formatNumber(count) + ')').join(' · '));
    const total = scope(run?.total, telemetry?.timings.total, ratio(frameSum, frameCount));
    const window = scope(run?.window, telemetry?.timings.window, ratio(frameWindowSum, frameWindowCount));
    measure.querySelectorAll('#orders-main-measure tbody tr').forEach((row, i) => {
      text(row.querySelectorAll('td')[0], total[i]);
      text(row.querySelectorAll('td')[1], window[i]);
    });
    renderPopularity();
    replaceIfChanged(select('order-recent-shipments'), [...(run?.recentShipments ?? [])].reverse().map(row => {
      const node = document.createElement('tr');
      node.insertCell().append(inspectLink('order', row.orderId, '#' + row.orderId));
      for (const tick of [row.assembledAt, row.shippedAt, row.shippingTicks]) node.insertCell().textContent = number(tick, 0);
      return node;
    }));
  }

  function renderEvents(): void {
    const list = select('order-summary-log');
    const journal = frozen ?? store.telemetry?.journal ?? [];
    const key = [store.generation, filter.value, journal[journal.length - 1]?.seq, journal.length].join('/');
    if (list.dataset.key === key) return;
    list.dataset.key = key;
    const visible = journal.filter(event => {
      if (filter.value === 'alerts') return event.level !== 'info';
      if (filter.value === 'orders') return /^(order|box)\./.test(event.kind);
      if (filter.value === 'robots') return /^(robot|tow|trip|movement|dense)\./.test(event.kind);
      if (filter.value === 'supply') return event.kind.startsWith('supply.');
      return true;
    });
    if (!visible.length) {
      const empty = document.createElement('li');
      empty.textContent = journal.length ? 'No matching recent events.' : 'Waiting for the first event.';
      list.replaceChildren(empty);
      return;
    }
    list.replaceChildren(...visible.reverse().map(event => {
      const item = document.createElement('li');
      item.dataset.level = event.level;
      const meta = document.createElement('header');
      const kind = document.createElement('span');
      kind.textContent = event.kind.replace(/[.-]/g, ' ');
      meta.append('Tick ' + formatNumber(event.tick), kind);
      const body = document.createElement('div');
      item.append(meta, body);
      const data = event.data;
      if (event.kind === 'trip.retarget' && typeof data?.fromGoal === 'number' && typeof data.toGoal === 'number') {
        const width = store.config?.width ?? 44;
        body.textContent = 'Goal changed: '
          + goalText(data.fromGoal, width) + ' → ' + goalText(data.toGoal, width)
          + (typeof data.reason === 'string' ? ' · ' + tripReasonName(data.reason) : '');
      } else body.textContent = event.message;
      if (event.kind === 'movement.yield' && typeof data?.robots === 'string') {
        for (const id of data.robots.split(',').map(Number)) item.append(inspectLink('robot', id, 'Robot #' + id));
      }
      const orderId = Number(data?.orderId ?? data?.order ?? -1);
      const palletId = Number(data?.pallet ?? -1);
      const boxId = Number(data?.box ?? store.orders.get(orderId)?.boxId ?? -1);
      for (const [kind, id, label] of [['order', orderId, 'Order'], ['pallet', palletId, 'Pallet'],
        ['box', boxId, 'Box'], ['robot', Number(data?.robot ?? -1), 'Robot']] as const) {
        if (Number.isSafeInteger(id) && id >= 0) item.append(inspectLink(kind, id, label + ' #' + id));
      }
      return item;
    }));
  }
  function renderOrders(): void {
    const list = select('workspace-queue');
    const active = [...store.orders.values()].filter(order => order.state !== 'shipped' && order.state !== 'rejected');
    active.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
    const orders = active.slice(0, visibleOrders);
    select('warehouse-more-orders').hidden = active.length <= visibleOrders;
    const key = orders.map(o => o.id + ':' + o.state).join('|');
    if (list.dataset.key !== key) {
      list.dataset.key = key;
      if (!orders.length) { const empty = document.createElement('li'); empty.textContent = 'No active orders.'; list.replaceChildren(empty); }
      else list.replaceChildren(...orders.map(o => {
        const row = document.createElement('li');
        row.append(inspectLink('order', o.id, '#' + o.id),
          ' ', o.lines.map(line => PRODUCTS[line.product].code + ' × ' + line.requested).join(' · '),
          ' · ', ({ onBelt: 'On belt', assembling: 'Packing', assembled: 'Packed' } as Record<string, string>)[o.state] ?? o.state);
        return row;
      }));
    }
    const dense = select('warehouse-dense-alert');
    const state = store.denseClearing?.status;
    dense.hidden = state !== 'moving' && state !== 'waiting' && state !== 'unresolved';
    text(dense, state === 'unresolved' ? 'Storage route blocked · View clearing' : 'Storage route clearing · View plan');
  }
  function lastDecisions<T extends { id: number }>(entities: Iterable<T>, choose: (entry: T) => unknown): unknown[] {
    const recent: unknown[] = [];
    for (const entry of entities) {
      const decision = choose(entry);
      if (decision) {
        recent.push({ id: entry.id, decision });
        if (recent.length > 40) recent.shift();
      }
    }
    return recent;
  }
  metricsExport.addEventListener('click', () => {
    if (!store.telemetry) return;
    saveJson('warehouse-metrics-' + store.generation + '-' + store.tick + '.json', {
      schema: 'demo-aamas/report-v1', generation: store.generation, tick: store.stats?.ticks ?? store.tick,
      preset: livePreset(), ...store.telemetry,
      recordedDecisions: {
        orders: lastDecisions(store.orders.values(), order => order.selection),
        trips: lastDecisions(store.trips.values(), trip => trip.assignment),
        parking: lastDecisions(store.trips.values(), trip => trip.parking),
        visits: lastDecisions(store.trips.values(), trip => trip.visits?.length
          ? { visits: trip.visits, latestPlan: trip.planDecision } : undefined),
      },
      frameRenderMs: { run: ratio(frameSum, frameCount), window: ratio(frameWindowSum, frameWindowCount) },
    });
  });
  return {
    content, show, panel, popupContent,
    openObjectPopup() {
      objectPopup.hidden = false;
    },
    closeObjectPopup() {
      objectPopup.hidden = true;
    },
    denseUpdate() {
      densePanel.update();
      renderOrders();
    },
    update(newRun = false) {
      densePanel.update();
      renderOrders();
      dispatchDemo.update(newRun);
      if (newRun) {
        setFrozen(false);
        visibleOrders = 6;
        renderOrders();
        draft = null;
        const preset = livePreset();
        if (preset) populate(preset);
        frameCount = frameSum = frameWindowSum = frameIndex = frameWindowCount = 0;
        recentFrames.fill(0);
        disableSettings(!preset);
        if (!awaiting) report('');
        awaiting = false;
        if (preset) text(normalPresetStatus, '');
        if (startingWarehouse && preset) {
          startingWarehouse = false;
          bridge.send('run');
        }
      }
      renderMetrics();
    },
    reply(message: { type: string; generation?: number; message?: string; dispatchExample?: DispatchExample | null }): boolean {
      if (message.type === 'staffing-error') { operations.failure(message.message ?? 'Invalid limits'); return true; }
      if (message.type === 'verify-error') { planner.error(message.message ?? 'Invalid trial'); return true; }
      if (dispatchDemo.reply(message)) return true;
      if (message.type !== 'preset-applied' && message.type !== 'preset-error') return false;
      if (message.type === 'preset-error') {
        if (startingWarehouse) text(normalPresetStatus, message.message ?? 'Could not start the full warehouse.');
        startingWarehouse = false;
        awaiting = false;
        disableSettings(false);
        report(message.message ?? 'Preset was not applied.', true);
      } else report('Preset applied. New run starts at tick 0.');
      return true;
    },
    frame(ms: number) {
      if (store.generation < 0 || !Number.isFinite(ms) || ms < 0) return;
      frameCount++; frameSum += ms;
      frameWindowCount = Math.min(REPORT_WINDOW, frameWindowCount + 1);
      frameWindowSum += ms - recentFrames[frameIndex];
      recentFrames[frameIndex] = ms;
      frameIndex = (frameIndex + 1) % REPORT_WINDOW;
    },
  };
}

import { formatNumber } from './i18n';
import { decodeDispatchDemo, demoPolicies, makeDispatchDemo, type DispatchDemo, type DispatchExample } from './sim/dispatch-demo';
import type { SimStore } from './sim/store';
import type { JournalEvent, StoragePolicy, TripPolicy } from './sim/types';

export function tripPolicyName(value: TripPolicy = 'single'): string {
  return value === 'single' ? 'One order' : value === 'planned'
    ? 'Plan from known orders' : 'Adaptive return';
}
export function parkingPolicyName(value: StoragePolicy): string {
  return value === 'original' ? 'Original' : value === 'nearest'
    ? 'Nearest free' : value === 'station' ? 'Near packing arms' : 'Popularity';
}
export function goalText(cell: number, width: number): string {
  return cell < 0 || !Number.isInteger(cell) ? '—' : '(' + (cell % width) + ', ' + Math.floor(cell / width) + ')';
}
export function tripReasonName(reason: string): string {
  const reasons: Record<string, string> = {
    'chain-at-issue': 'A stop on this trip should deliver the items sooner.',
    'reuse-carried-pallet': 'The returning robot can deliver the new items sooner.',
    'no-benefit': 'Parking first is at least as fast.',
    parallel: 'A separate pickup is at least as fast.',
    split: 'A partial delivery would block the only slot. Another pallet can fill the whole request.',
    'protected-operation': 'The current operation cannot be interrupted.',
    'no-stock': 'No stock remains on the carried pallet.',
    'station-busy': 'The next station is unavailable.',
    'older-order': 'An earlier eligible order has priority.',
    unreachable: 'No feasible route or parking alternative was found.',
    stale: 'The resources were no longer available when committing the decision.',
  };
  return reasons[reason] ?? reason;
}

type Bridge = { store: SimStore; send(action: string, data?: Record<string, unknown>): void };
type Response = { type: string; generation?: number; dispatchExample?: DispatchExample | null; message?: string };
type Result = { demo: DispatchDemo; assembled: number; shipped: number; visits: number; trips: number; lifts: number; changedGoal: boolean };

export function createOrdersDispatchDemo(container: HTMLElement, bridge: Bridge, inspectOrder: (id: number) => void) {
  const panel = document.createElement('details');
  panel.id = 'orders-dispatch-experiment';
  panel.className = 'orders-dispatch-demo';
  panel.innerHTML = `
    <summary>Trip policy comparisons</summary>
    <p>Small replay fixtures for comparing trip decisions, not warehouse presets.</p>
    <div class="dispatch-demo-fields">
      <label><span>Example</span>
        <select id="dispatch-example">
          <option value="known">Second order known at start</option>
          <option value="late">Second order during return</option>
        </select>
      </label>
      <label><span>Trip policy</span><select id="dispatch-example-trip"></select></label>
      <label><span>Parking</span>
        <select id="dispatch-example-parking">
          <option value="original">Original</option>
          <option value="nearest">Nearest free</option>
          <option value="station">Near packing arms</option>
          <option value="popularity">Popularity</option>
        </select>
      </label>
    </div>
    <p id="dispatch-demo-story"></p>
    <div class="dispatch-demo-actions">
      <button id="dispatch-example-run" type="button" class="workspace-primary" disabled>Run example</button>
      <button id="dispatch-example-compare" type="button" disabled>Rerun with other policy</button>
      <button id="dispatch-example-download" type="button">Download example JSON</button>
      <button id="dispatch-example-open" type="button">Open example JSON</button>
    </div>
    <input id="dispatch-example-file" type="file" accept=".json,application/json" hidden>
    <output id="dispatch-demo-feedback" aria-live="polite"></output>
    <p id="dispatch-demo-progress"></p>
    <p id="dispatch-demo-event" hidden></p>
    <button id="dispatch-demo-event-inspect" type="button" hidden>Inspect order</button>
    <div id="dispatch-demo-results" hidden>
      <table class="orders-measure">
        <thead><tr><th>Run</th><th>Last packed</th><th>Last shipped</th></tr></thead>
        <tbody></tbody>
      </table>
      <p>Times are ticks from start. Compare runs with the same example and parking policy.</p>
      <button id="dispatch-demo-pin" type="button" disabled>Pin result</button>
    </div>`;
  container.prepend(panel);
  const el = <T extends HTMLElement = HTMLElement>(id: string) => panel.querySelector<T>('#' + id)!;
  const example = el<HTMLSelectElement>('dispatch-example');
  const policy = el<HTMLSelectElement>('dispatch-example-trip');
  const parking = el<HTMLSelectElement>('dispatch-example-parking');
  const run = el<HTMLButtonElement>('dispatch-example-run');
  const compare = el<HTMLButtonElement>('dispatch-example-compare');
  const pin = el<HTMLButtonElement>('dispatch-demo-pin');
  const inspect = el<HTMLButtonElement>('dispatch-demo-event-inspect');
  const file = el<HTMLInputElement>('dispatch-example-file');
  const feedback = el('dispatch-demo-feedback');
  const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };
  const n = formatNumber;
  const { store } = bridge;
  let pending: { demo: DispatchDemo; previous: number; accepted?: number } | null = null;
  let active: { demo: DispatchDemo; generation: number } | null = null;
  let last: Result | null = null;
  let pinned: Result | null = null;
  let baseline: Result | null = null;
  let eventOrder = -1;

  function updateOptions(): void {
    const current = policy.value;
    const values = demoPolicies(example.value as DispatchExample);
    policy.replaceChildren(...values.map(value => {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = tripPolicyName(value);
      return option;
    }));
    if (values.some(value => value === current)) policy.value = current;
    text(el('dispatch-demo-story'), example.value === 'known'
      ? 'A × 2 and A × 1 arrive at tick 0. Compare separate trips with a plan made from both known orders.'
      : 'A × 2 at tick 0, A × 1 at tick 44. With Original parking and the reference mover, the second order arrives during the return. The dispatcher sees each order only when it arrives.');
  }
  function report(kind: 'stage' | 'start' | 'run' | 'cancel' | 'error' | '', error = ''): void {
    const labels = {
      stage: 'Example loaded. Select Run example to start.',
      start: 'Preparing the example…',
      run: 'Same initial stock and recorded arrivals; clock restarted.',
      cancel: 'The example did not start.',
      error,
      '': '',
    };
    text(feedback, labels[kind]);
    feedback.classList.toggle('order-error', kind === 'error');
  }
  function chosen(): DispatchDemo {
    return makeDispatchDemo(example.value as DispatchExample, policy.value as TripPolicy, parking.value as StoragePolicy);
  }
  function showDemo(demo: DispatchDemo): void {
    example.value = demo.example;
    updateOptions();
    policy.value = demo.preset.run.tripPolicy ?? 'single';
    parking.value = demo.preset.run.storagePolicy;
  }
  function launch(demo: DispatchDemo): void {
    if (pending || store.generation < 0) return;
    showDemo(demo);
    pending = { demo, previous: store.generation };
    report('start');
    update();
    bridge.send('preset', { dispatchDemo: demo });
  }
  function events(): JournalEvent[] {
    return (store.telemetry?.journal ?? []).filter(e => e.kind === 'trip.retarget' || e.kind === 'trip.plan');
  }
  function resultRow(label: string, result: Result): HTMLTableRowElement {
    const row = document.createElement('tr');
    const chosenPolicy = result.demo.preset.run.tripPolicy;
    const other = result.demo.example === 'known' ? 'Known' : 'During return';
    const values = [
      label + ': ' + other + ' · ' + tripPolicyName(chosenPolicy) + ' · ' + parkingPolicyName(result.demo.preset.run.storagePolicy)
        + ' · ' + n(result.trips) + ' trips' + ' / ' + n(result.visits) + ' visits'
        + ' / ' + n(result.lifts) + ' lifts'
        + (result.changedGoal ? ' · retargeted' : ''),
      n(result.assembled), n(result.shipped),
    ];
    values.forEach((value, i) => {
      const cell = document.createElement(i === 0 ? 'th' : 'td');
      cell.textContent = value;
      if (i === 0) cell.scope = 'row';
      row.append(cell);
    });
    return row;
  }
  function update(newRun = false): void {
    if (newRun) {
      if (pending?.accepted === store.generation) {
        active = { demo: pending.demo, generation: store.generation };
        pending = null;
        report('run');
        bridge.send('run');
      } else {
        if (pending && store.generation > pending.previous) {
          pending = null;
          report('cancel');
        } else if (active) report('');
        active = null;
      }
    }
    const running = active?.generation === store.generation;
    run.disabled = !!pending || store.generation < 0;
    compare.disabled = !!pending || !last;
    pin.disabled = !last || last === pinned;
    const progress = el('dispatch-demo-progress');
    const change = el('dispatch-demo-event');
    eventOrder = -1;
    if (running) {
      const counters = store.telemetry?.report.total;
      const orders = store.demand?.orders ?? 0;
      text(progress, 'Tick ' + n(store.tick) + ' · ' + n(orders) + '/2 received'
        + ' · ' + n(counters?.assembled ?? 0) + '/2 packed'
        + ' · ' + n(counters?.shipped ?? 0) + '/2 shipped');
      const decisions = events();
      const lastChange = [...decisions].reverse().find(event => event.kind === 'trip.retarget') ?? decisions[decisions.length - 1];
      const oldGoal = Number(lastChange?.data?.fromGoal ?? -1);
      const newGoal = Number(lastChange?.data?.toGoal ?? -1);
      change.hidden = !lastChange;
      if (lastChange) {
        const width = store.config?.width ?? 44;
        const reason = typeof lastChange.data?.reason === 'string' ? tripReasonName(lastChange.data.reason) : '';
        const goals = goalText(oldGoal, width) + ' → ' + goalText(newGoal, width);
        text(change, (lastChange.kind === 'trip.retarget' ? 'Goal changed: ' : 'Visit planned: ')
          + goals + (reason ? ' · ' + reason : ''));
        eventOrder = Number(lastChange.data?.orderId ?? -1);
      }
      const shipments = [0, 1].map(id => store.orders.get(id) ?? store.telemetry?.report.recentShipments?.find(row => row.orderId === id));
      if (counters?.shipped === 2 && shipments.every(row => row && row.shippedAt >= 0) && last?.demo !== active!.demo) {
        last = {
          demo: active!.demo, assembled: Math.max(...shipments.map(row => row!.assembledAt)),
          shipped: Math.max(...shipments.map(row => row!.shippedAt)), visits: counters.visits,
          trips: counters.physicalTripsCreated, lifts: counters.palletLifts, changedGoal: counters.reroutesAccepted > 0,
        };
        compare.disabled = pin.disabled = false;
      }
    } else {
      text(progress, '');
      change.hidden = true;
    }
    inspect.hidden = eventOrder < 0;
    el('dispatch-demo-results').hidden = !last;
    const table = panel.querySelector('tbody')!;
    const rows = [
      last && resultRow(last === pinned ? 'Latest · pinned' : 'Latest', last),
      baseline && baseline !== last && resultRow('Compared', baseline),
      pinned && pinned !== last && pinned !== baseline && resultRow('Pinned', pinned),
    ].filter((row): row is HTMLTableRowElement => row !== null);
    if (rows.map(row => row.textContent).join('|') !== [...table.rows].map(row => row.textContent).join('|')) table.replaceChildren(...rows);
    if (last && pinned === last && !pending) pin.disabled = true;
  }
  function reply(message: Response): boolean {
    if (message.dispatchExample === undefined) return false;
    if (!pending || message.dispatchExample !== null && message.dispatchExample !== pending.demo.example) return true;
    if (message.type === 'preset-applied') pending.accepted = message.generation;
    else if (message.type === 'preset-error') {
      pending = null;
      report('error', message.message ?? 'Example could not be loaded.');
      update();
    }
    return true;
  }

  example.addEventListener('change', updateOptions);
  run.addEventListener('click', () => launch(chosen()));
  compare.addEventListener('click', () => {
    if (!last) return;
    const before = last.demo;
    const next = demoPolicies(before.example).find(item => item !== before.preset.run.tripPolicy)!;
    baseline = last;
    launch(makeDispatchDemo(before.example, next, before.preset.run.storagePolicy));
  });
  pin.addEventListener('click', () => { if (last) { pinned = last; update(); } });
  inspect.addEventListener('click', () => { if (eventOrder >= 0) inspectOrder(eventOrder); });
  el('dispatch-example-download').addEventListener('click', () => {
    const data = chosen();
    const link = document.createElement('a');
    link.download = 'aamas-' + data.example + '-' + data.preset.run.tripPolicy + '.json';
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    link.href = url;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  });
  el('dispatch-example-open').addEventListener('click', () => file.click());
  file.addEventListener('change', async () => {
    const selected = file.files?.[0];
    file.value = '';
    if (!selected) return;
    try {
      if (selected.size > 64_000) throw new RangeError('Example must be under 64 KB.');
      showDemo(decodeDispatchDemo(JSON.parse(await selected.text())));
      report('stage');
    } catch (error) {
      report('error', error instanceof Error ? error.message : String(error));
    }
  });
  updateOptions();
  update();
  return { reply, update };
}

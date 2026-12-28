import type { SimStore } from './sim/store';
import type { LoadPoint } from './sim/operations';
import { INTERVAL } from './sim/operations';
import { productCode } from './sim/catalog';
import './orders-operations.css';

type Link = { store: SimStore; send: (action: string, extra?: Record<string, unknown>) => void };
const fmt = (v: number | null) => v === null ? '—' : Math.round(v).toLocaleString('en-US');
const curves = {
  flow: [['arrived', 'Arrivals'], ['shipped', 'Shipped']],
  queue: [['open', 'Unshipped'], ['queued', 'Queued'], ['late', 'Late']],
  stock: [['stockFill', 'On pallets'], ['storedFill', 'Stored'], ['stockTarget', 'Target']],
  usage: [['robotLoad', 'Robots assigned'], ['armLoad', 'Arms moving']],
} as const;
type Plot = keyof typeof curves;
const percentage = (mode: Plot) => mode === 'usage' || mode === 'stock';
const multiplier = (mode: Plot) => mode === 'flow' ? 1000 / INTERVAL : percentage(mode) ? 100 : 1;
const reading = (mode: Plot, value: number | null) =>
  value == null ? '—' : fmt(value * multiplier(mode)) + (percentage(mode) ? '%' : '');
const ink = ['#7ce6ff', '#bf9aff', '#ffb064'];
const text = (node: HTMLElement, value: string) => { if (node.textContent !== value) node.textContent = value; };

function draw(svg: SVGSVGElement, points: LoadPoint[], mode: Plot) {
  const curvesHere = curves[mode];
  const scale = multiplier(mode);
  if (!points.length) {
    svg.innerHTML = '<text x="182" y="49" text-anchor="middle" style="font-size:12px">First sample at tick 100</text>'
      + '<path d="M32 78H354 M32 24H354" stroke="#223c50" stroke-dasharray="3 5"/>';
    return;
  }
  const highest = Math.max(1, ...curvesHere.flatMap(([key]) => points.map(p => (p[key] ?? 0) * scale)));
  const step = 10 ** Math.max(0, Math.floor(Math.log10(highest)) - 1);
  const top = percentage(mode) ? 100 : Math.ceil(highest / (2 * step)) * 2 * step;
  const left = 32, width = 322, floor = 82;
  const x = (i: number) => left + (i * width) / Math.max(5, points.length - 1);
  const y = (n: number) => floor - (n / top) * 72;
  const ticks = [0, top / 2, top].map(n =>
    `<text x="27" y="${y(n)+3}" text-anchor="end">${fmt(n)}</text><path d="M${left} ${y(n)}h${width}" stroke="#264558"/>`).join('');
  const lines = curvesHere.map(([key], j) => {
    let path = '', dots = '', gap = true;
    points.forEach((p,i) => {
      if (p[key] === null) { gap = true; return; }
      const value = p[key] * scale;
      path += `${gap ? 'M' : 'L'}${x(i)} ${y(value)}`;
      gap = false;
      dots += `<circle cx="${x(i)}" cy="${y(value)}" r="${i === points.length-1 ? 3.3 : 1.8}" fill="${ink[j]}"/>`;
    });
    return `<path d="${path}" fill="none" stroke="${ink[j]}" stroke-width="2.1" stroke-linejoin="round" ${key === 'stockTarget' ? 'stroke-dasharray="5 4"' : ''}/>${dots}`;
  }).join('');
  const labels = points.map((p,i) => {
    const span = width / Math.max(5, points.length - 1);
    const hint = curvesHere.map(([key,name]) => name + ' ' + reading(mode, p[key])).join(' / ');
    return `<rect x="${x(i)-span/2}" y="4" width="${span}" height="82" fill="transparent"><title>Tick ${p.tick} · ${hint}</title></rect>`;
  }).join('');
  const end = points[points.length-1]?.tick ?? 0;
  svg.innerHTML = ticks + lines + labels + `<text x="32" y="99">${points.length ? 'Tick ' + points[0].tick : '0'}</text>
    <text x="354" y="99" text-anchor="end">${Math.max(6 * INTERVAL, end)}</text>`;
}

export function mountOperations(root: HTMLElement, setup: HTMLElement, bridge: Link, inspect: (id: number) => void,
  openTrials: () => void, showChart: () => void) {
  const { store } = bridge;
  const q = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById('ops-' + id) as T;
  const header = document.getElementById('warehouse-primary-settings')!;
  const indicators = [
    ['in', 'Arrivals', 'orders / 1k ticks', 'flow', 'Incoming orders over the last 10 complete 100-tick samples, or fewer during warm-up'],
    ['out', 'Throughput', 'shipped / 1k ticks', 'flow', 'Orders that left the conveyor over the last 10 complete 100-tick samples, or fewer during warm-up'],
    ['open', 'Unshipped', '', 'queue', 'Open orders, including packed boxes still on the conveyor'],
    ['age', 'P95 time', 'ticks to ship', 'queue', '95th percentile from order arrival to shipment over the last 100 ticks'],
    ['robots', 'Robots', '', 'usage', 'Active / total robots and share assigned now'],
    ['arms', 'Arms', '', 'usage', 'Active / total arms and share moving now'],
    ['stock', 'Pallet fill', '', 'stock', 'Units on all pallets, including those in transit'],
    ['size', 'Pallets', '', 'stock', 'Total pallets and product types'],
  ] as const;
  header.innerHTML = `<div class="ops-strip">
    ${indicators.map(([id, name, unit, , tip]) =>
      `<button type="button" data-kpi="${id}" title="${tip}. Show chart">
        <span>${name}</span><strong id="strip-${id}">—</strong><small id="strip-${id}-unit">${unit}</small>
      </button>`).join('')}
  </div>`;
  const strip = (key: string, value: string) => text(header.querySelector<HTMLElement>('#strip-' + key)!, value);
  const card = document.createElement('section');
  card.className = 'ops-dashboard';
  card.innerHTML = `<div class="ops-title"><h2>Live trends</h2><span id="ops-tick">Tick 0</span></div>
    <button type="button" id="ops-check" hidden></button>
    <div class="ops-plot">
      <div class="ops-title"><select id="ops-plot" aria-label="Chart metric">
        <option value="flow">Order flow / 1k ticks</option><option value="queue">Open orders</option>
        <option value="stock">Pallet stock (%)</option>
        <option value="usage">Utilization (%)</option>
      </select><small>100-tick samples</small></div>
      <svg id="ops-chart" role="img" viewBox="0 0 364 104"></svg>
      <div id="ops-legend"></div>
    </div>
    <div class="ops-pipeline">
      ${[['queue','Queued'],['assembly','Packing'],['belt','Outbound'],['total','Shipped']].map(([id,name]) =>
        `<div><b id="ops-${id}">—</b>${name}</div>`).join('')}
    </div>
    <section class="ops-balance-card" id="ops-balance" aria-label="Bottleneck diagnosis">
      <div class="ops-title"><strong>Bottleneck diagnosis</strong><span id="ops-balance-status">Warm-up</span></div>
      <div class="ops-balance-summary"><strong id="ops-balance-headline">Collecting signal</strong><small id="ops-balance-detail">Waiting for completed telemetry samples</small></div>
      <small id="ops-balance-action" class="ops-balance-action">No action yet</small>
    </section>
    <div class="ops-vitals">
      <section class="ops-vital-card ops-vital-wide" id="ops-robots-card" aria-label="Robot fleet status">
        <div class="ops-title"><strong>Robot fleet</strong></div>
        <div class="ops-fleet-bar" aria-hidden="true">
          <i id="ops-robot-assigned-bar"></i><i id="ops-robot-idle-bar"></i><i id="ops-robot-reserve-bar"></i>
        </div>
        <div class="ops-vital-stats">
          <div><b id="ops-robot-active">—</b><small>Active</small></div>
          <div><b id="ops-robot-assigned">—</b><small>Assigned</small></div>
          <div><b id="ops-robot-idle">—</b><small>Available</small></div>
          <div><b id="ops-robot-recovery">—</b><small>Recovery</small></div>
        </div>
      </section>
      <button type="button" id="ops-stock" class="ops-vital-card ops-vital-wide ops-stock-card" title="Show stock history. Stored units are on parked pallets. Total includes pallets in transit.">
        <span class="ops-title"><span>Pallet stock</span><strong id="ops-stock-level"></strong></span>
        <span id="ops-stock-bar"><i id="ops-stock-all"></i><i id="ops-stock-parked"></i><i id="ops-stock-goal"></i></span>
        <span class="ops-title"><small id="ops-stored"></small><small id="ops-stock-target"></small></span>
      </button>
      <section class="ops-vital-card ops-vital-wide" id="ops-arms-card" aria-label="Packing station activity">
        <div class="ops-title"><strong>Packing stations</strong><small id="ops-activity"></small></div>
        <div id="ops-stations" aria-label="Select a packing station"></div>
        <div class="ops-key"><span>Picking</span><span>Waiting for pallet</span><span>Other work</span><span>Idle</span></div>
      </section>
      <section id="ops-inbound" class="ops-vital-card ops-vital-wide" hidden aria-label="Inbound buffer">
        <div class="ops-title"><strong>Inbound buffer</strong><strong id="ops-used"></strong></div>
        <div class="ops-buffer-bar" aria-hidden="true"><i id="ops-buffer-used"></i><i id="ops-buffer-reserved"></i></div>
        <div class="ops-buffer-stats"><span id="ops-capacity"></span><span id="ops-buffer-legend"></span></div>
        <details>
          <summary>Upcoming batches</summary>
          <p id="ops-top-ups"></p>
          <p id="ops-supply-batches"></p>
          <p id="ops-supply-stock"></p>
        </details>
      </section>
    </div>
    <p id="ops-note"></p>
    <p id="workspace-staging-flow" hidden></p>
    `;
  root.prepend(card);
  setup.insertAdjacentHTML('beforeend', `<form id="ops-resources" class="workspace-card">
      <div class="ops-title"><h2>Active resources</h2><label class="ops-auto"><input type="checkbox" id="ops-auto"> Auto</label></div>
      ${[['robots','Robots'],['arms','Packing stations']].map(([id,name]) =>
        `<div class="ops-resource"><label for="ops-${id}">${name}<small id="ops-${id}-load"></small></label>
        <input type="range" id="ops-${id}-slider" min="1" aria-label="${name} limit">
        <input id="ops-${id}" type="number" min="1" required></div>`).join('')}
      <div class="ops-deadline"><label for="ops-target">Delivery target <small>ticks</small></label>
        <input type="number" min="1" max="100000" required id="ops-target"><button type="submit">Apply live</button></div>
    </form>`);
  const plot = q<HTMLSelectElement>('plot');
  header.querySelectorAll('button').forEach((button, index) => {
    button.onclick = () => {
      plot.value = indicators[index][3];
      showChart();
      plot.focus({ preventScroll: true });
    };
  });
  q('stock').onclick = () => {
    plot.value = 'stock';
    update();
    plot.scrollIntoView({ block: 'nearest' });
  };
  const auto = q<HTMLInputElement>('auto');
  const target = q<HTMLInputElement>('target');
  const form = q<HTMLFormElement>('resources');
  const field = (key: string) => q<HTMLInputElement>(key);
  const stations = q('stations');
  const svg = root.querySelector<SVGSVGElement>('#ops-chart')!;
  let draft = false, previousGraph = '', generation = -1;
  const resources = ['robots', 'arms'] as const;
  for (const id of resources) {
    const n = field(id), slider = field(id + '-slider');
    n.oninput = () => { slider.value = n.value; };
    slider.oninput = () => { n.value = slider.value; };
  }
  form.oninput = () => { draft = true; };
  form.onsubmit = event => {
    event.preventDefault();
    draft = false;
    bridge.send('staffing', { settings: { staffing: { robots: field('robots').valueAsNumber,
      arms: field('arms').valueAsNumber, deadline: target.valueAsNumber, automatic: auto.checked } } });
  };
  q('check').onclick = openTrials;
  const update = () => {
    const data = store.telemetry?.operations, run = store.telemetry?.report;
    if (!data || !run || !store.config || !store.demand) return;
    const { now: p, history, settings } = data;
    text(q('stock-level'), fmt(p.stockUnits) + ' / ' + fmt(p.stockCapacity) + ' units');
    text(q('stored'), fmt(p.storedUnits) + ' stored');
    text(q('stock-target'), fmt(p.stockUnits - p.storedUnits) + ' in transit');
    q('stock-all').style.width = (100 * p.stockFill) + '%';
    q('stock-parked').style.width = (100 * p.storedFill) + '%';
    q('stock-goal').hidden = p.stockTarget === null;
    q('stock-goal').style.left = (100 * (p.stockTarget ?? 0)) + '%';
    const inbound = data.inbound;
    q('inbound').hidden = !inbound;
    if (inbound) {
      text(q('used'), `${fmt(inbound.used)} / ${fmt(inbound.capacity)} units`);
      text(q('capacity'), `${fmt(inbound.free)} free`);
      q('buffer-used').style.width = (100 * inbound.used / Math.max(1, inbound.capacity)) + '%';
      q('buffer-reserved').style.width = (100 * inbound.reserved / Math.max(1, inbound.capacity)) + '%';
      text(q('buffer-legend'), `${fmt(inbound.reserved)} reserved`);
      let low = 0, toppingUp = 0, units = 0;
      for (const pallet of store.pallets.values()) {
        if (!pallet.remaining) continue;
        if (pallet.remaining <= 2) low++;
        const claim = pallet.tripId >= 0 && store.trips.get(pallet.tripId)?.refillUnits;
        if (claim) { toppingUp++; units += claim; }
      }
      text(q('top-ups'), `${fmt(low)} pallets with 1–2 units. Topping up ${fmt(toppingUp)} pallets with ${fmt(units)} units.`);
      const deliveries = inbound.batches.map(({ product, units, due }) =>
        `${productCode(product)} × ${fmt(units)}  ${due === null ? 'waiting for space' : 'due at tick ' + fmt(due)}`);
      text(q('supply-batches'), deliveries.join('\n') || 'No pending shipments');
      const inventory = inbound.stock.flatMap((n, i) => n ? [productCode(i) + ' × ' + fmt(n)] : []);
      text(q('supply-stock'), inventory.length ? 'In buffer  ' + inventory.join(', ') : '');
    }
    const live = store.telemetry?.liveCheck;
    q('check').hidden = !live;
    if (live) {
      text(q('check'), 'Live check · ' + (live.interrupted ? 'Interrupted' : live.result
        ? live.result.stable ? 'Passed' : 'Review results' : (p.tick - live.start) + ' / ' + (live.until - live.start) + ' ticks') + ' →');
    }
    if (generation !== store.generation) {
      generation = store.generation;
      draft = false;
      previousGraph = '';
      stations.replaceChildren(...Array.from(store.stations.values(), s => {
        const button = document.createElement('button');
        button.type = 'button';
        button.onclick = () => inspect(s.id);
        return button;
      }));
    }
    const last = history[history.length-1];
    const mode = plot.value as Plot;
    const graphKey = mode + ':' + (last?.tick ?? 0);
    if (previousGraph !== graphKey) {
      draw(svg, history, mode);
      previousGraph = graphKey;
    }
    const legend = curves[mode].map(([key, name], i) => {
      const v = last?.[key];
      return `<span style="--series:${ink[i]}">${name} <b>${reading(mode, v ?? null)}</b></span>`;
    }).join('');
    if (q('legend').innerHTML !== legend) q('legend').innerHTML = legend;
    svg.setAttribute('aria-label', plot.selectedOptions[0].text + ', ' + q('legend').textContent);
    // Compare arrivals and shipments over the same completed samples. During
    // warm-up normalize only the available ticks, never a partial bucket.
    const recent = history.slice(-1000 / INTERVAL);
    const rate = (key: 'arrived' | 'shipped') => recent.length
      ? fmt(recent.reduce((sum, point) => sum + point[key], 0) * 1000 / (recent.length * INTERVAL)) : '—';
    strip('in', rate('arrived'));
    strip('out', rate('shipped'));
    strip('open', fmt(p.open));
    strip('open-unit', fmt(p.late) + ' overdue');
    header.querySelector('[data-kpi="open"]')!.toggleAttribute('data-late', p.late > 0);
    strip('age', fmt(p.p95));
    const robots = settings.robots + data.drainingRobots;
    const arms = settings.arms + data.drainingArms;
    strip('robots', fmt(robots) + ' / ' + fmt(store.robots.size));
    strip('robots-unit', fmt(100 * p.assigned / robots) + '% assigned');
    strip('arms', fmt(arms) + ' / ' + fmt(store.stations.size));
    strip('arms-unit', fmt(100 * p.picking / arms) + '% moving');
    strip('stock', reading('stock', p.stockFill));
    strip('stock-unit', p.stockTarget === null ? fmt(p.stockUnits) + ' units' : reading('stock', p.stockTarget) + ' target');
    strip('size', fmt(store.pallets.size));
    strip('size-unit', fmt(store.config.productCount) + ' SKUs');
    text(q('queue'), fmt(p.queued));
    text(q('assembly'), fmt(run.pending.count - p.queued));
    text(q('belt'), fmt(p.open - run.pending.count));
    text(q('total'), fmt(run.total.shipped));
    text(q('activity'), p.picking + ' picking / ' + p.waiting + ' waiting');
    const totalRobots = store.robots.size;
    const activeRobots = settings.robots;
    const assignedRobots = Math.min(totalRobots, p.assigned);
    const availableRobots = Math.max(0, activeRobots - assignedRobots);
    const recoveryRobots = Array.from(store.robots.values()).filter(robot => robot.recovery || robot.failurePending).length;
    text(q('robot-active'), `${fmt(activeRobots)} / ${fmt(totalRobots)}`);
    text(q('robot-assigned'), fmt(assignedRobots));
    text(q('robot-idle'), fmt(availableRobots));
    text(q('robot-recovery'), fmt(recoveryRobots));
    q('robot-assigned-bar').style.width = (100 * assignedRobots / Math.max(1, totalRobots)) + '%';
    q('robot-idle-bar').style.width = (100 * Math.max(0, activeRobots - assignedRobots) / Math.max(1, totalRobots)) + '%';
    q('robot-reserve-bar').style.width = (100 * Math.max(0, totalRobots - activeRobots) / Math.max(1, totalRobots)) + '%';
    const robotUtil = Math.max(0, Math.min(1, p.robotLoad));
    const armUtil = Math.max(0, Math.min(1, p.armLoad));
    const stockUtil = Math.max(0, Math.min(1, p.stockFill));
    const layoutShare = Math.max(0, Math.min(1, p.blocked / Math.max(1, activeRobots)));
    const inboundWaiting = !!inbound?.batches.some(batch => batch.due === null);
    const pressure = p.queued > 0 || p.late > 0 || p.oldest > p.target;
    let balanceLevel = 'ok', balanceStatus = 'Balanced', balanceHeadline = 'No dominant bottleneck', balanceDetail = 'Flow, resources and movement are within normal range.';
    let balanceAction = 'No intervention suggested.';
    if (history.length < 2) {
      balanceLevel = 'warmup'; balanceStatus = 'Warm-up'; balanceHeadline = 'Collecting signal';
      balanceDetail = 'Waiting for two completed telemetry samples.';
      balanceAction = 'Keep the run going to collect a stable signal.';
    } else if (p.waitingStock > 0 || (inboundWaiting && stockUtil < (p.stockTarget ?? .8) * .95)) {
      balanceLevel = 'alert'; balanceStatus = 'Bottleneck'; balanceHeadline = 'Stock or inbound buffer';
      balanceDetail = p.waitingStock > 0 ? `${fmt(p.waitingStock)} orders are waiting for stock.` : 'An inbound batch is waiting for free buffer space.';
      balanceAction = 'Check inbound capacity and refill cadence.';
    } else if (layoutShare >= .08 && pressure) {
      balanceLevel = 'alert'; balanceStatus = 'Bottleneck'; balanceHeadline = 'Layout or traffic';
      balanceDetail = `${fmt(p.blocked)} robots are blocked while moving between tasks.`;
      balanceAction = 'Inspect aisles, crossings and pallet placement.';
    } else if (p.queued > 0 && (armUtil >= .72 || p.waiting > Math.max(1, settings.arms * .25)) && robotUtil < .75) {
      balanceLevel = 'alert'; balanceStatus = 'Bottleneck'; balanceHeadline = 'Packing stations';
      balanceDetail = `${fmt(p.queued)} orders are queued while stations are highly utilized.`;
      balanceAction = 'Consider enabling more packing stations.';
    } else if (p.queued > 0 && robotUtil >= .75 && armUtil < .75) {
      balanceLevel = 'alert'; balanceStatus = 'Bottleneck'; balanceHeadline = 'Robots';
      balanceDetail = `${fmt(p.queued)} orders are queued while most active robots are assigned.`;
      balanceAction = 'Consider enabling more robots.';
    } else if (p.outbound >= 3 && armUtil >= .65) {
      balanceLevel = 'alert'; balanceStatus = 'Bottleneck'; balanceHeadline = 'Outbound conveyor';
      balanceDetail = `${fmt(p.outbound)} stations are waiting for belt handoff.`;
      balanceAction = 'Check conveyor handoff capacity.';
    } else if (!pressure && robotUtil < .35 && armUtil < .25) {
      balanceLevel = 'surplus'; balanceStatus = 'Spare capacity'; balanceHeadline = 'Resources are underused';
      balanceDetail = 'The queue is clear and both active fleets have low utilization.';
      balanceAction = 'Consider reducing active resources.';
    }
    const balance = q('balance');
    balance.dataset.level = balanceLevel;
    text(q('balance-status'), balanceStatus);
    text(q('balance-headline'), balanceHeadline);
    text(q('balance-detail'), balanceDetail);
    text(q('balance-action'), balanceAction);
    const enabled = new Set(data.enabled);
    for (const s of store.stations.values()) {
      const button = stations.children[s.id] as HTMLButtonElement;
      const activity = s.arm.phase !== 'rest' ? 'Picking' : s.state === 'waitingPallet' ? 'Awaiting pallet'
        : s.state !== 'idle' ? 'Other work' : enabled.has(s.id) ? 'Idle' : 'Standby';
      button.dataset.state = activity;
      button.title = 'Station ' + (s.id + 1) + ' · ' + activity + ' · ' + s.ordersDone + ' completed';
      button.setAttribute('aria-label', button.title);
    }
    text(q('note'), !p.open && !p.blocked ? '' : p.waitingStock
      ? `${fmt(p.waitingStock)} of ${fmt(p.queued)} queued orders waiting for stock. Oldest open order is ${p.oldest} ticks old.`
      : p.late ? `${p.late} overdue. Oldest open order is ${p.oldest} ticks old.`
      : p.queued && p.assigned >= settings.robots ? 'Robot limit reached with orders waiting.'
      : p.waiting > settings.arms * .4 ? `${p.waiting} stations awaiting pallets. Check delivery slots in Setup.`
      : p.queued ? `${p.queued} orders waiting for a station.`
      : p.outbound >= 3 ? `${p.outbound} stations waiting for belt handoff.`
      : `${p.blocked} robots waiting to move. Oldest open order is ${p.oldest} ticks old.`);
    if (!draft) {
      for (const id of resources) {
        const n = field(id), slider = field(id + '-slider');
        n.max = slider.max = String(id === 'robots' ? store.robots.size : store.stations.size);
        n.value = slider.value = String(settings[id]);
      }
      target.value = String(settings.deadline);
      auto.checked = settings.automatic;
    }
    text(q('robots-load'), 'Limit of ' + fmt(store.robots.size));
    text(q('arms-load'), 'Limit of ' + fmt(store.stations.size));
  };
  plot.onchange = update;
  return { update, failure(_message: string) { draft = true; } };
}

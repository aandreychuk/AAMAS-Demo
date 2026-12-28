import { compare, grid, recommend, type Search, type Row } from './sim/capacity';
import { horizon } from './sim/trial';
import type { ScenarioPreset } from './sim/presets';
import type { SimStore } from './sim/store';

type Host = { store: SimStore; send(action: string, extra?: Record<string, unknown>): void };
const key = 'aamas/capacity-v2';
const pretty = (n: number | null) => n === null ? '—' : n.toFixed(1).replace(/\.0$/, '');
const percent = (n: number | null) => n === null ? '—' : pretty(n * 100) + '%';
const input = (name: string, label: string, value: number, max = 1000, min = 1, step = 1) =>
  `<label>${label}<input id="plan-${name}" type="number" required min="${min}" max="${max}" step="${step}" value="${value}"></label>`;
const totals = (s: Search) => s.seeds.length * s.candidates.length;

function verdict(r: Row['result']) {
  return r.stable ? 'Passed' : r.arrivals < 20 ? 'Too few arrivals'
    : r.inheritedLate ? 'Overdue orders carried over' : r.overdue > r.arrivals * .05 ? 'Delivery target missed' : 'Growing backlog';
}

function explainRuns(row: HTMLTableRowElement, index: number, samples: Row[], expanded: Set<number>) {
  const details = document.createElement('tr');
  details.className = 'ops-reasons';
  details.id = 'plan-explain-' + index;
  const cell = details.insertCell();
  cell.colSpan = row.cells.length;
  for (const {seed, result: r} of samples) {
    const line = document.createElement('p');
    const heading = document.createElement('strong');
    heading.dataset.failed = String(!r.stable);
    heading.textContent = `Seed ${seed} · ${verdict(r)}`;
    line.append(heading, document.createElement('br'),
      `${r.arrivals} arrivals, ${r.overdue} late, ${r.inheritedLate} overdue from warm-up. `
      + `Open ${r.initialOpen} → ${r.finalOpen}, drift ${pretty(r.drift)}, peak queue ${r.peakQueue}. `
      + `Robots assigned ${percent(r.robotLoad)}, arms moving ${percent(r.armLoad)}. `
      + `Longest stop ${r.maxStop} ticks.`
      + (r.recovery == null ? '' : ` Recovered after ${r.recovery} ticks.`));
    cell.append(line);
  }
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'ops-case';
  button.textContent = row.cells[0].textContent;
  button.setAttribute('aria-controls', details.id);
  button.setAttribute('aria-label', `Run details for ${button.textContent} robots / arms, rate ${row.cells[1].textContent}`);
  const show = () => {
    details.hidden = !expanded.has(index);
    button.setAttribute('aria-expanded', String(!details.hidden));
  };
  button.onclick = () => {
    if (expanded.has(index)) expanded.delete(index);
    else expanded.add(index);
    show();
  };
  show();
  row.cells[0].replaceChildren(button);
  return [row, details];
}

export function mountPlanner(root: HTMLElement, host: Host, preset: () => ScenarioPreset | null,
  download: (filename: string, data: unknown) => void) {
  const area = document.createElement('section');
  area.className = 'ops-planner';
  root.prepend(area);
  area.innerHTML = `<h2>Capacity planning</h2>
    <p id="plan-current"></p>
    <p id="plan-live" role="status"></p>
    <form id="plan-form"><fieldset id="plan-options" class="workspace-card">
      <div class="setup-grid">
        <label>Objective<select id="plan-goal">
          <option value="fleet">Reduce active fleet</option>
          <option value="rate">Maximize steady demand</option>
        </select></label>
        <label>Movement<select id="plan-model">
          <option value="bfs">BFS / quick estimate</option>
          <option value="dmm">DMM / ${import.meta.env.VITE_STATIC_RUNTIME === '1' ? 'browser' : 'local'}</option>
          <option value="tmm">TMM / ${import.meta.env.VITE_STATIC_RUNTIME === '1' ? 'browser' : 'local'}</option>
        </select></label>
      </div>
      <div class="setup-grid ops-triple" id="plan-fleet">
        ${input('robots','Min robots',60)}${input('rstep','Robot step',20)}${input('weight','Arm cost',3,1000,0,.1)}
        ${input('arms','Min stations',23)}${input('astep','Station step',4)}
      </div>
      <div class="setup-grid ops-triple" id="plan-rate" hidden>
        ${input('from','From / 1k',100,100000)}${input('to','To / 1k',300,100000)}${input('step','Step',25,100000)}
      </div>
      <p id="plan-explain"></p>
      <div class="setup-grid">
        ${input('deadline','95% shipped within',250,5000)}
        <label>Samples per option<select id="plan-samples"><option value="1">1 seed / preview</option>
        <option value="3" selected>3 seeds</option><option value="5">5 seeds</option></select></label>
        ${input('warmup','Warm-up ticks',500,20000,0)}${input('measure','Measured ticks',1000,20000,100,2)}
      </div>
      <p id="plan-size"></p>
      <button type="submit" id="plan-start">Compare options</button>
    </fieldset></form>
    <div class="ops-title"><button id="plan-continue" hidden>Resume</button>
      <button id="plan-stop" hidden>Stop search</button><button id="plan-export" hidden>Save results</button></div>
    <progress id="plan-progress" hidden></progress><p id="plan-status" role="status"></p>
    <div id="plan-results" hidden>
      <div class="workspace-card">
        <strong id="plan-best"></strong>
        <p id="plan-detail"></p>
        <button id="plan-apply">Apply &amp; verify live</button>
      </div>
      <p id="plan-caption"></p>
      <table class="orders-measure"><thead><tr><th>Robots / arms</th><th>Rate</th><th>Out / 1k</th><th>On time</th><th>P95</th><th>Pass</th></tr></thead><tbody></tbody></table>
      <small>Select a robot / arm count for each run’s details. Rates per 1000 ticks. P95 is the worst 95th percentile across seeds. A dash means too few exits.</small>
    </div>
    <details class="workspace-card"><summary>How the comparison works</summary>
      <p>Each option starts with the same layout, inventory and arrivals for a given seed and rate. The worker runs separately from the live warehouse. BFS uses shortest paths and PIBT. DMM and TMM call the local inference server.</p>
      <p>After warm-up, at least 20 orders must arrive. At least 95% must ship within the target. Open orders must grow by at most 5% of arrivals or 3 orders, whichever is larger, both from start to end and between half-window averages. Old overdue orders from warm-up also fail the trial.</p>
      <p>Demand continues for one deadline after measurement to count missed shipments. A recommendation must pass every seed. It applies to the tested grid only. Verification keeps the live queue and starts a new measurement using the current model.</p>
    </details>`;
  const get = <T extends HTMLElement = HTMLInputElement>(id: string) => area.querySelector<T>('#plan-' + id)!;
  const n = (id: string) => Number(get(id).value);
  const store = host.store;
  let worker: Worker | undefined, search: Search | undefined, rows: Row[] = [], generation = -1, deadline = 0;
  const expanded = new Set<number>();
  const status = get('status');
  const form = get<HTMLFormElement>('form');
  const progress = get<HTMLProgressElement>('progress');
  const tell = (message: string) => { status.textContent = message; };
  function read(): Search {
    const scenario = preset(), current = store.telemetry?.operations?.settings;
    if (!scenario || !current) throw new Error('Waiting for the warehouse.');
    if (store.demand?.replay) throw new Error('End replay before planning.');
    const goal = get('goal').value as Search['goal'];
    const d = scenario.demand;
    if (d.demandPreset === 'manual' || !d.demandWeights.some(w => w > 0)) throw new Error('Enable generated orders in Setup.');
    if (goal === 'rate' && d.flow && d.flow.profile !== 'steady') throw new Error('Select a steady profile in Setup to test sustainable demand.');
    if (d.flow?.profile === 'peak' && (d.flow.start >= n('warmup') + n('measure') || d.flow.start + d.flow.duration <= n('warmup')))
      throw new Error('Choose a measurement window that overlaps the scheduled peak.');
    if (goal === 'fleet' && d.orderRate === 0 && (!d.flow || d.flow.profile === 'steady')) throw new Error('Set a positive demand rate.');
    const candidates = goal === 'fleet'
      ? grid(n('robots'), scenario.agents, n('rstep')).flatMap(robots =>
        grid(n('arms'), store.stations.size, n('astep')).map(arms => ({ robots, arms, rate: d.orderRate })))
      : grid(n('from'), n('to'), n('step')).map(rate => ({ robots: current.robots, arms: current.arms, rate }));
    if (candidates.length > 100) throw new Error('Select up to 100 options. Increase the step.');
    const seeds = [...new Set([scenario.run.seed,7,19,37,71,113])].slice(0,n('samples'));
    return { goal, model: get('model').value as Search['model'], window: { warmup: n('warmup'), measure: n('measure'), deadline: n('deadline') },
      seeds, candidates, armCost: n('weight'), preset: scenario };
  }
  function describe() {
    const fleet = get('goal').value === 'fleet';
    get('fleet').hidden = !fleet;
    get('rate').hidden = fleet;
    for (const box of ['fleet','rate']) get(box).querySelectorAll('input').forEach(f => f.disabled = get(box).hidden);
    const current = store.telemetry?.operations?.settings;
    get('explain').textContent = fleet
      ? `Search up to ${store.robots.size} robots and ${store.stations.size} stations. One robot costs 1 unit. Set the relative cost of each arm.`
      : `Hold ${current?.robots} robots and ${current?.arms} arms active. Test every rate including both endpoints.`;
    try {
      const plan = read();
      const supply = plan.preset.run.inbound;
      const short = supply && plan.window.warmup + plan.window.measure < 2 * supply.interval;
      get('size').textContent = `${totals(plan)} runs × ${horizon(plan.window)} ticks including follow-up. Progress saved locally.`
        + (short ? ' Short preview. Allow two reorder intervals to assess replenishment.' : '');
    } catch (e) { get('size').textContent = (e as Error).message; }
  }
  function compatible(s: Search) {
    const live = preset();
    if (!live || store.demand?.replay) return false;
    const normalized = (p: ScenarioPreset) => JSON.stringify(p, (k,v) =>
      k === 'demandWeights' && p.demand.demandPreset !== 'weighted' ? undefined : v);
    return normalized(live) === normalized(s.preset);
  }
  function save() {
    try { localStorage.setItem(key, JSON.stringify({ search, rows })); }
    catch { tell('Storage unavailable. Export results before leaving.'); }
  }
  function render() {
    const s = search;
    const options = get<HTMLFieldSetElement>('options');
    options.disabled = !!worker;
    get('stop').hidden = !worker;
    get('continue').hidden = !!worker || !s || rows.length >= totals(s);
    get('export').hidden = !s || !rows.length;
    get('results').hidden = !s;
    progress.hidden = !s;
    if (!s) return;
    const best = recommend(s,rows);
    const done = rows.length === totals(s);
    progress.max = totals(s);
    progress.value = rows.length;
    get('caption').textContent = `${s.model.toUpperCase()} · ${s.window.deadline}-tick target · ${s.seeds.length} seed(s) · ${s.preset.run.productCount} SKUs`;
    get('best').textContent = !done ? 'Testing the grid' : !best ? 'No option passed all checks'
      : `${s.seeds.length === 1 ? 'Preview' : 'Best tested'} · ${best.robots} robots / ${best.arms} arms at ${best.rate} per 1k`;
    get('detail').textContent = !done ? `${rows.length} of ${totals(s)} saved`
      : best ? `${percent(best.onTime)} on time. ${pretty(best.throughput)} shipped per 1000 ticks. `
        + (s.goal === 'fleet' ? `Cost ${pretty(best.cost)} units.`
          : best.rate === s.candidates[s.candidates.length - 1].rate ? 'Upper limit passed. Try a higher range.' : 'Highest passing rate in this grid.')
      : 'Try a lighter load, add resources or extend the measurement window.';
    get('apply').hidden = !done || !best;
    const body = area.querySelector('tbody')!;
    body.replaceChildren(...compare(s,rows).flatMap(c => {
      const row = document.createElement('tr');
      if (best?.index === c.index && done) row.className = 'ops-best';
      for (const value of [c.robots + ' / ' + c.arms, c.rate, pretty(c.throughput), percent(c.onTime),
        pretty(c.p95), c.count ? c.passed + '/' + c.count : '—']) row.insertCell().textContent = String(value);
      row.title = `${c.samples} orders · peak queue ${c.peak} · change in mean open orders ${pretty(c.drift)}`
        + (c.lowSample ? ' · insufficient arrivals' : '') + (c.starvation ? ' · overdue from warm-up' : '');
      return c.count ? explainRuns(row, c.index, rows.filter(r => r.index === c.index), expanded) : [row];
    }));
  }
  function stop(message: string) {
    worker?.terminate();
    worker = undefined;
    tell(message);
    render();
  }
  function execute() {
    if (worker || !search) return;
    const w = new Worker(new URL('./capacity.worker.ts', import.meta.url), { type: 'module' });
    worker = w;
    render();
    tell('Starting isolated simulations…');
    w.onmessage = ({ data }) => {
      if (worker !== w || !search) return;
      if (data.error) stop(data.error);
      else if (data.done) stop('Comparison complete. Live settings unchanged.');
      else if (data.row) { rows.push(data.row); save(); render(); }
      else {
        progress.value = rows.length + data.progress;
        tell(`Option ${data.index + 1}/${search.candidates.length} · seed ${data.seed} · ${Math.floor(data.progress * 100)}%`);
      }
    };
    w.onerror = event => stop(event.message || 'Planning worker failed.');
    w.postMessage({ search, saved: rows });
  }
  form.oninput = describe;
  form.onsubmit = event => {
    event.preventDefault();
    if (worker) return;
    try { search = read(); rows = []; expanded.clear(); save(); execute(); }
    catch (e) { tell((e as Error).message); }
  };
  get('continue').onclick = execute;
  get('stop').onclick = () => stop('Paused. Completed runs are saved.');
  get('export').onclick = () => download('capacity.json',{ search, rows, comparison: search && compare(search,rows) });
  get('apply').onclick = () => {
    if (!search || !compatible(search)) { tell('Scenario changed. Compare the new inputs before applying.'); return; }
    const best = recommend(search,rows);
    if (!best || !best.stable || rows.length !== totals(search)) return;
    const { robots, arms, rate } = best;
    host.send('verify', { choice: { robots, arms, rate, window: search.window } });
    host.send('run');
    tell('Sent to the live warehouse. Automatic allocation is off during verification.');
  };
  try {
    const stored = JSON.parse(localStorage.getItem(key) || 'null');
    if (stored?.search && Array.isArray(stored.rows)) {
      search = stored.search;
      rows = stored.rows;
      render();
      tell('Last comparison restored from this browser.');
    }
  } catch { search = undefined; rows = []; render(); }
  return {
    error: tell,
    update() {
      const ops = store.telemetry?.operations;
      if (!ops || !store.demand) return;
      if (generation !== store.generation) {
        generation = store.generation;
        get('robots').value = String(Math.max(1, Math.ceil(store.robots.size * .6)));
        get('arms').value = String(Math.max(1, store.stations.size - 8));
        get('rstep').value = String(Math.max(1,Math.ceil(store.robots.size / 5)));
        deadline = 0;
        describe();
      }
      if (deadline !== ops.settings.deadline) {
        if (!deadline || n('deadline') === deadline) get('deadline').value = String(ops.settings.deadline);
        deadline = ops.settings.deadline;
      }
      const info = `${store.config?.productCount} SKUs · ${store.demand.orderRate} orders / 1k · ${store.demand.flow?.profile ?? 'steady'} · ${ops.settings.robots} robots · ${ops.settings.arms} stations`;
      if (get('current').textContent !== info) { get('current').textContent = info; describe(); }
      const check = store.telemetry?.liveCheck;
      if (!check) { get('live').textContent = ''; return; }
      const r = check.result;
      const reason = !r || r.stable ? '' : verdict(r);
      get('live').dataset.warning = String(!!reason || !!check.interrupted);
      get('live').textContent = `Live ${check.model.toUpperCase()} · ` + (check.interrupted ? 'Stopped. ' + check.interrupted : r
        ? `${r.stable ? 'Passed' : reason} · ${percent(r.onTime)} on time · ${r.outRate} shipped / 1k · open ${r.initialOpen} → ${r.finalOpen}`
        : `verifying ${store.tick - check.start}/${check.until - check.start} ticks`);
    },
  };
}

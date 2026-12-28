import { MAX_HEIGHT, MAX_WIDTH, MIN_HEIGHT, MIN_WIDTH, type FloorDraft, type FloorSpec } from './sim/floor';
import { LayoutError } from './sim/layout';
import { asCustom, blankPlan, connectBelts, paintTile, resizePlan, type Draft, type Tool } from './sim/plan-draft';
import { directions, footprint, inspectPlan, offset, PlanError, repairTiles, stationTiles, type Direction } from './sim/custom-floor';
import './orders-floor-editor.css';

const tools: Record<Tool, [string, string, string]> = {
  arm: ['Picking arm', '#ff9c42', 'Click at the arm. Blue is the drop-off, gold the carton. Align the fourth cell with a belt.'],
  belt: ['Conveyor', '#43d6ff', 'Drag in the travel direction. Turn corners or join an existing belt. Click to redirect a tile.'],
  rack: ['Rack', '#3197a2', 'Draw storage slots. Leave aisles open for loaded robots.'],
  wall: ['Wall', '#7c90a4', 'Draw barriers to shape corridors.'],
  refill: ['Refill dock', '#52e4ab', 'Drag along any edge. Keep the approach inside the warehouse clear.'],
  repair: ['Repair', '#b69aff', 'Click an edge to move the two-cell repair and tow station.'],
  erase: ['Eraser', '#ff877f', 'Drag over equipment to remove it. Erasing a station leaves the belt intact.'],
};
const arrows = { east: '→', north: '↑', west: '←', south: '↓' };
const pitch = 40;

function serialize(d: Draft) {
  return { ...d, storage: [...d.storage], stock: d.stock?.filter(p => d.storage.has(p.cell)) ?? null };
}

export function createFloorEditor(mount: HTMLElement, get: () => FloorDraft,
  apply: (draft: FloorDraft & FloorSpec) => void, cancel: () => void,
  preview: (draft: FloorDraft & FloorSpec) => void) {
  const opener = document.createElement('button');
  opener.id = 'editor-floor';
  mount.querySelector('h2')!.after(opener);
  const modal = document.createElement('dialog');
  modal.id = 'floor-editor';
  modal.setAttribute('aria-labelledby', 'floor-heading');
  modal.innerHTML = `
    <header><h2 id="floor-heading">Draw warehouse</h2><span id="floor-counts"></span>
      <button id="floor-undo">↶ Undo</button><button id="floor-redo">↷ Redo</button>
      <button id="floor-reset">Reset</button><button id="floor-blank">Blank plan</button></header>
    <section>
      <aside>
        <div class="fp-size">
          <label>Width<input id="floor-width" type="number" min="${MIN_WIDTH}" max="${MAX_WIDTH}" required></label>
          <label>Height<input id="floor-height" type="number" min="${MIN_HEIGHT}" max="${MAX_HEIGHT}" required></label>
          <button id="floor-resize">Resize</button>
        </div>
        <small>${MIN_WIDTH}–${MAX_WIDTH} columns, ${MIN_HEIGHT}–${MAX_HEIGHT} rows</small>
        <strong>Draw on the grid</strong>
        <div class="fp-tools">${Object.entries(tools).map(([id, [label, color]]) =>
          `<button id="floor-tool-${id}" data-tool="${id}"><i style="background:${color}"></i>${label}</button>`).join('')}</div>
        <div class="fp-rotate"><strong>Direction</strong><button id="floor-rotate">Rotate (R)</button></div>
        <div class="fp-direction">${directions.map(d =>
          `<button data-dir="${d}" aria-label="${d}" title="${d}">${arrows[d]}</button>`).join('')}</div>
        <p id="floor-hint"></p>
        <button id="floor-connect">Connect unfinished belts</button>
        <small>Right-drag to erase. Dots mark access lanes. Every belt needs an exit.</small>
      </aside>
      <div class="fp-board"><canvas id="floor-canvas" aria-label="Editable warehouse grid"></canvas></div>
    </section>
    <footer><output id="floor-status"></output><button id="floor-cancel">Cancel</button>
      <button id="floor-confirm">Review in 3D →</button></footer>`;
  document.body.append(modal);
  const node = <T extends HTMLElement = HTMLButtonElement>(name: string) => modal.querySelector<T>('#floor-' + name)!;
  const canvas = node<HTMLCanvasElement>('canvas');
  const ctx = canvas.getContext('2d')!;
  const width = node<HTMLInputElement>('width'), height = node<HTMLInputElement>('height');
  const status = node('status');
  let draft: Draft, original: Draft, tool: Tool = 'arm', dir: Direction = 'east';
  let direct = false, hover = -1, errors: number[] = [];
  let stroke: { id: number; paint: Tool; before: Draft; last: number; moved: boolean } | undefined;
  const past: Draft[] = [], future: Draft[] = [];

  function draw() {
    const { width: w, height: h, floor: f } = draft;
    const x = (c: number) => c % w * pitch, y = (c: number) => (h - 1 - Math.floor(c / w)) * pitch;
    const square = (c: number, color: string, inset = 3) => {
      ctx.fillStyle = color;
      ctx.fillRect(x(c) + inset, y(c) + inset, pitch - 2 * inset, pitch - 2 * inset);
    };
    const outline = (c: number, color: string) => {
      if (c < 0) return;
      ctx.strokeStyle = color; ctx.lineWidth = 4;
      ctx.strokeRect(x(c) + 2, y(c) + 2, pitch - 4, pitch - 4);
    };
    const arrow = (c: number, d: Direction, color: string) => {
      ctx.save(); ctx.translate(x(c) + 20, y(c) + 20);
      ctx.rotate(-directions.indexOf(d) * Math.PI / 2);
      ctx.strokeStyle = color; ctx.lineWidth = 5;
      ctx.beginPath(); ctx.moveTo(-5,-10); ctx.lineTo(6,0); ctx.lineTo(-5,10); ctx.stroke(); ctx.restore();
    };
    if (canvas.width !== w * pitch || canvas.height !== h * pitch) {
      canvas.width = w * pitch; canvas.height = h * pitch;
      canvas.style.width = 'min(100cqw, ' + (100 * w / h) + 'cqh)';
    }
    ctx.fillStyle = '#203e50'; ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let c = 0; c < w * h; c++) square(c, '#0c2030', 1);
    for (const c of draft.storage) {
      square(c, '#236575', 4);
      ctx.fillStyle = '#4eb2bb';
      for (const line of [9, 18, 27]) ctx.fillRect(x(c) + 8, y(c) + line, 24, 4);
    }
    const { access, taps, belts } = footprint(draft);
    for (const c of access) square(c, '#638ba4', 16);
    for (const c of taps) if (!belts.has(c)) outline(c, '#41d8ff');
    for (const c of f.walls) square(c, tools.wall[1], 1);
    for (const c of f.inlets) square(c, tools.refill[1]);
    if (f.repair !== null) {
      square(f.repair, tools.repair[1]); square(repairTiles(draft, f.repair)!.depot, '#8162bc');
      square(f.repair, '#ffebfc', 14);
    }
    for (const t of f.arms) {
      const { dock, arm, box } = stationTiles(draft, t);
      square(dock, '#528bf0'); square(arm, tools.arm[1]); square(box, '#ffdf9c', 6);
      arrow(arm, t.dir, '#703819');
    }
    for (const { cell, dir } of f.belts) {
      square(cell, '#176082', 1); arrow(cell, dir, tools.belt[1]);
    }
    for (const c of errors) outline(c, '#ff6767');
    if (hover < 0) return;
    const brush = stroke?.paint ?? tool;
    if (brush === 'arm') {
      const { dock, box, tap, entry } = stationTiles(draft, { cell: hover, dir });
      outline(entry, '#769fb8'); outline(dock, '#699eff'); outline(box, '#ffdf9c'); outline(tap, tools.belt[1]);
    }
    if (brush === 'repair') outline(repairTiles(draft, hover)?.depot ?? -1, tools.repair[1]);
    outline(hover, brush === 'erase' ? tools.erase[1] : '#fff');
    if (brush === 'belt' || brush === 'arm') arrow(hover, dir, '#fff');
  }
  function warn(error: unknown) {
    if (!(error instanceof PlanError)) throw error;
    errors = error.cells;
    status.textContent = error.message;
    status.classList.add('fp-warning');
    draw();
  }
  function update() {
    const { floor: f } = draft;
    width.value = String(draft.width); height.value = String(draft.height);
    node('counts').textContent = `${draft.storage.size} slots     ${f.arms.length} arms     ${f.inlets.length} refills`;
    node('undo').disabled = !past.length; node('redo').disabled = !future.length;
    node('confirm').disabled = true;
    try { inspectPlan(draft); }
    catch (error) { warn(error); return; }
    errors = [];
    node('confirm').disabled = false;
    status.classList.remove('fp-warning');
    status.textContent = 'Belts connected. Robot routes and stock are valid.';
    // Stock, fleet size and dense storage can also be adjusted during 3D review.
    try { preview(serialize(draft)); }
    catch (error) {
      if (!(error instanceof RangeError)) throw error;
      status.textContent = error instanceof LayoutError ? error.reason : error.message;
      status.classList.add('fp-warning');
      if (error instanceof LayoutError) errors = [...error.cells];
    }
    draw();
  }
  function select(t: Tool, d: Direction) {
    tool = t; dir = d;
    for (const b of modal.querySelectorAll<HTMLButtonElement>('[data-tool],[data-dir]')) {
      b.setAttribute('aria-pressed', String(b.dataset.tool === tool || b.dataset.dir === dir));
    }
    node('hint').textContent = tools[tool][2];
    draw();
  }
  function record(before: Draft) {
    if (past.length >= 100) past.shift();
    past.push(before); future.length = 0;
    update();
  }
  function replace(next: Draft) {
    const before = draft;
    draft = next; hover = -1;
    record(before);
  }
  function undo(from: Draft[], to: Draft[]) {
    if (!from.length || stroke) return;
    to.push(draft); draft = from.pop()!; hover = -1;
    update();
  }
  node('undo').onclick = () => undo(past, future);
  node('redo').onclick = () => undo(future, past);
  node('blank').onclick = () => replace(blankPlan(draft.width, draft.height));
  node('reset').onclick = () => replace(structuredClone(original));
  node('resize').onclick = () => {
    if (width.reportValidity() && height.reportValidity()) replace(resizePlan(draft, width.valueAsNumber, height.valueAsNumber));
  };
  node('connect').onclick = () => {
    const next = structuredClone(draft);
    try { connectBelts(next); replace(next); }
    catch (error) { warn(error); }
  };
  node('rotate').onclick = () => select(tool, directions[(directions.indexOf(dir) + 1) % 4]);
  for (const b of modal.querySelectorAll<HTMLButtonElement>('[data-tool]')) b.onclick = () => select(b.dataset.tool as Tool, dir);
  for (const b of modal.querySelectorAll<HTMLButtonElement>('[data-dir]')) b.onclick = () => select(tool, b.dataset.dir as Direction);
  // Undo can disable the focused button, leaving keyboard focus on the document.
  document.addEventListener('keydown', e => {
    if (!modal.open) return;
    e.stopPropagation();
    if (e.code === 'Escape') { e.preventDefault(); dismiss(); return; }
    if (e.target instanceof HTMLInputElement || e.altKey) return;
    if (e.metaKey || e.ctrlKey) {
      if (e.code === 'KeyZ') { e.preventDefault(); node(e.shiftKey ? 'redo' : 'undo').click(); }
    } else if (e.code === 'KeyR' && !e.repeat) node('rotate').click();
  });

  function cell(e: PointerEvent) {
    const rect = canvas.getBoundingClientRect();
    const x = Math.floor((e.clientX - rect.left) * draft.width / rect.width);
    const y = Math.floor((e.clientY - rect.top) * draft.height / rect.height);
    return x < 0 || y < 0 || x >= draft.width || y >= draft.height ? -1 : (draft.height - 1 - y) * draft.width + x;
  }
  function paint(c: number) {
    if (!stroke || c < 0 || c === stroke.last) return;
    const { paint: brush } = stroke;
    // Fill skipped cells even when pointer events arrive slower than the drag.
    for (;;) {
      const prev = stroke.last;
      const dx = c % draft.width - prev % draft.width;
      const dy = Math.floor(c / draft.width) - Math.floor(prev / draft.width);
      const heading = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'east' : 'west') : (dy > 0 ? 'north' : 'south');
      const next = prev < 0 ? c : offset(draft, prev, heading);
      stroke.last = next;
      try {
        if (brush === 'belt' && prev >= 0) {
          paintTile(draft, brush, prev, heading);
          if (!draft.floor.belts.some(t => t.cell === next)) paintTile(draft, brush, next, heading);
        } else paintTile(draft, brush, next, dir);
        stroke.moved = true;
      } catch (error) { warn(error); }
      if (next === c) break;
    }
  }
  canvas.oncontextmenu = e => e.preventDefault();
  canvas.onpointerdown = e => {
    if (stroke || (e.button !== 0 && e.button !== 2)) return;
    canvas.setPointerCapture(e.pointerId);
    stroke = { id: e.pointerId, paint: e.button === 2 ? 'erase' : tool, before: structuredClone(draft), last: -1, moved: false };
    paint(hover = cell(e)); draw();
  };
  canvas.onpointermove = e => {
    if (stroke && stroke.id !== e.pointerId) return;
    const c = cell(e);
    if (hover === c) return;
    paint(hover = c); draw();
  };
  canvas.onpointerleave = () => { hover = -1; draw(); };
  canvas.onlostpointercapture = e => {
    if (stroke?.id !== e.pointerId) return;
    const { moved, before } = stroke;
    stroke = undefined;
    if (moved) record(before);
  };
  function dismiss() { modal.close(); if (direct) cancel(); }
  node('cancel').onclick = dismiss;
  modal.oncancel = e => { e.preventDefault(); dismiss(); };
  node('confirm').onclick = () => {
    if (stroke) return;
    const result = serialize(draft);
    if (JSON.stringify(result) !== JSON.stringify(serialize(original))) apply(result);
    modal.close();
  };
  function open(fromMain = false) {
    direct = fromMain; hover = -1; stroke = undefined;
    original = asCustom(get()); draft = structuredClone(original);
    past.length = future.length = 0;
    select('arm', 'east'); update(); modal.showModal();
  }
  opener.onclick = () => open();
  return {
    render(w: number, h: number, custom: boolean, disabled: boolean) {
      opener.textContent = 'Draw floor plan   ' + (custom ? w : w - 1) + ' × ' + h + '   ›';
      opener.disabled = disabled;
    },
    active: () => modal.open, open,
  };
}

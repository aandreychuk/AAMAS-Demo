import { activeProducts, DEFAULT_PRODUCT_COUNT, PRODUCTS } from './sim/catalog';
import { type InitialStock, seededStock, type RestartSettings } from './sim/presets';
import { formatNumber } from './i18n';

type EditorTool = 'storage' | 'stock' | 'remove';
type Stock = InitialStock[number];
export type SavedStock = Map<number, Stock> | null;

/** Independent draft; working inventory and live snapshots never change while editing. */
export function createInventoryEditor(
  mount: HTMLElement,
  callbacks: { changed(): void; regenerate(): void; editCell(x: number, y: number): void; setDense(value: boolean): void },
) {
  const panel = document.createElement('section');
  panel.className = 'inventory-editor';
  panel.innerHTML = `
    <label class="editor-dense-mode"><input id="editor-dense-storage" type="checkbox" aria-describedby="editor-dense-note"> Allow dense storage</label>
    <p id="editor-dense-note" hidden>Place pallets on eligible floor cells. Leave empty storage slots as buffers and keep station approaches clear. An occupied lane can be valid but may need clearing during the run.</p>
    <label><span>Tool</span>
      <select id="editor-tool">
        <option value="storage">Storage cells</option>
        <option value="stock">Place / replace pallet</option>
        <option value="remove">Remove pallet, keep cell</option>
      </select>
    </label>
    <div id="editor-stock-fields" class="inventory-row" hidden>
      <label><span>SKU</span><select id="editor-stock-product">${activeProducts().map(({ code }, i) => '<option value="' + i + '">' + code + '</option>').join('')}</select></label>
      <label><span>Units per pallet</span><input id="editor-stock-units" type="number" min="1" max="12" value="12" required></label>
    </div>
    <div id="editor-stock-totals" class="inventory-totals" aria-label="Initial stock by SKU"></div>
    <button id="editor-stock-regenerate" type="button">Regenerate from seed</button>
    <details class="editor-coordinate">
      <summary>Edit a cell by coordinates</summary>
      <form class="inventory-row">
        <label>X<input id="editor-cell-x" type="number" value="4" min="4" max="39" required></label>
        <label>Y<input id="editor-cell-y" type="number" value="1" min="0" max="32" required></label>
        <button>Edit</button>
      </form>
    </details>`;
  mount.querySelector('.editor-stats')!.after(panel);
  const el = <T extends HTMLElement>(id: string) => panel.querySelector<T>('#' + id)!;
  const denseToggle = el<HTMLInputElement>('editor-dense-storage');
  const coordinateX = el<HTMLInputElement>('editor-cell-x');
  let customWidth = 0;
  function setDense(value: boolean): void {
    denseToggle.checked = value;
    coordinateX.min = value || customWidth ? '0' : '4';
    coordinateX.max = customWidth ? String(customWidth - 1) : value ? '43' : '39';
    el('editor-dense-note').hidden = !value;
  }
  denseToggle.addEventListener('change', () => callbacks.setDense(denseToggle.checked));
  const toolNode = el<HTMLSelectElement>('editor-tool');
  const units = el<HTMLInputElement>('editor-stock-units');
  const product = el<HTMLSelectElement>('editor-stock-product');
  const totals = el('editor-stock-totals');
  const bars = PRODUCTS.map(({ code, color }) => {
    const node = document.createElement('span');
    const label = document.createElement('b');
    label.textContent = code;
    label.style.color = color;
    const value = document.createElement('output');
    node.append(label, value);
    totals.append(node);
    return value;
  });
  let skuCount = DEFAULT_PRODUCT_COUNT;
  let baseline: SavedStock = null;
  let explicit: SavedStock = null;
  function refreshTool(): void {
    el('editor-stock-fields').hidden = toolNode.value !== 'stock';
    callbacks.changed();
  }
  toolNode.addEventListener('change', refreshTool);
  units.addEventListener('input', callbacks.changed);
  product.addEventListener('change', callbacks.changed);
  el('editor-stock-regenerate').addEventListener('click', callbacks.regenerate);
  panel.querySelector('form')!.addEventListener('submit', event => {
    event.preventDefault();
    callbacks.editCell(el<HTMLInputElement>('editor-cell-x').valueAsNumber, el<HTMLInputElement>('editor-cell-y').valueAsNumber);
  });
  totals.setAttribute('aria-label', 'Initial stock by SKU');

  return {
    tool: () => toolNode.value as EditorTool,
    setDense,
    resize(width: number, height: number, custom: boolean) {
      customWidth = custom ? width : 0;
      el<HTMLInputElement>('editor-cell-y').max = String(height - 1);
      setDense(denseToggle.checked);
    },
    open(stock: InitialStock | null, count = DEFAULT_PRODUCT_COUNT, dense = false) {
      setDense(dense);
      skuCount = count;
      product.replaceChildren(...activeProducts(count).map(({ code }, i) => new Option(code, String(i))));
      bars.forEach((value, i) => { value.parentElement!.hidden = i >= skuCount; });
      baseline = stock === null ? null : new Map(stock.map(row => [row.cell, row]));
      explicit = baseline === null ? null : new Map(baseline);
      toolNode.value = 'storage';
      el('editor-stock-fields').hidden = true;
    },
    reset() { explicit = baseline === null ? null : new Map(baseline); },
    regenerate() { explicit = null; },
    snapshot(): SavedStock { return explicit && new Map(explicit); },
    restore(stock: SavedStock) { explicit = stock; },
    setSlots(cells: Iterable<number>) {
      if (!explicit) return;
      const slots = new Set(cells);
      for (const key of explicit.keys()) if (!slots.has(key)) explicit.delete(key);
    },
    validStockInput: () => toolNode.value !== 'stock' || units.validity.valid,
    canPaint(cell: number, cells: ReadonlySet<number>, dense = false): boolean {
      return (toolNode.value === 'remove' && cells.has(cell)) ||
        (toolNode.value === 'stock' && units.validity.valid && (dense || cells.has(cell)));
    },
    edit(cell: number, cells: ReadonlySet<number>, config: RestartSettings & {initialMix?: readonly number[]}) {
      if ((!cells.has(cell) && (!config.denseStorage || toolNode.value !== 'stock')) ||
        (toolNode.value === 'stock' && !units.validity.valid)) return;
      explicit ??= new Map(seededStock(cells, config.seed, config.fillRatio, skuCount, config.initialMix).map(row => [row.cell, row]));
      if (toolNode.value === 'remove') explicit.delete(cell);
      else explicit.set(cell, { cell, product: Number(product.value), remaining: units.valueAsNumber });
    },
    clearPallets() { explicit = new Map(); },
    stock(cells: Iterable<number>, config: RestartSettings & {initialMix?: readonly number[]}): InitialStock {
      return explicit ? [...explicit.values()] : seededStock(cells, config.seed, config.fillRatio, skuCount, config.initialMix);
    },
    initialStock(): InitialStock | null {
      return explicit && [...explicit.values()];
    },
    render(stock: InitialStock, awaiting: boolean) {
      const bySku = Array<number>(skuCount).fill(0);
      stock.forEach(({ product, remaining }) => bySku[product] += remaining);
      bars.slice(0, skuCount).forEach((value, i) => { value.textContent = formatNumber(bySku[i]); });
      for (const control of panel.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>('input, select, button')) {
        control.disabled = awaiting;
      }
    },
    cycle(direction: number) {
      toolNode.selectedIndex = (toolNode.selectedIndex + direction + toolNode.options.length) % toolNode.options.length;
      refreshTool();
    },
  };
}

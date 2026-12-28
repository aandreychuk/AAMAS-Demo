import { beltGraph } from './sim/routed-belt';
import { stationTiles } from './sim/custom-floor';
import { beltColumn } from './sim/floor';
import '@babylonjs/core/Meshes/thinInstanceMesh';
import { StandardMaterial } from '@babylonjs/core/Materials/standardMaterial';
import { Color3 } from '@babylonjs/core/Maths/math.color';
import { MeshBuilder } from '@babylonjs/core/Meshes/meshBuilder';
import type { Vector3 } from '@babylonjs/core/Maths/math.vector';
import type { Scene } from '@babylonjs/core/scene';
import { formatNumber } from './i18n';
import { ORDER_CELL_SIZE } from './sim/belt';
import { activeProducts, DEFAULT_PRODUCT_COUNT, PRODUCTS } from './sim/catalog';
import { tripPolicyName, tripReasonName } from './orders-dispatch-demo';
import type { SimStore } from './sim/store';
import type { Box, DeliveryEstimate, Order, Pallet, ParkingDecision, Robot, Station, Trip } from './sim/types';
import './orders-inspector.css';

const KINDS = ['order', 'station', 'box', 'robot', 'pallet'] as const;
type Kind = typeof KINDS[number];
type Ref = { kind: Kind; id: number };
type Entity = Order | Station | Box | Robot | Pallet;
type Point = { x: number; z: number; y: number };
type Mark = Point & { color: Color3; size: number };
type Layer = 'related' | 'products' | 'demand' | 'motion' | 'parking';

type InspectorOptions = {
  container: HTMLElement;
  store: SimStore & { readonly parkingChoices?: readonly ParkingDecision[] };
  scene: Scene;
  worldAt: (x: number, z: number, y: number) => Vector3;
  focus: (x: number, z: number) => void;
  /** Rendered carton center in grid coordinates, with the top's world height. */
  boxPoint?: (id: number) => Point | undefined;
  onSelect?: (kind: Kind, id: number) => void;
  onClear?: () => void;
};

const titles: Record<Kind, string> = {
  order: 'Order', station: 'Station', box: 'Box', robot: 'Robot', pallet: 'Pallet',
};
const layers: Record<Layer, string> = {
  related: 'Related objects only',
  products: 'Products',
  demand: 'Observed demand',
  motion: 'Observed movement',
  parking: 'Parking cost',
};
const waiting: Record<Order['waitReason'], string> = {
  storageBlocked: 'Waiting for a storage route to clear',
  none: 'No outstanding wait',
  noStation: 'Waiting for a free station',
  noStock: 'Waiting for available stock',
  noRobot: 'Waiting for a free robot',
  noStorage: 'Waiting for reachable storage',
  beltWindow: 'Waiting for a gap on the belt',
  stationBusy: 'Station trip limit reached',
  movement: 'Waiting for a pallet delivery',
  service: 'Station is serving a trip',
  invalid: 'Invalid or unreachable assignment',
};
const stages: Record<Trip['stage'], string> = {
  toPallet: 'To pallet',
  holding: 'Waiting for the station approach to clear',
  grab: 'Picking up the pallet',
  toStation: 'To station',
  service: 'Serving the box',
  waitingReload: 'Waiting for a free reload bay',
  toReload: 'To reload bay',
  reload: 'Refilling the pallet',
  toStorage: 'Returning to storage',
  park: 'Parking the pallet',
  done: 'Finished',
};
const stateLabels: Record<Entity['state'], string> = {
  queued: 'Queued', assigned: 'Assigned', assembling: 'Assembling',
  assembled: 'Assembled', onBelt: 'On the belt', shipped: 'Shipped',
  rejected: 'Rejected',
  idle: 'Idle', moving: 'Moving', dwell: 'At a service stop',
  parked: 'Parked', stranded: 'Awaiting pickup', carried: 'Carried', reloading: 'Refilling',
  feeding: 'Being fed in', filling: 'Filling', full: 'Full',
  feedingBox: 'Feeding a box',
  waitingPallet: 'Waiting for a pallet',
  transferring: 'Packing a unit',
  waitingWindow: 'Waiting for a gap on the belt',
  releasing: 'Releasing to belt',
  changingBox: 'Changing the box',
};
const armPhases: Record<Station['arm']['phase'], string> = {
  rest: 'Rest', setup: 'Setup', pick: 'Pick', place: 'Place',
  retract: 'Retracting',
};

const SELECTED = Color3.FromHexString('#f0fbff');
const LINKED = Color3.FromHexString('#4dd6ff');
const GOAL = Color3.FromHexString('#b9a2ff');
const RETURN = Color3.FromHexString('#ffd270');
const EMPTY_MOVE = Color3.FromHexString('#67bcff');
const LOADED_MOVE = Color3.FromHexString('#ff9a55');
const LOW_COST = Color3.FromHexString('#64eadb');
const HIGH_COST = Color3.FromHexString('#ff9d59');
const PRODUCT_COLORS = PRODUCTS.map(product => Color3.FromHexString(product.color));
const MOVE_WINDOW = 40;

const entityName = ({ kind, id }: Ref): string => `${titles[kind]} #${formatNumber(id)}`;
const refKey = ({ kind, id }: Ref): string => `${kind}:${id}`;
const noData = '—';
const number = (value: number): string => value >= 0 && Number.isFinite(value) ? formatNumber(value) : noData;
const cellText = (cell: number, width: number): string => cell < 0 || !width ? noData
  : `(${number(cell % width)}, ${number(Math.floor(cell / width))})`;

function node<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', value = ''): HTMLElementTagNameMap[K] {
  const view = document.createElement(tag);
  if (className) view.className = className;
  if (value) view.textContent = value;
  return view;
}
function option(value: string, label: string): HTMLOptionElement {
  const view = node('option', '', label);
  view.value = value;
  return view;
}
function productTag(index: number, includeName = false): HTMLElement {
  const product = PRODUCTS[index];
  if (!product) return node('span', '', noData);
  const value = includeName ? `${product.code} · ${product.name}` : product.code;
  const tag = node('span', 'oi-product', value);
  tag.style.setProperty('--oi-swatch', product.color);
  tag.title = product.name;
  return tag;
}
function field(label: string, content: string | Node): HTMLElement {
  const item = node('div');
  item.append(node('dt', '', label));
  const value = node('dd');
  value.append(content);
  item.append(value);
  return item;
}
function table(label: string, headers: string[]): { view: HTMLTableElement; rows: HTMLTableSectionElement } {
  const view = node('table', 'oi-table');
  view.setAttribute('aria-label', label);
  const row = view.createTHead().insertRow();
  for (const header of headers) {
    const cell = node('th', '', header);
    cell.scope = 'col';
    row.append(cell);
  }
  return { view, rows: view.createTBody() };
}
function appendRow(tableBody: HTMLTableSectionElement, values: Array<string | Node>, selected = false): void {
  const row = tableBody.insertRow();
  if (selected) row.className = 'oi-chosen';
  for (const value of values) row.insertCell().append(value);
}

// Track observed travel rather than inferring a route between disconnected ticks.
function createMovement() {
  const previous = new Map<number, { cell: number; goal: number; stationary: number }>();
  const frames: Array<{ tick: number; visits: number[] }> = [];
  let tick = -1;
  let counts = new Int32Array();
  function observe(next: number, area: number, robots: ReadonlyMap<number, Robot>): void {
    if (next === tick || next < 0) return;
    if (counts.length !== area * 2) counts = new Int32Array(area * 2);
    while (frames.length && frames[0].tick <= next - MOVE_WINDOW) {
      for (const visit of frames.shift()!.visits) counts[visit]--;
    }
    const contiguous = next === tick + 1;
    const visits: number[] = [];
    for (const robot of robots.values()) {
      const known = previous.get(robot.id);
      if (contiguous && known && robot.cell >= 0 && robot.cell < area && known.cell !== robot.cell) {
        // The simulator grabs/parks before applying movement; the published
        // pallet ID is the same one it uses to count loaded distance.
        const visit = robot.cell * 2 + Number(robot.palletId >= 0);
        visits.push(visit);
        counts[visit]++;
      }
      const stationary = contiguous && known?.cell === robot.cell && known.goal === robot.goal && robot.state === 'moving'
        && robot.goal !== robot.cell ? known.stationary + 1 : 0;
      if (known) {
        known.cell = robot.cell;
        known.goal = robot.goal;
        known.stationary = stationary;
      } else {
        previous.set(robot.id, { cell: robot.cell, goal: robot.goal, stationary });
      }
    }
    if (visits.length) frames.push({ tick: next, visits });
    tick = next;
  }
  function reset(): void {
    previous.clear();
    frames.length = 0;
    counts.fill(0);
    tick = -1;
  }
  return { observe, reset, counts: () => counts, stationary: (id: number) => (previous.get(id)?.stationary ?? 0) >= 3 };
}

// Two non-pickable batches, independent of simulation and classic meshes.
function createBatch({ scene, worldAt }: InspectorOptions, name: string, ring: boolean) {
  const mesh = ring
    ? MeshBuilder.CreateTorus(name, { diameter: ORDER_CELL_SIZE * 0.84, thickness: 0.055, tessellation: 24 }, scene)
    : MeshBuilder.CreateGround(name, { width: ORDER_CELL_SIZE, height: ORDER_CELL_SIZE }, scene);
  const material = new StandardMaterial(name + '-material', scene);
  material.emissiveColor = Color3.White();
  material.disableLighting = true;
  material.backFaceCulling = false;
  material.alpha = ring ? 1 : 0.85;
  mesh.material = material;
  mesh.isPickable = false;
  mesh.alwaysSelectAsActiveMesh = true;
  mesh.setEnabled(false);
  let matrices = new Float32Array();
  let colors = new Float32Array();
  const hide = () => mesh.setEnabled(false);
  function paint(marks: Mark[]): void {
    if (!marks.length) return hide();
    if (marks.length * 16 > matrices.length) {
      const capacity = Math.max(32, 2 ** Math.ceil(Math.log2(marks.length)));
      matrices = new Float32Array(capacity * 16);
      colors = new Float32Array(capacity * 4);
      mesh.thinInstanceSetBuffer('matrix', matrices, 16, false);
      mesh.thinInstanceSetBuffer('color', colors, 4, false);
    }
    for (const [i, mark] of marks.entries()) {
      const { x, y, z } = worldAt(mark.x, mark.z, mark.y);
      const m = i * 16;
      matrices[m] = matrices[m + 10] = mark.size;
      matrices[m + 5] = matrices[m + 15] = 1;
      matrices[m + 12] = x;
      matrices[m + 13] = y;
      matrices[m + 14] = z;
      colors.set([mark.color.r, mark.color.g, mark.color.b, 1], i * 4);
    }
    mesh.thinInstanceCount = marks.length;
    mesh.thinInstanceBufferUpdated('matrix');
    mesh.thinInstanceBufferUpdated('color');
    mesh.setEnabled(true);
  }
  return { paint, hide, dispose: () => { mesh.dispose(); material.dispose(); } };
}

export function createOrdersInspector(options: InspectorOptions) {
  const { container, store, focus } = options;
  const spotlights = createBatch(options, 'orders-inspector-related', true);
  const tiles = createBatch(options, 'orders-inspector-layer', false);
  const cartons = options.boxPoint ? createBatch(options, 'orders-inspector-cartons', true) : null;
  const movement = createMovement();
  const panel = node('section', 'orders-inspector');
  const tools = node('div', 'oi-toolbar');
  const controls = node('div', 'oi-lookup');
  const heading = node('h3');
  const orderPicker = node('select', 'oi-recent');
  const kindPicker = node('select', 'oi-kind');
  const idInput = node('input');
  idInput.type = 'number';
  idInput.min = '0';
  idInput.max = String(Number.MAX_SAFE_INTEGER);
  idInput.step = '1';
  idInput.inputMode = 'numeric';
  idInput.required = true;
  const lookup = node('form', 'oi-lookup-form');
  const find = node('button');
  find.type = 'submit';
  const notice = node('p', 'oi-muted');
  notice.setAttribute('aria-live', 'polite');
  const layerPicker = node('select');
  const skuPicker = node('select');
  const mapLegend = node('div', 'oi-map-legend');
  const content = node('div', 'oi-content');
  lookup.append(kindPicker, idInput, find);
  controls.append(orderPicker, lookup, notice);
  tools.append(layerPicker, skuPicker);
  panel.append(heading, controls, tools, mapLegend, content);
  container.append(panel);

  let selected: Ref | null = null;
  let tripId: number | null = null;
  let generation = -1;
  let layer: Layer = 'related';
  let sku = -1;
  let mapEnabled = true;
  let signature = '';
  let orderSignature = '';
  let layerSignature = '';
  let relatedSignature: string | null = null;
  let legendSignature = '';
  let lookupMissing = false;
  let latestOrderId = -1;
  let recentSignature = '';
  let recentIds: number[] = [];
  let cartonSignature: string | null = null;
  let activeCartons: ReadonlyArray<{ id: number; color: Color3; size: number }> = [];

  function entity({ kind, id }: Ref): Entity | undefined {
    if (kind === 'order') return store.orders.get(id);
    if (kind === 'station') return store.stations.get(id);
    if (kind === 'box') return store.boxes.get(id);
    if (kind === 'robot') return store.robots.get(id);
    return store.pallets.get(id);
  }

  function cellPoint(cell: number, y = 0.07): Point | undefined {
    const config = store.config;
    if (!config || cell < 0 || cell >= config.width * config.height) return undefined;
    return { x: cell % config.width, z: Math.floor(cell / config.width), y };
  }

  function pointFor({ kind, id }: Ref): Point | undefined {
    if (kind === 'robot') return cellPoint(store.robots.get(id)?.cell ?? -1);
    if (kind === 'station') return cellPoint(store.stations.get(id)?.cell ?? -1, 0.09);
    if (kind === 'pallet') {
      const pallet = store.pallets.get(id);
      if (!pallet) return undefined;
      return cellPoint(pallet.cell >= 0 ? pallet.cell : store.robots.get(pallet.carrier)?.cell ?? -1, 0.12);
    }
    if (kind === 'box') {
      const box = store.boxes.get(id);
      const width = store.config?.width;
      if (!box || !width || box.state === 'shipped') return undefined;
      if (options.boxPoint) return options.boxPoint(id);
      if (store.config?.floor?.shipping === 'custom') {
        const { floor, height } = store.config;
        const spec = { width, height, floor };
        if (box.state === 'onBelt') return { ...beltGraph(spec).points[box.beltSlot], y: 0.68 };
        return cellPoint(stationTiles(spec, floor.arms[box.stationId]).box, 0.68);
      }
      const belt = store.config?.floor ? beltColumn(width, store.config.floor) : width;
      if (box.state === 'onBelt') return { x: belt, z: box.beltZ, y: 0.68 };
      const station = cellPoint(store.stations.get(box.stationId)?.cell ?? -1);
      return station && { x: belt + Math.sign(station.x - belt), z: station.z, y: 0.68 };
    }
    const order = store.orders.get(id);
    return order && (pointFor({ kind: 'box', id: order.boxId }) ?? pointFor({ kind: 'station', id: order.stationId }));
  }

  function link(ref: Ref): Node {
    if (ref.id < 0) return document.createTextNode(noData);
    const title = entityName(ref);
    if (!entity(ref)) return node('span', 'oi-muted', title);
    const button = node('button', 'oi-link', title);
    button.type = 'button';
    button.title = 'Inspect this object';
    button.dataset.oiRef = refKey(ref);
    button.dataset.oiFocus = refKey(ref);
    return button;
  }
  function ref(kind: Kind, id: number): Node { return link({ kind, id }); }

  function matchTrips(ref: Ref): Trip[] {
    const box = ref.kind === 'box' ? store.boxes.get(ref.id) : undefined;
    const station = ref.kind === 'station' ? store.stations.get(ref.id) : undefined;
    const matches: Trip[] = [];
    const concerns = (trip: Trip, orderId: number, stationId?: number): boolean =>
      trip.visits?.some(visit => visit.orderId === orderId && (stationId === undefined || visit.stationId === stationId))
      || (trip.orderId === orderId && (stationId === undefined || trip.stationId === stationId));
    for (const trip of store.trips.values()) {
      if ((ref.kind === 'robot' && trip.robotId === ref.id)
        || (ref.kind === 'pallet' && trip.palletId === ref.id)
        || (ref.kind === 'order' && concerns(trip, ref.id))
        || (box && concerns(trip, box.orderId))
        || (station && station.orderId >= 0 && concerns(trip, station.orderId, ref.id))) {
        matches.push(trip);
      }
    }
    return matches.sort((a, b) => Number(a.stage === 'done') - Number(b.stage === 'done') || b.id - a.id);
  }

  function related(ref: Ref, trips: readonly Trip[]): Ref[] {
    const values = new Map<string, Ref>();
    function add(kind: Kind, id: number): void {
      const value = { kind, id };
      if (id >= 0 && refKey(value) !== refKey(ref) && entity(value)) values.set(refKey(value), value);
    }
    let order: Order | undefined;
    if (ref.kind === 'order') order = store.orders.get(ref.id);
    if (ref.kind === 'box') {
      const box = store.boxes.get(ref.id);
      if (box) {
        order = store.orders.get(box.orderId);
        add('station', box.stationId);
      }
    }
    if (ref.kind === 'station') {
      const station = store.stations.get(ref.id);
      if (station) {
        order = store.orders.get(station.orderId);
        add('robot', station.robotId);
        add('box', station.boxId);
      }
    }
    if (ref.kind === 'robot') add('pallet', store.robots.get(ref.id)?.palletId ?? -1);
    if (ref.kind === 'pallet') add('robot', store.pallets.get(ref.id)?.carrier ?? -1);
    if (order) {
      add('order', order.id);
      add('station', order.stationId);
      add('box', order.boxId);
    }
    for (const trip of trips) {
      // A completed trip's robot and pallet may already serve another order.
      if (trip.stage === 'done') continue;
      for (const visit of trip.visits?.length ? trip.visits : [trip]) {
        add('order', visit.orderId);
        add('station', visit.stationId);
        add('box', store.orders.get(visit.orderId)?.boxId ?? -1);
      }
      add('robot', trip.robotId);
      add('pallet', trip.palletId);
    }
    return [...values.values()];
  }

  function parkDecision(trip: Trip | undefined): ParkingDecision | undefined {
    const choices = store.parkingChoices;
    if (trip) return choices?.find(decision => decision.tripId === trip.id) ?? trip.parking;
    return selected ? undefined : choices?.[choices.length - 1];
  }

  function parkingPlace(locationId: number): string {
    if (locationId < 0) return noData;
    const cell = store.locations.get(locationId)?.cell ?? -1;
    return cell < 0 ? `#${number(locationId)}`
      : `#${number(locationId)} · ${cellText(cell, store.config?.width ?? 0)}`;
  }

  function go(ref: Ref, focusMap: boolean): void {
    if (!entity(ref)) return;
    if (generation !== store.generation) update();
    const changed = !selected || refKey(selected) !== refKey(ref);
    if (changed) tripId = null;
    selected = ref;
    lookupMissing = false;
    notice.textContent = '';
    if (focusMap) {
      const point = pointFor(ref);
      if (point) focus(point.x, point.z);
    }
    update();
    if (changed) options.onSelect?.(ref.kind, ref.id);
  }

  function clear(): void {
    if (!selected) return;
    selected = null;
    tripId = null;
    update();
    options.onClear?.();
  }

  function staticText(): void {
    heading.textContent = 'Warehouse inspector';
    const oldKind = kindPicker.value || 'order';
    kindPicker.replaceChildren(...KINDS.map(kind => option(kind, titles[kind])));
    kindPicker.value = oldKind;
    kindPicker.setAttribute('aria-label', 'Object type');
    idInput.setAttribute('aria-label', 'Object ID');
    idInput.placeholder = '# ID';
    orderPicker.setAttribute('aria-label', 'Recent orders');
    find.textContent = 'Find';
    layerPicker.setAttribute('aria-label', 'Map layer');
    layerPicker.replaceChildren(...Object.entries(layers).map(([key, label]) => option(key, label)));
    layerPicker.value = layer;
    skuPicker.setAttribute('aria-label', 'Product filter');
    const active = activeProducts(store.config?.productCount ?? DEFAULT_PRODUCT_COUNT);
    if (sku >= active.length) sku = -1;
    skuPicker.replaceChildren(option('-1', 'All types'),
      ...active.map((product, index) => option(String(index), product.code + ' · ' + product.name)));
    skuPicker.value = String(sku);
    notice.textContent = lookupMissing ? 'No retained object with that ID.' : '';
  }

  function renderRecentOrders(): void {
    // Follow monotonic IDs instead of scanning the entire backlog every tick.
    // Stats can lag a few ticks, so also read the following contiguous IDs.
    latestOrderId = Math.max(latestOrderId, (store.stats?.ordersCreated ?? 0) - 1);
    while (store.orders.has(latestOrderId + 1)) latestOrderId++;
    const retained = Math.min(12, store.orders.size);
    const idsKey = `${latestOrderId}:${store.orders.size}`;
    if (idsKey !== recentSignature) {
      recentSignature = idsKey;
      recentIds = [];
      for (let id = latestOrderId; id >= Math.max(0, latestOrderId - 128) && recentIds.length < retained; id--) {
        if (store.orders.has(id)) recentIds.push(id);
      }
      // A long run may retain old queued orders even after newer shipped
      // orders were pruned. Fall back only when the retained IDs change.
      if (recentIds.length < retained) {
        for (const id of store.orders.keys()) {
          if (recentIds.includes(id)) continue;
          if (recentIds.length < retained || id > recentIds[recentIds.length - 1]) {
            const index = recentIds.findIndex(known => known < id);
            recentIds.splice(index < 0 ? recentIds.length : index, 0, id);
            if (recentIds.length > retained) recentIds.pop();
          }
        }
      }
    }
    const recent = recentIds.map(id => store.orders.get(id)).filter((order): order is Order => order !== undefined);
    const current = selected?.kind === 'order' ? store.orders.get(selected.id) : undefined;
    if (current && !recent.some(order => order.id === current.id)) recent.push(current);
    const key = `${current?.id}|${recent.map(order => `${order.id}:${order.state}`)}`;
    if (orderSignature === key) return;
    orderSignature = key;
    orderPicker.replaceChildren(option('', 'Choose a recent order…'),
      ...recent.map(order => option(String(order.id), `${entityName({ kind: 'order', id: order.id })} · ${stateLabels[order.state]}`)));
    orderPicker.disabled = recent.length === 0;
    orderPicker.value = current ? String(current.id) : '';
  }

  function orderLines(order: Order): HTMLElement {
    const { view, rows } = table('Order quantities', [
      'SKU', 'Requested', 'Reserved', 'Packed',
    ]);
    for (const line of order.lines) appendRow(rows, [
      productTag(line.product), number(line.requested), number(line.reserved), number(line.packed),
    ]);
    return view;
  }

  function parkingLink(id: number): Node {
    const value = parkingPlace(id);
    if (!store.locations.has(id)) return document.createTextNode(value);
    const button = node('button', 'oi-link', value);
    button.type = 'button';
    button.dataset.oiParking = String(id);
    button.dataset.oiFocus = `parking:${id}`;
    button.title = 'Show storage cell on the map';
    return button;
  }

  function orderDecision(order: Order): HTMLElement | undefined {
    const decision = order.selection;
    if (!decision) return undefined;
    const { strategy, evaluated, candidates, selected } = decision;
    const fifo = strategy === 'fifo';
    const flow = strategy === 'flow';
    const title = 'Order selection';
    const section = node('section', 'oi-decision');
    section.dataset.oiOrderStrategy = strategy;
    section.append(node('h4', '', title),
      node('p', 'oi-decision-label', (flow ? 'Flow / nearby stock and queue age' : fifo ? 'FIFO · earliest arrival' : 'Distance · best stock coverage, then shortest total loaded path')
          + ' · ' + number(candidates.length) + ' of ' + number(evaluated)));
    const columns = fifo
      ? ['Order', 'Rank in queue']
      : flow ? ['Order', 'Score'] : ['Order', 'Missing units', 'Trips', 'Cells'];
    const { view, rows } = table(title, columns);
    const entries = candidates.some(item => item.orderId === selected.orderId)
      ? candidates : [...candidates, selected];
    for (const [i, item] of entries.entries()) {
      const match = item.orderId === selected.orderId;
      const link = ref('order', item.orderId);
      appendRow(rows, fifo ? [link, (match ? '✓ ' : '') + number(i + 1)]
        : flow ? [link, (match ? '\u2713 ' : '') + number(item.cost ?? 0)]
        : [link, number(item.missingUnits), number(item.trips), (match ? '✓ ' : '') + number(item.cost ?? -1)], match);
    }
    section.append(view, node('p', 'oi-subtle', fifo
      ? 'FIFO uses the arrival tick and then the order ID. It does not evaluate paths.'
      : flow ? 'Lower scores win. Orders at least 120 ticks older than the newest candidate go first.'
      : 'One estimate for all visits; ties use arrival tick and order ID. This is not a forecast of travel time.'));
    return section;
  }

  function deliveryTimes(estimate: DeliveryEstimate): HTMLElement[] {
    const result = [
      field('Units compared', number(estimate.comparedUnits)),
      field('Continue this trip', number(estimate.finishTicks) + ' ticks'),
      field('Park and lift again', number(estimate.parkingFinishTicks) + ' ticks'),
      field('Separate pickup', estimate.parallelFinishTicks === undefined ? 'Unavailable' : number(estimate.parallelFinishTicks) + ' ticks'),
    ];
    if (estimate.parallelRobotId !== undefined && estimate.parallelPalletId !== undefined) {
      result.push(field('Available robot', ref('robot', estimate.parallelRobotId)),
        field('Other pallet', ref('pallet', estimate.parallelPalletId)));
    }
    return result;
  }

  function visitTimeline(trip: Trip): HTMLElement | undefined {
    if (!trip.visits?.length) return undefined;
    const timeline = node('section', 'oi-decision');
    timeline.dataset.oiTripVisits = String(trip.visits.length);
    const heading = 'Trip visits';
    const policy = tripPolicyName(store.config?.tripPolicy);
    timeline.append(node('h4', '', heading), node('p', 'oi-subtle', policy));
    const { view, rows } = table(heading, ['Order', 'Station', 'Box', 'Packed']);
    for (const [index, visit] of trip.visits.entries()) {
      const current = index === trip.activeVisitIndex;
      appendRow(rows, [
        ref('order', visit.orderId), ref('station', visit.stationId), ref('box', store.orders.get(visit.orderId)?.boxId ?? -1),
        (current ? '● ' : '') + number(visit.quantity - visit.remaining) + '/' + number(visit.quantity),
      ], current);
    }
    const ids = node('p', 'oi-subtle');
    ids.append('Robot ', ref('robot', trip.robotId), ' · ', 'Pallet ', ref('pallet', trip.palletId));
    timeline.append(view, ids);
    const decisions = trip.visits.flatMap(visit => visit.decision ? [visit.decision] : []);
    if (!decisions.length && trip.planDecision) decisions.push(trip.planDecision);
    for (const decision of decisions) {
      const width = store.config?.width ?? 44;
      const explanation = node('dl', 'oi-fields');
      explanation.dataset.oiTripPlan = decision.reason;
      explanation.append(
        field('Old → new goal', cellText(decision.fromGoal, width) + ' → ' + cellText(decision.toGoal, width)),
        field('Decision at tick', number(decision.tick)),
        field('Why', tripReasonName(decision.reason)),
        ...deliveryTimes(decision),
        field('Estimated gain, ticks', number(decision.score)),
        field('New visit', ref('order', decision.orderId)),
      );
      timeline.append(explanation);
    }
    const separate = trip.assignment?.separate;
    if (separate) {
      const comparison = node('dl', 'oi-fields');
      comparison.append(field('Order kept separate', ref('order', separate.orderId)),
        field('Decision at tick', number(trip.startedAt)), field('Why', tripReasonName('parallel')), ...deliveryTimes(separate));
      timeline.append(comparison);
    }
    if (decisions.length || separate) timeline.append(node('p', 'oi-subtle',
      'Times run from the decision to placing the items in the box. Estimates exclude traffic and conveyor travel.'));
    return timeline;
  }

  function tripStageLabel(trip: Trip): string {
    if (trip.bufferLocationId === undefined || trip.bufferLocationId < 0) return stages[trip.stage];
    if (trip.stage === 'toStation') {
      const buffer = store.locations.get(trip.bufferLocationId);
      return buffer && store.robots.get(trip.robotId)?.cell === buffer.cell ? 'At buffer, waiting for arm' : 'To pallet buffer';
    }
    return stages[trip.stage] + ' · staging';
  }

  function decisionView(trips: readonly Trip[], trip: Trip, parking: ParkingDecision | undefined): HTMLElement {
    const section = node('section', 'oi-decision');
    section.append(node('h4', '', 'Recorded decisions'));
    if (trips.length > 1) {
      const picker = node('select', 'oi-trip');
      picker.setAttribute('aria-label', 'Trip to inspect');
      picker.dataset.oiFocus = 'trip';
      picker.append(...trips.map(candidate => option(String(candidate.id),
        `Trip #${number(candidate.id)} · ${tripStageLabel(candidate)}`)));
      picker.value = String(trip.id);
      section.append(picker);
    } else {
      section.append(node('p', 'oi-subtle', `Trip #${number(trip.id)} · ${tripStageLabel(trip)}`));
    }
    const tripRows = node('dl', 'oi-fields');
    if (!trip.restock) {
      tripRows.append(field('Destination station', ref('station', trip.stationId)),
        field('Visit quantity', `${PRODUCTS[trip.product]?.code ?? '?'} × ${number(trip.quantity)}`));
    }
    if (trip.refillProduct !== undefined && trip.refillUnits !== undefined) {
      const remaining = store.pallets.get(trip.palletId)?.remaining ?? 0;
      tripRows.append(field(remaining ? 'Pallet top-up' : 'Replenishment',
        `${PRODUCTS[trip.refillProduct].code}  +${trip.refillUnits}  (${remaining} → ${remaining + trip.refillUnits})`));
    } else if (trip.restock) {
      tripRows.append(field('Replenishment', PRODUCTS[trip.product].code));
    }
    tripRows.append(field('Planned return', parkingLink(trip.returnLocationId)));
    if (trip.bufferLocationId !== undefined && trip.bufferLocationId >= 0) {
      tripRows.append(field('Temporary buffer', parkingLink(trip.bufferLocationId)));
    }
    section.append(tripRows);
    const visits = visitTimeline(trip);
    if (visits) section.append(visits);
    if (trip.assignment) {
      const { evaluated, selected: chosen, candidates, matcher, palletStrategy, batchSize, objective } = trip.assignment;
      if (matcher) section.dataset.oiRobotStrategy = matcher;
      if (palletStrategy) section.dataset.oiPalletStrategy = palletStrategy;
      const selectors: string[] = [];
      if (palletStrategy) selectors.push('Pallet: ' + (palletStrategy === 'random'
        ? 'seeded random' : 'greedy'));
      if (matcher) selectors.push('Robot: ' + (matcher === 'hungarian'
        ? 'Hungarian' : 'greedy'));
      if (batchSize !== undefined) selectors.push('Trip batch: ' + number(batchSize));
      if (selectors.length) section.append(node('p', 'oi-decision-label', selectors.join(' · ')));
      const { palletCandidates, palletEvaluated, selectedPallet } = trip.assignment;
      if (palletCandidates?.length) {
        const title = 'Pallet candidates';
        const entries = selectedPallet && !palletCandidates.some(item => item.palletId === selectedPallet.palletId)
          ? [...palletCandidates, selectedPallet] : palletCandidates;
        const { view, rows } = table(title, [
          'Pallet', 'Robot', 'Stock', 'Travel', 'Extra', 'Total',
        ]);
        for (const item of entries) {
          const match = selectedPallet?.palletId === item.palletId;
          appendRow(rows, [
            ref('pallet', item.palletId), ref('robot', item.robotId), item.remaining === undefined ? '—' : number(item.remaining),
            number(item.toPallet) + ' + ' + number(item.toStation), number(item.extraTicks ?? 0),
            (match ? '✓ ' : '') + number(item.cost + (item.extraTicks ?? 0)),
          ], match);
        }
        section.append(node('p', 'oi-decision-label', title + ' · ' + number(palletCandidates.length)
          + ' / ' + number(palletEvaluated ?? palletCandidates.length)), view,
        node('p', 'oi-subtle', palletStrategy === 'random' ? 'Uniform seeded draw among eligible pallets. Scores are shown for comparison.'
          : store.config?.inbound
            ? 'Extra estimates follow-up trips for a short pick or the handling cost of keeping a partly used pallet.'
            : 'Travel includes the empty and loaded paths. Extra estimates the work needed to deliver any remaining units from other pallets.'));
      }
      const title = objective === 'empty' ? 'Robot candidates for the selected pallet' : 'Assignment cost';
      section.append(node('p', 'oi-decision-label', `${title} · ${number(candidates.length)} of ${number(evaluated)} eligible pairs · tick ${number(trip.startedAt)}`));
      const { view, rows } = table(title, [
        'Robot', 'Pallet', 'Empty', 'Loaded', 'Total',
      ]);
      const eligible = !chosen || candidates.some(item => item.robotId === chosen.robotId && item.palletId === chosen.palletId)
        ? candidates : [...candidates, chosen];
      for (const item of eligible) {
        const match = chosen?.palletId === item.palletId && chosen.robotId === item.robotId;
        appendRow(rows, [
          ref('robot', item.robotId), ref('pallet', item.palletId),
          match && objective === 'empty' ? '✓ ' + number(item.toPallet) : number(item.toPallet), number(item.toStation),
          match && objective !== 'empty' ? '✓ ' + number(item.cost) : number(item.cost),
        ], match);
      }
      section.append(view, node('p', 'oi-subtle', objective === 'empty' ? 'Robot matching uses only the empty path across the batch; loaded legs are fixed. ✓ Recorded choice. Lengths are in cells, not elapsed time.' : 'Path lengths in cells: robot → pallet (empty) + pallet → station (loaded). Not elapsed time. ✓ Recorded choice.'));
      if (matcher === 'greedy' && objective === 'empty') section.append(node('p', 'oi-subtle', 'In Greedy, a cheaper robot may already have been chosen for an earlier trip in this batch.'));
    } else {
      section.append(node('p', 'oi-subtle', 'No recorded assignment candidates.'));
    }
    if (parking) {
      const title = 'Return cost';
      if (parking.policy) section.dataset.oiParkingPolicy = parking.policy;
      if (parking.reason) section.dataset.oiParkingReason = parking.reason;
      const reasons = {
        home: 'Original · return to the reserved home cell.',
        nearest: parking.choices.some(choice => choice.passingSpace)
          ? 'Nearest free cell outside passing spaces when possible.'
          : 'Nearest · shortest loaded route to a free cell.',
        inbound: 'Empty pallet. Prefer a free cell close to replenishment.',
        packing: parking.policy === 'station'
          ? 'Refilled pallet. Choose the closest available cell to a packing arm.'
          : 'Refilled pallet. Prefer a free cell close to packing.',
        'preferred-zone': 'Popularity · shortest loaded route within the SKU zone.',
        'nearest-fallback': 'Popularity · no reachable free cell in the SKU zone; took the nearest alternative.',
      };
      if (parking.reason) section.append(node('p', 'oi-decision-label', reasons[parking.reason]));
      const recorded = number(parking.choices.length) + ' / ' + number(parking.evaluated ?? parking.choices.length);
      const source = cellText(parking.sourceCell ?? -1, store.config?.width ?? 0);
      section.append(node('p', 'oi-subtle', title + ' · recorded ' + recorded + ' · from ' + source + ' · tick ' + number(parking.tick)));
      const popularity = parking.popularity;
      const rank = popularity?.ranking.findIndex(item => item.product === parking.product) ?? -1;
      if (popularity && rank >= 0) {
        const { product, units, pallets, zoneStart, zoneEnd } = popularity.ranking[rank];
        const code = PRODUCTS[product].code;
        const window = '[' + popularity.fromTick + ', ' + popularity.toTick + ')';
        const zone = zoneEnd > zoneStart ? number(zoneStart + 1) + '–' + number(zoneEnd) : noData;
        section.append(node('p', 'oi-subtle', code + ' · rank ' + number(rank + 1) + ' · ' + number(units) + ' incoming units / ' + number(pallets)
            + ' pallets · slot ranks ' + zone + ' · tick window ' + window));
      }
      // Sort a display copy by actual loaded length, not by the decision's priority.
      const cheapest = [...parking.choices].sort((a, b) => a.cost - b.cost || a.locationId - b.locationId).slice(0, 5);
      const chosen = parking.choices.find(choice => choice.locationId === parking.selected);
      if (chosen && !cheapest.some(choice => choice.locationId === chosen.locationId)) cheapest.push(chosen);
      const withZones = parking.policy === 'popularity';
      const cols = ['Storage cell', 'Loaded path'];
      if (withZones) cols.push('Station dist.', 'Zone');
      const { view, rows } = table(title, cols);
      for (const item of cheapest) {
        const match = item.locationId === parking.selected;
        const values = [parkingLink(item.locationId), (match ? '✓ ' : '') + number(item.cost) + (item.passingSpace ? ' (passing space)' : '')];
        if (withZones) values.push(number(item.stationDistance ?? -1), PRODUCTS[item.zoneProduct ?? -1]?.code ?? noData);
        appendRow(rows, values, match);
      }
      section.append(view);
      if (withZones) section.append(node('p', 'oi-subtle', 'Distances are in cells. Station distance is based on permanent aisles; loaded path depends on which locations were occupied.'));
    } else if (trip.returnLocationId < 0) {
      section.append(node('p', 'oi-subtle', 'The return location has not been chosen yet.'));
    } else {
      section.append(node('p', 'oi-subtle', 'No retained return cost record.'));
    }
    return section;
  }

  function renderDetails(target: Ref | null, value: Entity | undefined, refs: readonly Ref[], trips: readonly Trip[],
    trip: Trip | undefined, parking: ParkingDecision | undefined): void {
    const linkedOrder = target?.kind === 'station' || target?.kind === 'box' ? store.orders.get((value as Station | Box | undefined)?.orderId ?? -1) : undefined;
    const box = target?.kind === 'box' ? value as Box | undefined : undefined;
    // Belt motion changes box revisions but not the card's text or buttons.
    const valueKey = box ? [box.state, box.items.length, box.releasedAt, box.shippedAt].join(':') : value?.revision;
    const key = [
      target && refKey(target), valueKey, linkedOrder?.revision,
      ...refs.map(refKey), ...trips.map(item => `${item.id}:${item.stage}:${item.revision}`),
      trip?.id, trip?.returnLocationId, parking?.tick, parking?.choices.length, target?.kind === 'robot' && movement.stationary(target.id),
    ].join('|');
    if (signature === key) return;
    signature = key;
    const active = document.activeElement as HTMLElement | null;
    const previousKey = active && content.contains(active) ? active.dataset.oiFocus : undefined;
    if (!target || !value) {
      content.replaceChildren(node('p', 'oi-muted', target
        ? 'This object is no longer retained. Select another object.'
        : 'Choose an order, look up an ID, or select an object on the map.'));
      if (target) {
        const clearButton = node('button', 'oi-clear', 'Clear');
        clearButton.type = 'button';
        clearButton.dataset.oiClear = '1';
        content.append(clearButton);
      }
      if (previousKey) (orderPicker.disabled ? kindPicker : orderPicker).focus({ preventScroll: true });
      return;
    }
    const bar = node('div', 'oi-card-heading');
    const text = node('h4', '', entityName(target));
    text.tabIndex = -1;
    text.dataset.oiFocus = 'heading';
    const clearButton = node('button', 'oi-clear', 'Clear');
    clearButton.type = 'button';
    clearButton.dataset.oiClear = '1';
    clearButton.dataset.oiFocus = 'clear';
    bar.append(text, clearButton);
    const rows = node('dl', 'oi-fields');
    const unit = target.kind === 'robot' ? value as Robot : null;
    const status = unit?.failurePending ? 'Stopping after current operation'
      : unit?.recovery === 'waiting' ? 'Waiting for tow'
      : unit?.recovery === 'towed' ? 'Being towed'
      : unit?.recovery === 'repair' ? 'Under repair'
      : unit?.pickupTicks !== undefined ? 'Lifting recovered pallet'
      : stateLabels[value.state];
    rows.append(field('State', status));
    const width = store.config?.width ?? 0;
    const cell = (value: number) => cellText(value, width);
    let lines: HTMLElement | undefined;
    if (target.kind === 'order') {
      const order = value as Order;
      rows.append(field('Waiting for', waiting[order.waitReason]),
        field('Created at tick', number(order.createdAt)),
        field('Assembled at tick', number(order.assembledAt)),
        field('Shipped at tick', number(order.shippedAt)),
        field(titles.station, ref('station', order.stationId)),
        field(titles.box, ref('box', order.boxId)));
      lines = orderLines(order);
    } else if (target.kind === 'station') {
      const station = value as Station;
      rows.append(field('Cell', cell(station.cell)),
        field(titles.order, ref('order', station.orderId)),
        field(titles.box, ref('box', station.boxId)),
        field('Serving robot', ref('robot', station.robotId)),
        field('Arm', armPhases[station.arm.phase]),
        field('Orders processed', number(station.ordersDone)));
      const order = store.orders.get(station.orderId);
      if (order) {
        rows.append(field('Order waiting for', waiting[order.waitReason]));
        lines = orderLines(order);
      }
    } else if (target.kind === 'box') {
      const box = value as Box;
      rows.append(field(titles.order, ref('order', box.orderId)),
        field(titles.station, ref('station', box.stationId)),
        field('Packed / capacity', `${number(box.items.length)} / ${number(store.config?.boxCapacity ?? -1)}`),
        field('Released at tick', number(box.releasedAt)),
        field('Shipped at tick', number(box.shippedAt)));
      const items = node('div', 'oi-products');
      for (const [index] of activeProducts(store.config?.productCount ?? DEFAULT_PRODUCT_COUNT).entries()) {
        const count = box.items.filter(product => product === index).length;
        if (!count) continue;
        const item = node('span', 'oi-product-key');
        item.append(productTag(index), node('span', '', `×${number(count)}`));
        items.append(item);
      }
      rows.append(field('Contents', items.childElementCount ? items : noData));
      const order = store.orders.get(box.orderId);
      if (order) lines = orderLines(order);
    } else if (target.kind === 'robot') {
      const robot = value as Robot;
      const activeTrip = store.trips.get(robot.tripId);
      if (robot.replacementId !== undefined) rows.append(field('Trip handed to', ref('robot', robot.replacementId)));
      if (activeTrip?.reassignedFrom !== undefined) rows.append(field('Took over from', ref('robot', activeTrip.reassignedFrom)));
      const reclaiming = activeTrip && store.pallets.get(activeTrip.palletId)?.state === 'stranded';
      rows.append(field('Cell', cell(robot.cell)),
        field('Current goal', cell(robot.goal)),
        field('Trip stage', reclaiming ? 'Recovering pallet' : activeTrip ? stages[activeTrip.stage] : noData),
        field('Waiting for', robot.recovery ? (activeTrip ? 'Available replacement' : noData)
          : robot.pickupTicks !== undefined ? 'Pallet lift' : movement.stationary(robot.id)
          ? 'No progress toward the goal in the last 3 observed ticks.'
          : activeTrip?.stage === 'toStation' && robot.cell === robot.goal
            ? 'Waiting for station service'
            : activeTrip && robot.state === 'dwell' ? stages[activeTrip.stage] : noData),
        field(titles.pallet, ref('pallet', activeTrip?.palletId ?? robot.palletId)),
        field('Planned return', parkingLink(activeTrip?.returnLocationId ?? -1)));
    } else {
      const pallet = value as Pallet;
      const activeTrip = store.trips.get(pallet.tripId);
      rows.append(field('Product', productTag(pallet.product, true)),
        field('Stock / capacity', `${number(pallet.remaining)} / ${number(store.config?.palletCapacity ?? -1)}`),
        field('Cell', cell(pallet.cell >= 0 ? pallet.cell : store.robots.get(pallet.carrier)?.cell ?? -1)),
        field('Home cell', parkingLink(pallet.homeLocationId)),
        field('Planned return', parkingLink(activeTrip?.returnLocationId ?? -1)),
        field(titles.robot, ref('robot', pallet.carrier >= 0 ? pallet.carrier : activeTrip?.robotId ?? -1)));
    }
    content.replaceChildren(bar, rows);
    if (lines) content.append(lines);
    const order = target.kind === 'order' ? value as Order : linkedOrder;
    const selection = order && orderDecision(order);
    if (selection) content.append(selection);
    if (refs.length) {
      const links = node('div', 'oi-links');
      links.setAttribute('aria-label', 'Related objects');
      links.append(...refs.map(link));
      content.append(links);
    }
    if (trip) content.append(decisionView(trips, trip, parking));
    if (previousKey) {
      const replacement = [...content.querySelectorAll<HTMLElement>('[data-oi-focus]')]
        .find(item => previousKey === item.dataset.oiFocus);
      (replacement ?? text).focus({ preventScroll: true });
    }
  }

  function activeBoxId(ref: Ref | null): number {
    if (!ref) return -1;
    const id = ref.kind === 'box' ? ref.id : ref.kind === 'order' ? store.orders.get(ref.id)?.boxId ?? -1 : -1;
    const box = store.boxes.get(id);
    return box && box.state !== 'shipped' ? box.id : -1;
  }

  function renderRelated(target: Ref | null, refs: readonly Ref[], decisionTrip: Trip | undefined): void {
    const marks = new Map<string, Mark>();
    function add(point: Point | undefined, color: Color3, size: number): void {
      if (point) marks.set(`${point.x},${point.z}`, { ...point, color, size });
    }
    if (target && decisionTrip && decisionTrip.stage !== 'done') {
      add(cellPoint(decisionTrip.goal, 0.075), GOAL, 1.03);
      add(cellPoint(store.locations.get(decisionTrip.returnLocationId)?.cell ?? -1, 0.075), RETURN, 1.03);
    }
    for (const item of refs) {
      // An order link has no independent coordinates. Its box and station are already linked.
      if (item.kind !== 'order' && (!cartons || item.kind !== 'box')) add(pointFor(item), LINKED, 1.13);
    }
    const primaryBox = cartons ? activeBoxId(target) : -1;
    if (target && primaryBox < 0) add(pointFor(target), SELECTED, 1.2);
    if (cartons) {
      // Only these box IDs are touched by the render-frame callback.
      activeCartons = refs.filter(item => item.kind === 'box' && item.id !== primaryBox && activeBoxId(item) >= 0)
        .map(item => ({ id: item.id, color: LINKED, size: 1.13 }));
      if (primaryBox >= 0) activeCartons = [...activeCartons, { id: primaryBox, color: SELECTED, size: 1.2 }];
      refreshMap();
    }
    const key = [...marks.values()].map(({ x, z, y, color, size }) => [x, z, y, color.r, size]).join('|');
    if (relatedSignature === key) return;
    relatedSignature = key;
    spotlights.paint([...marks.values()]);
  }

  function paintLayer(parking: ParkingDecision | undefined): void {
    const key = `${layer}/${sku}/${store.tick}/${parking?.tripId}/${parking?.tick}`;
    if (layerSignature === key) return;
    layerSignature = key;
    const marks: Mark[] = [];
    if (layer === 'products' || layer === 'demand') {
      const units = store.demand?.units ?? [];
      const max = Math.max(1, ...units);
      for (const pallet of store.pallets.values()) {
        if (sku >= 0 && pallet.product !== sku) continue;
        const point = pointFor({ kind: 'pallet', id: pallet.id });
        const demand = units[pallet.product] ?? 0;
        if (!point || (layer === 'demand' && !demand)) continue;
        marks.push({
          ...point, y: 1.33, color: PRODUCT_COLORS[pallet.product],
          size: layer === 'products' ? 0.33 : 0.22 + 0.37 * Math.sqrt(demand / max),
        });
      }
    } else if (layer === 'motion') {
      const counts = movement.counts();
      let max = 1;
      for (const count of counts) if (count > max) max = count;
      for (let i = 0; i < counts.length; i++) {
        const count = counts[i];
        if (!count) continue;
        const point = cellPoint(i >> 1, 0.041);
        if (!point) continue;
        const loaded = (i & 1) !== 0;
        marks.push({ ...point, x: point.x + (loaded ? 0.21 : -0.21),
          size: 0.2 + 0.2 * Math.sqrt(count / max), color: loaded ? LOADED_MOVE : EMPTY_MOVE });
      }
    } else if (layer === 'parking' && parking) {
      const available = parking.choices.filter(choice => choice.cost >= 0);
      let min = Infinity;
      let max = -Infinity;
      for (const { cost } of available) {
        min = Math.min(min, cost);
        max = Math.max(max, cost);
      }
      for (const { locationId, cost } of parking.choices) {
        const point = cellPoint(store.locations.get(locationId)?.cell ?? -1, 0.052);
        if (!point) continue;
        const chosen = locationId === parking.selected;
        if (chosen || cost >= 0) marks.push({ ...point, size: chosen ? 0.91 : 0.68,
          color: chosen ? RETURN : Color3.Lerp(LOW_COST, HIGH_COST, (cost - min) / Math.max(1, max - min)) });
      }
    }
    tiles.paint(marks);
  }

  function legendKey(name: string, color: string): HTMLElement {
    const value = node('span', 'oi-key', name);
    value.style.setProperty('--oi-swatch', color);
    return value;
  }

  function renderLegend(parking: ParkingDecision | undefined): void {
    const counts = store.demand?.units ?? [];
    const key = [layer, sku, ...(layer === 'demand' ? counts : []),
      layer === 'parking' && parking?.tripId, layer === 'parking' && parking?.tick, layer === 'parking' && parking?.choices.length].join('|');
    if (legendSignature === key) return;
    legendSignature = key;
    skuPicker.hidden = layer !== 'products' && layer !== 'demand';
    const keys = node('div', 'oi-products');
    keys.append(legendKey('Selected', '#f0fbff'), legendKey('Linked', '#4dd6ff'),
      legendKey('Goal', '#b9a2ff'), legendKey('Return', '#ffd270'));
    mapLegend.replaceChildren(keys);
    if (layer === 'products' || layer === 'demand') {
      const products = node('div', 'oi-products');
      for (let index = 0; index < (store.config?.productCount ?? DEFAULT_PRODUCT_COUNT); index++) {
        if (sku >= 0 && sku !== index) continue;
        const item = node('span', 'oi-product-key');
        item.append(productTag(index));
        if (layer === 'demand') item.append(node('span', '', number(counts[index] ?? 0)));
        products.append(item);
      }
      mapLegend.append(products, node('p', 'oi-subtle', layer === 'products'
        ? 'Product of each pallet. Choose a code to isolate a type.'
        : 'Accepted units since restart, by product. Larger markers mean more demand.'));
    } else if (layer === 'motion') {
      const moves = node('div', 'oi-products');
      moves.append(legendKey('Empty', '#67bcff'), legendKey('Loaded', '#ff9a55'));
      mapLegend.append(moves, node('p', 'oi-subtle', `Observed arrivals in each cell over the last ${MOVE_WINDOW} ticks, not predicted paths.`));
    } else if (layer === 'parking') {
      if (!parking) {
        mapLegend.append(node('p', 'oi-subtle', 'No recorded parking costs for this selection.'));
        return;
      }
      let min = Infinity;
      let max = -Infinity;
      for (const { cost } of parking.choices) {
        if (cost < 0) continue;
        min = Math.min(min, cost);
        max = Math.max(max, cost);
      }
      const costs = node('div', 'oi-products');
      costs.append(legendKey(`Lower ${number(min)}`, '#64eadb'),
        legendKey(`Higher ${number(max)}`, '#ff9d59'),
        legendKey('Chosen cell', '#ffd270'));
      mapLegend.append(costs, node('p', 'oi-subtle', `Recorded for trip #${number(parking.tripId)} at tick ${number(parking.tick)}. Not current availability.`));
    }
  }

  function update(newRun = false): void {
    if (newRun || generation !== store.generation) {
      selected = null;
      tripId = null;
      generation = store.generation;
      movement.reset();
      signature = orderSignature = layerSignature = legendSignature = '';
      relatedSignature = cartonSignature = null;
      activeCartons = [];
      latestOrderId = -1;
      recentSignature = '';
      recentIds = [];
      lookupMissing = false;
      notice.textContent = '';
      idInput.value = '';
      staticText();
    }
    if (store.config) movement.observe(store.tick, store.config.width * store.config.height, store.robots);
    const value = selected && entity(selected);
    const trips = selected && value ? matchTrips(selected) : [];
    const decisionTrip = (tripId === null ? undefined : trips.find(item => item.id === tripId)) ?? trips[0];
    const refs = selected && value ? related(selected, trips) : [];
    const parking = parkDecision(decisionTrip);
    renderRecentOrders();
    renderDetails(selected, value ?? undefined, refs, trips, decisionTrip, parking);
    renderLegend(parking);
    if (mapEnabled) {
      const shownRefs = selected && tripId !== null && decisionTrip ? related(selected, [decisionTrip]) : refs;
      renderRelated(value ? selected : null, shownRefs, decisionTrip);
      paintLayer(parking);
    }
  }

  function refreshMap(): void {
    if (!mapEnabled || !cartons) return;
    if (!activeCartons.length && cartonSignature === '') return;
    const marks: Mark[] = [];
    for (const { id, color, size } of activeCartons) {
      const point = pointFor({ kind: 'box', id });
      if (point) marks.push({ ...point, color, size });
    }
    const key = marks.map(({ x, z, y, size }) => [x, z, y, size]).join('|');
    if (cartonSignature === key) return;
    cartonSignature = key;
    cartons.paint(marks);
  }

  function showMap(enabled: boolean): void {
    if (mapEnabled === enabled) return;
    mapEnabled = enabled;
    if (enabled) {
      layerSignature = '';
      relatedSignature = cartonSignature = null;
      update();
    } else {
      tiles.hide();
      spotlights.hide();
      cartons?.hide();
    }
  }

  function pick(x: number, z: number): boolean {
    if (!mapEnabled || !store.config || !Number.isFinite(x) || !Number.isFinite(z)) return false;
    let nearest: Ref | undefined;
    let min = 0.55 ** 2;
    const groups = [
      ['box', store.boxes], ['station', store.stations], ['pallet', store.pallets], ['robot', store.robots],
    ] as const;
    for (const [kind, values] of groups) {
      for (const id of values.keys()) {
        const ref = { kind, id };
        const target = pointFor(ref);
        if (!target) continue;
        const distance = (x - target.x) ** 2 + (z - target.z) ** 2;
        if (distance < min) {
          min = distance;
          nearest = ref;
        }
      }
    }
    if (nearest) go(nearest, false);
    return nearest !== undefined;
  }

  orderPicker.addEventListener('change', () => {
    if (orderPicker.value) go({ kind: 'order', id: Number(orderPicker.value) }, true);
    else if (selected?.kind === 'order') clear();
  });
  lookup.addEventListener('submit', event => {
    event.preventDefault();
    const id = idInput.valueAsNumber;
    if (!Number.isSafeInteger(id) || id < 0) return;
    const ref = { kind: kindPicker.value as Kind, id };
    if (entity(ref)) go(ref, true);
    else {
      lookupMissing = true;
      notice.textContent = 'No retained object with that ID.';
    }
  });
  layerPicker.addEventListener('change', () => {
    layer = layerPicker.value as Layer;
    update();
  });
  skuPicker.addEventListener('change', () => {
    sku = Number(skuPicker.value);
    update();
  });
  content.addEventListener('click', event => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('button');
    if (!button) return;
    if (button.dataset.oiRef) {
      const [kind, id] = button.dataset.oiRef.split(':');
      go({ kind: kind as Kind, id: Number(id) }, true);
    } else if (button.dataset.oiParking) {
      const point = cellPoint(store.locations.get(Number(button.dataset.oiParking))?.cell ?? -1);
      if (point) focus(point.x, point.z);
    } else if (button.dataset.oiClear) {
      clear();
      (orderPicker.disabled ? kindPicker : orderPicker).focus();
    }
  });
  content.addEventListener('change', event => {
    if (event.target instanceof HTMLSelectElement && event.target.classList.contains('oi-trip')) {
      tripId = Number(event.target.value);
      update();
    }
  });

  const animationObserver = options.boxPoint ? options.scene.onBeforeRenderObservable.add(refreshMap) : null;
  staticText();
  update();
  return {
    select: (kind: Kind, id: number, focusMap = false) => go({ kind, id }, focusMap),
    update,
    clear,
    showMap,
    refreshMap,
    pick,
    dispose: () => {
      if (animationObserver) options.scene.onBeforeRenderObservable.remove(animationObserver);
      spotlights.dispose();
      tiles.dispose();
      cartons?.dispose();
      panel.remove();
    },
  };
}

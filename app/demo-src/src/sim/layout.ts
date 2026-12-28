import { MAX_WIDTH, MAX_HEIGHT } from './floor.ts';
import { DEFAULT_PRODUCT_COUNT, MAX_PRODUCT_COUNT } from './catalog.ts';
import { GridMap } from './grid.ts';
import type { Cell, SimConfig } from './types.ts';

/** Reason is a translation key. Keep all offending cells for the editor overlay. */
export class LayoutError extends RangeError {
  readonly reason: string;
  readonly cells: readonly Cell[];
  constructor(reason: string, width: number, cells: readonly Cell[] = []) {
    const unique = [...new Set(cells)];
    super(reason + cellSummary(unique, width));
    this.name = 'LayoutError';
    this.reason = reason;
    this.cells = unique;
  }
}

export function cellSummary(cells: readonly Cell[], width: number): string {
  const first = cells.slice(0, 3).map((cell) => '(' + cell % width + ', ' + Math.floor(cell / width) + ')');
  return first.length ? ' ' + first.join(', ') + (cells.length > first.length ? ' …' : '') : '';
}

export function presetPalletCount(size: number, ratio: number): number {
  return Math.min(Math.floor(size * 9 / 10), Math.round(size * ratio));
}

/** Strict layouts validate permanent aisles. Dense layouts validate the static floor
 * without pallet occupancy; runtime movement decides what can pass or be cleared.
 */
export function createWarehouseMap(config: SimConfig, mode: 'run' | 'preview' = 'run'): GridMap {
  const { width, height, walls, storageCells, stationCells, reloadCells, robotStarts, initialPallets, fillRatio } = config;
  const dense = config.denseStorage === true;
  function reject(reason: string, cells: readonly Cell[] = []): never {
    throw new LayoutError(reason, width, cells);
  }
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1
    || width > (config.floor ? MAX_WIDTH : 44) || height > (config.floor ? MAX_HEIGHT : 33)) reject('Invalid warehouse dimensions.');
  const size = width * height;
  const services = [...stationCells, ...reloadCells, config.repairCell, config.towDepot];
  function checkCells(cells: Iterable<Cell>, blocked: ReadonlySet<Cell>, reason: string): Set<Cell> {
    const seen = new Set<Cell>();
    const invalid: Cell[] = [];
    for (const cell of cells) {
      if (!Number.isInteger(cell) || cell < 0 || cell >= size || seen.has(cell) || blocked.has(cell)) invalid.push(cell);
      seen.add(cell);
    }
    if (invalid.length) reject(reason, invalid);
    return seen;
  }
  if (!stationCells.length || !reloadCells.length) reject('Both picking and refill stations are required.');
  checkCells(walls, new Set(), 'Invalid wall cell.');
  const fixed = checkCells(services, walls, 'Invalid or duplicate service cell.');
  for (const wall of walls) fixed.add(wall);
  const slots = checkCells(storageCells, fixed, 'Invalid or duplicate storage cell.');
  if (!robotStarts.length) reject('Select at least one robot.');
  checkCells(robotStarts, fixed, 'Invalid or duplicate robot start.');
  const skus = config.productCount;
  if (!Number.isSafeInteger(skus) || skus < DEFAULT_PRODUCT_COUNT || skus > MAX_PRODUCT_COUNT) {
    reject('Catalog size must be an integer from ' + DEFAULT_PRODUCT_COUNT + ' to ' + MAX_PRODUCT_COUNT + '.');
  }
  if (config.palletCapacity !== 12) reject('Pallet capacity must be 12.');
  function validateStock() {
    const count = initialPallets?.length ?? presetPalletCount(slots.size, fillRatio);
    if ((!initialPallets && (!Number.isFinite(fillRatio) || fillRatio < 0 || fillRatio > 0.9))
      || (!dense || !initialPallets) && count > Math.floor(slots.size * 9 / 10)) reject('Storage occupancy cannot exceed 90%.');
    if (count < skus) reject(skus === DEFAULT_PRODUCT_COUNT ? 'At least eight pallets are required, one for each type A–H.'
      : 'At least ' + skus + ' pallets are required, one per active SKU.');
    if (initialPallets) {
      const seen = new Set<number>();
      const products = new Set<number>();
      for (const { cell, product, remaining } of initialPallets) {
        if (!slots.has(cell) || seen.has(cell)) reject('Assign one pallet per storage cell.', [cell]);
        if (!Number.isInteger(product) || product < 0 || product >= skus
          || !Number.isInteger(remaining) || remaining < 1 || remaining > config.palletCapacity) {
          reject('Invalid product or stock level.', [cell]);
        }
        seen.add(cell);
        products.add(product);
      }
      if (products.size !== skus) reject(skus === DEFAULT_PRODUCT_COUNT ? 'Every product A–H needs a pallet.' : 'Every active SKU needs a pallet.');
    }
  }
  // In the drawing tool, show blocked aisles even before the first rack is placed.
  if (mode === 'run') validateStock();
  const map = new GridMap(width, height, walls, services, storageCells, config.serviceApproaches);
  const floor = (cell: Cell): boolean => !map.isWall(cell) && !map.isService(cell);
  const aisle = (cell: Cell): boolean => floor(cell) && !map.isStorage(cell);
  const staticPassable = dense ? floor : aisle;
  const blocked: Cell[] = [];
  for (const source of services) {
    const approach = map.serviceApproaches.get(source);
    if (approach === undefined) {
      if (!dense && (source === config.towDepot || source === config.repairCell)) continue;
      if (!map.neighbors(source).some(aisle)) blocked.push(source);
    } else if (!map.neighbors(source).includes(approach) || !aisle(approach)) {
      blocked.push(source, approach);
    }
  }
  if (blocked.length) reject('Keep every station approach clear.', blocked);
  if (!dense) {
    const inaccessible = storageCells.filter((cell) => !map.neighbors(cell).some(aisle));
    if (inaccessible.length) reject('Each storage cell needs a permanent aisle on one side.', inaccessible);
  }
  const first = map.neighbors(stationCells[0]).find(aisle)!;
  const distance = map.bfs([first], staticPassable);
  const disconnected: Cell[] = [];
  for (let cell = 0; cell < size; cell++) {
    if (staticPassable(cell) && distance[cell] < 0) disconnected.push(cell);
  }
  if (disconnected.length) reject(dense ? 'The static warehouse floor is disconnected.' : 'The permanent aisles are disconnected.', disconnected);
  if (mode === 'preview') validateStock();
  return map;
}

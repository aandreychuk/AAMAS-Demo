import assert from 'node:assert/strict';
import { createWarehouseMap, LayoutError } from '../../src/sim/layout.ts';
import { warehouseConfig, type WarehouseLayout } from '../../src/sim/scenario.ts';

export function denseLayoutChecks(): void {
  const width = 9;
  const height = 7;
  const at = (x: number, y: number) => y * width + x;
  const throat = at(4, 3);
  const approach = at(7, 1);
  const walls = new Set(Array.from({ length: height }, (_, y) => at(4, y)).filter(cell => cell !== throat));
  const places = [[4, 3], [1, 0], [1, 1], [1, 2], [1, 3], [1, 4], [1, 5], [1, 6], [6, 3]];
  const layout: WarehouseLayout = {
    width, height,
    storageLocations: places.map(([x, y]) => ({ x, y })),
    stations: [{ x: 8, y: 1, accessSide: 'west' }],
    reloadStations: [{ x: 8, y: 5, accessSide: 'west' }],
    repairStation: { x: 0, y: 0 }, towDepot: { x: 0, y: 6 },
  };
  const stock = places.slice(0, 8).map(([x, y], product) => ({ cell: at(x, y), product, remaining: 12 }));
  const common = { walls, initialPallets: stock };
  const starts = [at(2, 3)];
  const config = warehouseConfig(layout, starts, { ...common, denseStorage: true });
  assert.equal(config.denseStorage, true);
  assert.equal(createWarehouseMap(config).isStorage(throat), true);
  const strict = warehouseConfig(layout, starts, common);
  assert.equal(strict.denseStorage, false);
  assert.throws(() => createWarehouseMap(strict), /permanent aisles are disconnected/);
  const full = [...stock, { cell: at(6, 3), product: 0, remaining: 10 }];
  assert.doesNotThrow(() => createWarehouseMap({ ...config, initialPallets: full }));
  assert.throws(() => createWarehouseMap({ ...strict, initialPallets: full }), /90%/);
  assert.throws(() => createWarehouseMap({ ...config, storageCells: [...config.storageCells, approach] }),
    (error: unknown) => error instanceof LayoutError && error.reason === 'Keep every station approach clear.' && error.cells.includes(approach));
  assert.throws(() => createWarehouseMap({ ...config, storageCells: [...config.storageCells, config.repairCell] }), /Invalid or duplicate storage cell/);
  assert.throws(() => createWarehouseMap({ ...config, storageCells: config.storageCells.filter(cell => cell !== throat),
    initialPallets: stock.map(row => row.cell === throat ? { ...row, cell: at(6, 3) } : row),
    walls: new Set([...walls, throat]) }), /static warehouse floor is disconnected/);
}

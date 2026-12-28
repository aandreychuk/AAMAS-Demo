import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { activeProducts } from '../../src/sim/catalog.ts';
import { LayoutError, presetPalletCount } from '../../src/sim/layout.ts';
import { parseScenarioStarts, warehouseConfig, warehouseStarts, type WarehouseLayout } from '../../src/sim/scenario.ts';
import type { SimConfig } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import type { ScriptedWarehouse } from './run.ts';

function preset(): void {
  const file = (suffix: string) => readFileSync(resolve(import.meta.dirname, '../../runtime/scenarios/warehouse-lifelong-44x33.' + suffix), 'utf8');
  const layout: WarehouseLayout = JSON.parse(file('layout.json'));
  const starts = parseScenarioStarts(file('scen'), layout.width);
  const config = warehouseConfig(layout, warehouseStarts(layout, starts, 100), { seed: 7 });
  const sim = new Simulator(config);
  const original = structuredClone(sim.pallets);
  assert.equal(sim.locations.length, 748);
  assert.equal(sim.pallets.length, 636);
  assert.equal(presetPalletCount(748, 0.9), 673);
  assert.equal(new Set(sim.pallets.map((p) => p.product)).size, 8);
  assert.equal(new Set(activeProducts().map((p) => p.color)).size, 8);
  assert.ok(sim.pallets.every((p) => p.remaining === 12));
  assert.equal(new Set(warehouseStarts(layout, starts, 1000)).size, 1000);
  assert.throws(() => warehouseStarts(layout, starts, 1001));
  sim.reset();
  assert.deepEqual(sim.pallets, original);
  // Round-trip the editor's *locations*, not its occupied pallets; input order is immaterial.
  const storageLocations = sim.locations.map(({ cell }) => ({ x: cell % layout.width, y: Math.floor(cell / layout.width) })).reverse();
  const reapplied = new Simulator(warehouseConfig({ ...layout, pallets: [], storageLocations }, starts, { seed: 7 }));
  assert.deepEqual(reapplied.locations, sim.locations);
  assert.deepEqual(reapplied.pallets, original);
  assert.notDeepEqual(new Simulator({ ...config, seed: 8 }).pallets, original);
  assert.throws(() => warehouseConfig({ ...layout, storageLocations: [{ x: layout.width, y: 1 }] }, starts), /coordinates/);
  assert.throws(() => parseScenarioStarts('version 1\n0\twarehouse\t44\t33\t44\t1', 44), /start/);
  for (const service of [config.stationCells[0], config.reloadCells[0]]) {
    const approach = config.serviceApproaches!.get(service)!;
    assert.throws(() => new Simulator({ ...config, storageCells: [...config.storageCells, approach] }),
      (error) => error instanceof LayoutError && error.cells.includes(service) && error.cells.includes(approach));
  }
}

function invalidLayouts(config: SimConfig): void {
  const slots = config.storageCells;
  const stock = config.initialPallets!;
  const bad = (patch: Partial<SimConfig>, expected: RegExp, cell?: number) => {
    assert.throws(() => new Simulator({ ...config, ...patch }), (error) =>
      error instanceof LayoutError && expected.test(error.reason) && (cell === undefined || error.cells.includes(cell)));
  };
  bad({ initialPallets: stock.slice(0, 7) }, /eight/);
  bad({ initialPallets: [...stock, { ...stock[0], cell: slots[9] }] }, /90%/);
  bad({ initialPallets: stock.map((p) => ({ ...p, product: 0 })) }, /A–H/);
  for (const product of [-1, 0.5, 8]) bad({ initialPallets: [{ ...stock[0], product }, ...stock.slice(1)] }, /product/, slots[0]);
  for (const remaining of [0, 1.5, 13]) bad({ initialPallets: [{ ...stock[0], remaining }, ...stock.slice(1)] }, /stock/, slots[0]);
  bad({ initialPallets: [stock[0], ...stock.slice(0, 8)] }, /one pallet/, slots[0]);
  bad({ initialPallets: [{ ...stock[0], cell: 0 }, ...stock.slice(1)] }, /one pallet/, 0);
  bad({ robotStarts: [] }, /robot/);
  for (const cell of [-1, 0, 1.5, config.width * config.height, slots[0], config.stationCells[0], config.reloadCells[0]]) {
    bad({ robotStarts: [slots[0], cell] }, /robot start/, cell);
    bad({ storageCells: [...slots, cell] }, /storage cell/, cell);
  }
  bad({ stationCells: [...config.stationCells, config.reloadCells[0]] }, /service/);
  // Even an empty storage neighbor is not a permanent aisle. Enclose (4,2) on all four sides.
  const center = 2 * config.width + 4;
  bad({ storageCells: [...slots, center - 1, center + 1, center + config.width] }, /permanent aisle/, center);
  const walls = new Set(config.walls);
  walls.delete(config.width + 4); // isolated pocket surrounded by slots and the outer wall
  bad({ walls }, /disconnected/, config.width + 4);
}

export function stage02Checks(
  Warehouse: typeof ScriptedWarehouse,
  small: (options?: { stations?: number; policy?: 'nearest'; unitsA?: number }) => SimConfig,
): void {
  preset();
  const config = small({ stations: 2, policy: 'nearest', unitsA: 2 });
  invalidLayouts(config);
  // Rotate all eight products through a real pickup, moved return, second pickup and refill.
  for (const [product, { code }] of activeProducts(config.productCount).entries()) {
    const initialPallets = config.initialPallets!.map((p) => ({ ...p, product: (p.product + product) % config.productCount }));
    const wh = new Warehouse({ ...config, initialPallets });
    const { sim } = wh;
    const { map, parked } = sim;
    const pallet = sim.pallets[0];
    const home = pallet.homeLocationId;
    const allowed = new Set([config.stationCells[0]]);
    assert.equal(sim.robots[0].cell, pallet.cell);
    assert.ok(map.passableEmpty(pallet.cell, allowed));
    assert.ok(!map.passableLoaded(pallet.cell, parked, allowed));
    assert.ok(map.passableLoaded(config.storageCells[9], parked, allowed));
    assert.ok(map.passableLoaded(config.stationCells[0], parked, allowed));
    assert.ok(!map.passableLoaded(config.stationCells[1], parked, allowed));
    assert.ok(!map.passableLoaded(config.reloadCells[0], parked, allowed));
    for (const visit of [1, 2]) {
      const start = pallet.cell;
      let lifted = false, picked = false, boxed = false;
      wh.step([{ type: 'order-with-code', lines: [{ code, quantity: 1 }] }]);
      for (let t = 0; t < 180 && sim.stats.tripsDone < visit; t++) {
        assert.equal(sim.pallets[0].id, 0);
        assert.equal(pallet.homeLocationId, home);
        assert.equal(pallet.product, product);
        if (pallet.state === 'carried') {
          lifted = true;
          assert.equal(parked[start], 0);
          assert.ok(map.passableLoaded(start, parked, allowed));
        }
        for (const { arm } of sim.stations) if (arm.hand >= 0) {
          picked = true;
          assert.equal(arm.hand, product);
        }
        for (const box of sim.boxes.values()) if (box.items.length && box.state !== 'shipped') {
          assert.deepEqual(box.items, [product]);
          if (picked) boxed = true;
        }
        wh.step();
      }
      assert.ok(lifted && picked && boxed, code + ' did not reach both the gripper and the box');
      assert.equal(sim.stats.tripsDone, visit);
      assert.equal(parked[pallet.cell], 1);
      assert.ok(!map.passableLoaded(pallet.cell, parked, allowed));
      if (visit === 1) assert.notEqual(pallet.cell, start);
      wh.run((s) => s.stats.ordersShipped === visit, 180);
      assert.equal(sim.stats.ordersShipped, visit);
    }
    assert.equal(sim.stats.reloads, 1);
    assert.equal(pallet.remaining, 12);
    assert.equal(pallet.product, product);
    assert.equal(pallet.homeLocationId, home);
  }
}

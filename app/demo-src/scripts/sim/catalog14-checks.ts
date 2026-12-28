import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { generatedInputTrace, parseOrderText } from '../../src/sim/arrivals.ts';
import { activeProducts, DEFAULT_PRODUCT_COUNT, MAX_PRODUCT_COUNT, productCode, productIndex, PRODUCTS } from '../../src/sim/catalog.ts';
import { ORDER_LIMITS } from '../../src/sim/orders.ts';
import { Simulator } from '../../src/sim/world.ts';
import { checkInventory } from '../../src/sim/invariants.ts';
import type { SimSettings } from '../../src/sim/scenario.ts';
import type { SimConfig, TimedOrder } from '../../src/sim/types.ts';
import type { ScriptedWarehouse } from './run.ts';

type Factory = (robots: number, settings?: SimSettings) => SimConfig;
const hash = (trace: readonly TimedOrder[]) => createHash('sha256').update(JSON.stringify(trace)).digest('hex');
const skeleton = (trace: readonly TimedOrder[]) => trace.map(row => [row.tick, row.lines.map(line => line.quantity)]);
type CodeLine = { code: string; quantity: number };

function reportProfile(trace: readonly TimedOrder[], sim: Simulator) {
  const beginning = sim.inventoryByProduct().map(row => row.initial);
  const demand = beginning.map(() => 0);
  let unionRate = 0;
  let previous: Set<string> | null = null;
  let maxOrder = 0;
  for (const { lines } of trace) {
    const row = new Set<string>();
    let unitsInOrder = 0;
    for (const { code, quantity } of lines as readonly CodeLine[]) {
      row.add(code);
      demand[productIndex(code)] += quantity;
      unitsInOrder += quantity;
    }
    maxOrder = Math.max(maxOrder, unitsInOrder);
    assert.ok(row.size >= 2 && row.size <= 5 && row.size === lines.length);
    assert.ok(unitsInOrder <= 18);
    if (previous) {
      const both = [...row].filter(code => previous!.has(code)).length;
      unionRate += both / (row.size + previous.size - both);
    }
    previous = row;
  }
  const units = demand.reduce((a, b) => a + b, 0);
  return {
    adjacentJaccard: unionRate / (trace.length - 1), units, orders: trace.length, maxOrder,
    activeDemandSkus: demand.filter(n => n > 0).length,
    topFourShare: demand.slice(0, 4).reduce((a, b) => a + b, 0) / units,
    // This is drawn quantity against initial stock only, not a stockout claim.
    maximumDemandToInitialStock: Math.max(...demand.map((n, i) => n / beginning[i])),
    totalStartingUnits: beginning.reduce((a, b) => a + b, 0),
    minimumSkuStock: Math.min(...beginning),
  };
}

function catalogue(bigConfig: Factory): void {
  assert.equal(PRODUCTS.length, MAX_PRODUCT_COUNT);
  assert.equal(PRODUCTS[0].color, '#e5484d', 'the original A–H styles are stable');
  assert.equal(activeProducts().map(p => p.code).join(''), 'ABCDEFGH');
  assert.equal(productCode(25), 'Z');
  assert.equal(productCode(26), 'AA');
  assert.equal(productIndex('AF'), 31);
  assert.equal(new Set(PRODUCTS.map(p => p.color)).size, PRODUCTS.length);
  assert.equal(new Set(PRODUCTS.map(p => p.code)).size, PRODUCTS.length);
  assert.throws(() => activeProducts(MAX_PRODUCT_COUNT + 1), /Catalog size/);
  assert.throws(() => bigConfig(4, { productCount: 8.5 }), /Catalog size/);
  assert.throws(() => new Simulator({ ...bigConfig(4), productCount: 7 }), /Catalog size/);

  const limits = { ...ORDER_LIMITS, productCount: MAX_PRODUCT_COUNT };
  assert.deepEqual(parseOrderText('Ax1, x2; aa×2 AF4 A:1', limits), {
    ok: true, lines: [{ product: 0, quantity: 2 }, { product: 23, quantity: 2 }, { product: 26, quantity: 2 }, { product: 31, quantity: 4 }],
  });
  assert.equal(parseOrderText('AA1', ORDER_LIMITS).ok, false);
  assert.equal(parseOrderText('AF×4 AF1', limits).ok, false);
  assert.equal(parseOrderText('AG1', limits).ok, false);
  assert.equal(parseOrderText('ZZZ999', limits).ok, false);

  const legacy = bigConfig(40, { orderRate: 60 });
  assert.equal(legacy.productCount, DEFAULT_PRODUCT_COUNT);
  const prior = generatedInputTrace(legacy, 2000);
  assert.equal(prior.length, 110);
  assert.equal(hash(prior), '13d6a3766102f98d7e17f9aceecf5b378f163d8a90f6026075840a20b968fd5f', 'historical input changed');
  assert.deepEqual(generatedInputTrace(legacy, 1000), prior.filter(row => row.tick < 1000));
  assert.equal(new Simulator(legacy).snapshot().products.length, 8);
  console.log('  catalog legacy 8 SKUs, unchanged input SHA ' + hash(prior));

  const config = bigConfig(20, { productCount: MAX_PRODUCT_COUNT, orderRate: 1000 });
  const sim = new Simulator(config);
  const stock = sim.pallets.map(({ product, cell, remaining }) => ({ product, cell, remaining }));
  assert.equal(sim.snapshot().products.length, MAX_PRODUCT_COUNT);
  assert.equal(sim.snapshot().config.productCount, MAX_PRODUCT_COUNT);
  assert.equal(new Set(stock.map(x => x.product)).size, MAX_PRODUCT_COUNT);
  assert.ok(stock.every(p => p.remaining === 12), 'one full single-SKU pallet per stored entity');
  assert.throws(() => new Simulator({ ...config, fillRatio: 0.02 }), /At least 32 pallets/);
  assert.throws(() => new Simulator({ ...config, initialPallets: stock.map(p => p.product === 31 ? { ...p, product: 30 } : p) }), /Every active SKU/);
  assert.throws(() => new Simulator({ ...config, initialPallets: stock.map(p => p.product === 31 ? { ...p, product: 32 } : p) }), /Invalid product/);
  assert.throws(() => new Simulator({ ...legacy, inputTrace: [{ tick: 0, lines: [{ code: 'AF', quantity: 1 }] }] }), /Unknown product/);

  const profiles = ['overlap-high', 'overlap-mid', 'overlap-low'] as const;
  const traces = profiles.map(demandPreset => generatedInputTrace({ ...config, demandPreset }, 2000));
  for (const trace of traces) assert.deepEqual(skeleton(trace), skeleton(traces[0]), 'variation changed time, size or quantity');
  assert.deepEqual(generatedInputTrace({ ...config, demandPreset: 'overlap-high' }, 1000), traces[0].slice(0, 1000));
  const measured = traces.map(t => reportProfile(t, sim));
  assert.equal(new Set(measured.map(m => m.units)).size, 1);
  assert.ok(measured.every(m => m.activeDemandSkus === MAX_PRODUCT_COUNT && m.minimumSkuStock > 0));
  assert.ok(measured[0].adjacentJaccard > measured[1].adjacentJaccard && measured[1].adjacentJaccard > measured[2].adjacentJaccard);
  assert.ok(measured[0].topFourShare > measured[1].topFourShare && measured[1].topFourShare > measured[2].topFourShare);
  assert.ok(measured[0].maximumDemandToInitialStock > measured[1].maximumDemandToInitialStock
    && measured[1].maximumDemandToInitialStock > measured[2].maximumDemandToInitialStock);
  measured.forEach((value, i) => console.log('  catalog overlap ' + JSON.stringify({ profile: profiles[i], ...value })));
}

function expandedFlow(Warehouse: typeof ScriptedWarehouse, bigConfig: Factory): void {
  const config = bigConfig(28, { productCount: MAX_PRODUCT_COUNT, orderRate: 60, demandPreset: 'overlap-mid' });
  const probe: TimedOrder = { tick: 0, source: 'scheduled', lines: [{ code: 'AF', quantity: 2 }, { code: 'I', quantity: 1 }] };
  const generated = generatedInputTrace(config, 420);
  const trace = [probe, ...generated];
  let expectedUnits: number[] | undefined;
  let baselineStock: unknown;
  for (const storagePolicy of ['original', 'nearest'] as const) {
    const wh = new Warehouse({ ...config, inputTrace: trace, storagePolicy });
    const { sim } = wh;
    const initial = sim.pallets.map(({ cell, product, remaining }) => [cell, product, remaining]);
    if (baselineStock) assert.deepEqual(initial, baselineStock);
    else baselineStock = initial;
    wh.run(world => world.tick === 750, 750);
    assert.deepEqual(sim.exportInputTrace(), trace);
    const units = sim.demandState().units;
    if (expectedUnits) assert.deepEqual(units, expectedUnits);
    else expectedUnits = [...units];
    const bySku = Array(MAX_PRODUCT_COUNT).fill(0);
    for (const row of trace) for (const line of row.lines as readonly CodeLine[]) bySku[productIndex(line.code)] += line.quantity;
    assert.deepEqual(units, bySku);
    assert.ok(sim.inventoryByProduct()[31].shipped >= 2, 'new SKU must complete an actual trip and shipment');
    assert.ok(sim.inventoryByProduct()[8].shipped >= 1);
    assert.deepEqual(checkInventory(sim), []);
    assert.equal(sim.journal.errorCount, 0);
    console.log('  catalog WASM ' + JSON.stringify({ storagePolicy, arrivals: trace.length, shipped: sim.stats.ordersShipped,
      distinctAccepted: units.filter(n => n > 0).length, AFShipped: sim.inventoryByProduct()[31].shipped, input: hash(trace) }));
  }

  const prefix = [probe, ...generated.filter(row => row.tick < 40)];
  const pre = new Warehouse({ ...config, inputTrace: prefix, storagePolicy: 'popularity' });
  const future = new Warehouse({ ...config, inputTrace: [...prefix, { ...probe, tick: 40 }], storagePolicy: 'popularity' });
  pre.run(world => world.tick === 40, 40);
  future.run(world => world.tick === 40, 40);
  assert.deepEqual(pre.sim.snapshot(), future.sim.snapshot(), 'future arrivals leaked into decisions or inventory');
  pre.step();
  future.step();
  assert.equal(future.sim.stats.ordersCreated, pre.sim.stats.ordersCreated + 1);
}

export function catalogChecks(Warehouse: typeof ScriptedWarehouse, bigConfig: Factory): void {
  catalogue(bigConfig);
  expandedFlow(Warehouse, bigConfig);
}

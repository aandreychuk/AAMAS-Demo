import assert from 'node:assert/strict';
import { releaseConfig, ReleaseMover } from './release-core.ts';
import { Simulator } from '../../src/sim/world.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { seededStock } from '../../src/sim/presets.ts';
const base=releaseConfig(24);
const target=39;
const sample=new Simulator(base);
const neighbors=[...sample.map.neighbors(target)].filter(c=>!sample.map.isService(c));
assert.ok(neighbors.length>=2);
const storageCells=[...new Set([...base.storageCells,target,...neighbors])];
const stockCells=[...new Set([target,...neighbors,...seededStock(base.storageCells,7,.85).map(r=>r.cell)])].slice(0,636);
const initialPallets=stockCells.map((cell,i)=>({cell,product:i===0?0:1+(i-1)%7,remaining:12}));
// Optional six-buffer control uses the six physical spare slots
// nearest to the trapped pallet. The same floor and stock remain unchanged.
const broad = !process.argv.includes('--six-buffers');
const distance = (cell: number) => Math.abs(cell % base.width - target % base.width)
  + Math.abs(Math.floor(cell / base.width) - Math.floor(target / base.width));
const nearestSpare = storageCells.filter(cell => !stockCells.includes(cell))
  .sort((a, b) => distance(a) - distance(b) || a - b).slice(0, 6);
const declared = broad ? storageCells : [...stockCells, ...nearestSpare];
const robotStarts=[...new Set([neighbors[0],...base.robotStarts])].slice(0,24);
const sim=new Simulator({...base,robotStarts,storageCells:declared,initialPallets,denseStorage:true,clearingPolicy:'auto',seed:7,
  inputTrace:[{tick:0,lines:[{code:'A',quantity:1}]}]}, {debug:true});
const route=()=>sim.loadedDistancesFrom(target,new Set(sim.config.stationCells))[sim.config.stationCells[0]];
assert.equal(route(),-1);
const mover=new ReleaseMover();
let opened:null|number=null;
for(let tick=0;tick<400 && !sim.stats.ordersShipped;tick++){
 sim.beforeMovement();sim.afterMovement(mover.step(sim));
 if(opened===null && route()>=0)opened=tick;
 if(sim.journal.firstError)break;
}
const events=sim.journal.summary().filter(e=>e.kind.startsWith('dense.')||e.kind==='box.shipped');
console.log(JSON.stringify({map:[sim.map.width,sim.map.height],target,neighbors,pallets:sim.pallets.length,robots:sim.robots.length,
  declared:sim.locations.length,opened,ticks:sim.tick,shipped:sim.stats.ordersShipped,clearance:sim.snapshot().denseClearing,
  events,firstError:sim.journal.firstError,problems:checkInvariants(sim)},null,2));
assert.equal(sim.pallets.length, 636);
assert.equal(sim.robots.length, 24);
assert.equal(sim.stats.ordersShipped, 1, 'boxed A order did not ship within 400 ticks');
assert.ok(opened !== null && sim.stats.denseMovesDone >= 1, 'clearance did not physically open the route');
assert.ok(events.some(event => event.kind === 'dense.cleared'), 'no completed clearance event');
assert.equal(sim.relocations.size, 0);
assert.equal(sim.journal.firstError, null);
assert.deepEqual(checkInvariants(sim), []);

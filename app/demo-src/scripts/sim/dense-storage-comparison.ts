import assert from 'node:assert/strict';
import { Simulator } from '../../src/sim/world.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import { warehouseConfig } from '../../src/sim/scenario.ts';
import { createWarehouseMap } from '../../src/sim/layout.ts';
import { planDenseClearance } from '../../src/sim/dense-planning.ts';
import { ReleaseMover } from './release-core.ts';

const w=15,h=9, horizon=180, tail=400, seed=7;
const at=(x:number,y:number)=>y*w+x, point=(c:number)=>({x:c%w,y:Math.floor(c/w)});
const a=at(2,3), blockers=[at(5,4),at(9,4)], bays=[at(5,3),at(9,3)];
const common=[a,...[1,2,3,7,10,6,8].map(x=>at(x,5))];
const service=[at(13,3),at(12,3),at(12,5),at(13,5)];
const floor=new Set([...common,...bays,...service,...Array.from({length:13},(_,i)=>at(i+1,4))]);
const walls=new Set(Array.from({length:w*h},(_,i)=>i).filter(c=>!floor.has(c)));
const trace=[0,9,19,33,50,69,83,101].map((tick,i)=>({tick,lines:[{code:'A',quantity:1+(seed+i*7)%3}]}));
const usableFloor=floor.size-service.length;
type Policy='strict'|'serial'|'parallel'|'auto';
function config(policy:Policy,noBays=false,extra=false) {
  const denseStorage=policy!=='strict';
  const slots=[...(noBays ? common.slice(0,6) : common),...(denseStorage?blockers:[]),...(noBays?[]:bays)];
  const stock=[a,...(denseStorage?blockers:bays),...common.slice(1,extra?(denseStorage?8:7):6)];
  return warehouseConfig({width:w,height:h,storageLocations:slots.map(point),
    stations:[point(service[0])],reloadStations:[point(service[1])],repairStation:point(service[2]),towDepot:point(service[3])},
    [...blockers,at(10,5)],{walls,denseStorage,clearingPolicy:denseStorage?policy:'auto',orderRate:0,seed,pickTicks:3,
      storagePolicy:'original',inputTrace:trace,initialPallets:stock.map((cell,i)=>({cell,product:i%8,remaining:12}))});
}
function run(policy:Policy,noBays=false) {
  const sim=new Simulator(config(policy,noBays),{debug:true}), mover=new ReleaseMover();
  const stock=sim.inventoryByProduct().map(r=>r.initial);
  const path=()=>sim.loadedDistancesFrom(a,new Set(sim.config.stationCells))[service[0]];
  const initialRoute=path();
  let open:null|number=null, firstShipping:null|number=null, allShipped:null|number=null;
  let peakCarrying=0, peakMoving=0, loadedMoves=0, emptyMoves=0, fixed:unknown;
  for(let i=0;i<tail;i++){
    sim.beforeMovement();
    const next=mover.step(sim);
    const reloc=sim.robots.filter(r=>(r.relocationId??-1)>=0);
    const carrying=reloc.filter(r=>r.palletId>=0);
    const moving=carrying.filter(r=>next[r.id]!==r.cell).length;
    peakMoving=Math.max(peakMoving,moving);peakCarrying=Math.max(peakCarrying,carrying.length);
    loadedMoves+=moving;emptyMoves+=reloc.filter(r=>r.palletId<0&&next[r.id]!==r.cell).length;
    sim.afterMovement(next);
    assert.equal(sim.journal.firstError,null,JSON.stringify(sim.journal.firstErrorContext));
    if(open===null&&path()>=0)open=i;
    if(firstShipping===null&&sim.stats.ordersShipped)firstShipping=i;
    if(allShipped===null&&sim.stats.ordersShipped===trace.length)allShipped=i;
    if(sim.tick===horizon)fixed={shipped:sim.stats.ordersShipped,created:sim.stats.ordersCreated,
      unshipped:sim.measurements.report().unshipped,meanShippingTicks:sim.measurements.report().total.meanShippingTicks,
      loadedMoves,emptyMoves,relocationsDone:sim.stats.denseMovesDone};
  }
  assert.deepEqual(checkInvariants(sim),[]);
  const event = (kind: string) => sim.journal.ordered().find(row => row.kind === kind)?.tick ?? null;
  return {policy,noBays,stock,slots:sim.locations.length,initialRoute,open,firstShipping,allShipped,
    firstRelocationDone: event('dense.relocation-done'), firstClearanceDone: event('dense.cleared'),
    peakMoving,peakCarrying,fixed,tail:{shipped:sim.stats.ordersShipped,loadedMoves,emptyMoves,unresolved:sim.stats.denseUnresolved,
      active:sim.relocations.size,latest:sim.snapshot().denseClearing, progress:sim.progress.current(sim), waits:sim.journal.ordered().filter(e=>e.kind.startsWith("dense.")||e.kind==="trip.created"||e.kind==="trip.wait").slice(0,32)},accepted:sim.exportInputTrace()};
}
function estimate(policy: 'serial' | 'parallel', noBays = false) {
  const cfg = config(policy, noBays);
  const map = createWarehouseMap(cfg);
  const parked = new Int32Array(map.size).fill(-1);
  cfg.initialPallets!.forEach(({ cell }, id) => { parked[cell] = id; });
  const robots=cfg.robotStarts.map((cell,id)=>({cell,id}));
  const solve=(candidates: typeof robots,maxWave:number)=>planDenseClearance({
    map, parked, storageCells:cfg.storageCells, blockedPalletIds:new Set([0]), unavailableDestinations:new Set(),
    robots:candidates, request:{kind:'pickup',palletCell:a,stationCell:service[0]},
    maxWave,grabTicks:cfg.grabTicks,parkTicks:cfg.parkTicks });
  const plans=policy==='serial' ? robots.map(robot=>solve([robot],1)) : [solve(robots,3)];
  const result=plans.filter(plan=>plan.status==='found'||plan.status==='clear').sort((a,b)=>a.ticks-b.ticks)[0]
    ?? plans.find(plan=>plan.status==='budget') ?? plans[0];
  return {policy,noBays,status:result.status,estimatedTicks:result.status==='found'?result.ticks:null,
    waves:result.waves.map(w=>w.length),capped:result.capped};
}
const estimates=[estimate('serial'),estimate('parallel'),estimate('parallel',true)];
const capacity=(['strict','parallel'] as const).map(policy=>{
  const cfg=config(policy,false,true);
  createWarehouseMap(cfg);
  return {policy,declared:cfg.storageCells.length,occupied:cfg.initialPallets!.length,
    declaredPerFloor:cfg.storageCells.length/usableFloor,occupiedPerFloor:cfg.initialPallets!.length/usableFloor};
});
if (process.argv.includes('--estimate-only')) {
  console.log(JSON.stringify({usableFloor,estimates,capacity},null,2));
  process.exit(0);
}
const rows=[run('strict'),run('serial'),run('parallel'),run('auto'),run('auto',true)];
for(const row of rows){assert.deepEqual(row.stock,rows[0].stock);assert.deepEqual(row.accepted,rows[0].accepted);}
assert.ok(rows[0].initialRoute>=0&&rows.slice(1).every(r=>r.initialRoute<0));
console.log(JSON.stringify({movement:'production WASM PIBT with BFS preferences',horizon,tail,seed,usableFloor,trace,estimates,
  rows:rows.map(({accepted:_,...row})=>row),capacity},null,2));

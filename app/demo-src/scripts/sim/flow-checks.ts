import assert from 'node:assert/strict';
import { generatedInputTrace } from '../../src/sim/arrivals.ts';
import { flowCandidates } from '../../src/sim/flow.ts';
import { DEFAULT_INBOUND } from '../../src/sim/inbound.ts';
import { checkInvariants } from '../../src/sim/invariants.ts';
import type { Order } from '../../src/sim/types.ts';
import { Simulator } from '../../src/sim/world.ts';
import { releaseConfig, ReleaseMover } from './release-core.ts';

const config = releaseConfig(100, { seed: 7, productCount: 32, orderRate: 350, demandPreset: 'uniform',
  inbound: DEFAULT_INBOUND, stageNextPallet: true, tripPolicy: 'adaptive', storagePolicy: 'nearest', orderStrategy: 'flow' });
const sim = new Simulator(config, { debug: true });
const mover = new ReleaseMover();
assert.ok(sim.flowDispatch);
assert.equal(new Simulator({ ...config, orderStrategy: 'fifo' }).flowDispatch, false);
assert.equal(new Simulator({ ...config, maxTripsPerStation: 2 }).flowDispatch, false);

// A costly but old feasible order may not be overtaken by an endless stream of cheap orders.
const queue: Order[] = Array.from({ length: config.productCount }, (_, product) => ({
  id: product, createdAt: 0, lines: [{ product, requested: 1, packed: 0, reserved: 0 }],
  state: 'queued', waitReason: 'noStation', stationId: -1, boxId: -1, assignedAt: -1, assembledAt: -1, shippedAt: -1, revision: 0,
}));
const station = sim.stations[0];
const ordered = queue.map(o => ({ o, score: flowCandidates(sim, station, [o])[0].cost! })).sort((a, b) => a.score - b.score);
const far = ordered[ordered.length - 1].o, near = ordered[0].o;
assert.equal(flowCandidates(sim, station, [far, near])[0].orderId, near.id);
assert.equal(flowCandidates(sim, station, [far, { ...near, createdAt: 120 }])[0].orderId, far.id);

const changeUntil = new Map<number, number>();
let multiple = 0, retargets = 0, prebooked = 0, handoffs = 0;
for (let i = 0; i < 360; i++) {
  const changing = sim.stations.filter(s => s.state === 'releasing' || s.state === 'changingBox');
  sim.beforeMovement();
  const counts = new Map<number, number>();
  const request = sim.movementRequest();
  for (const trip of sim.trips.values()) {
    if (trip.bufferLocationId !== undefined) {
      assert.equal(sim.locations[trip.bufferLocationId].bufferBy, trip.id);
      if (trip.visits.length > 1) retargets++;
      const depth = (counts.get(trip.stationId) ?? 0) + 1;
      counts.set(trip.stationId, depth);
      assert.ok(depth <= 2);
      if (depth === 2) multiple++;
    } else if (trip.stage === 'toStation' && sim.robots.some(r => r.cell === trip.goal && r.id !== trip.robotId)) {
      assert.notEqual(request.goals[trip.robotId], trip.goal);
      handoffs++;
    }
  }
  sim.afterMovement(mover.step(sim));
  assert.ok(!sim.journal.firstError, JSON.stringify(sim.journal.firstError));
  for (const s of changing) if (s.state === 'feedingBox' && s.countdown > config.boxFeedTicks) {
    prebooked++;
    changeUntil.set(s.id, i + s.countdown);
  }
  for (const s of sim.stations) {
    if (s.state === 'transferring') assert.ok(i >= (changeUntil.get(s.id) ?? 0), 'arm started before box feed');
  }
  if (i % 25 === 0) assert.deepEqual(checkInvariants(sim), []);
}
assert.deepEqual(sim.exportInputTrace(), generatedInputTrace(config, sim.tick));
assert.ok(multiple && retargets && handoffs && prebooked);
assert.ok(sim.stats.ordersShipped > 0);
sim.reset();
assert.ok(sim.locations.every(l => l.bufferBy === undefined && l.reservedBy < 0));
assert.deepEqual(checkInvariants(sim), []);

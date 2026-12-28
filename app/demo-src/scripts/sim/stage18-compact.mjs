/** Summarize exact raw stage-18 reports without uploading megabytes of duplicate state. */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';

const [controlPath, matchedPath, outputPath, browserPath] = process.argv.slice(2);
assert.ok(controlPath && matchedPath && outputPath, 'Usage: node stage18-compact.mjs controls.json matched.json output.json [browser.json]');
function load(path) {
  const data = readFileSync(path);
  return { parsed: JSON.parse(data), bytes: data.length, sha256: createHash('sha256').update(data).digest('hex') };
}
const controls = load(controlPath);
const matched = load(matchedPath);
const browser = browserPath ? load(browserPath) : null;
const { schema, compute, horizon, cutoff, robots, common, policies, park, initial, inputs, runs, complete, contrasts } = matched.parsed;
assert.equal(schema, 'demo-aamas/stage18-matched-v1');
assert.equal(controls.parsed.schema, 'demo-aamas/stage18-controls-v1');
assert.ok(complete && runs.length === policies.length * park.length * inputs.length, 'incomplete experiment');
const seeds = Object.keys(initial).map(Number);
const ccases = [];
function visit(node, path = '') {
  for (const [k, item] of Object.entries(node)) {
    const name = path + k;
    if (!Object.hasOwn(item, 'shipped')) { visit(item, name + '/'); continue; }
    ccases.push({
      case: name, seed: item.seed, policy: item.policy, parking: item.storagePolicy, inputSha256: item.originalInput,
      acceptedSha256: item.acceptedInput, initialStockSha256: item.initialStock, counts: item.counts,
      orders: item.shipped.map(o => [o.id, o.original, o.assembled, o.released, o.shipped]),
      tail: item.tails, error: item.error, p95: item.latency.shipping.p95, prefixHash: item.prefix.length
        ? createHash('sha256').update(item.prefix.join(':')).digest('hex') : null,
      milestones: item.timeline.filter(([, kind]) => ['station.visit', 'trip.retarget', 'trip.retarget-rejected', 'trip.plan', 'trip.grabbed'].includes(kind))
        .map(([tick, kind, event]) => [tick, kind, event.trip ?? null, event.pallet ?? null, event.orderId ?? event.order ?? null,
          event.stationId ?? event.station ?? null, event.robot ?? null, event.fromGoal ?? null, event.toGoal ?? null, event.reason ?? null]),
    });
  }
}
visit(controls.parsed.controls);
const data = {
  schema: 'demo-aamas/stage18-compact-v1',
  files: { controls: { bytes: controls.bytes, sha256: controls.sha256 }, matched: { bytes: matched.bytes, sha256: matched.sha256 },
    browser: browser && { bytes: browser.bytes, sha256: browser.sha256 } },
  benchmark: { compute, horizon, cutoff, robots, common, policies, parking: park, seeds,
    inputColumns: ['seed', 'profile', 'traceSha256', 'orders', 'localPairs', 'sameSkuPairs'],
    inputHashes: inputs.map(i => [i.seed, i.profile, i.sha256, i.trace.length, i.context.pairs, i.context.shared]),
    columns: ['seed', 'profile', 'tripPolicy', 'parking', 'ticks', 'arrivals', 'assembled', 'shipped', 'shipP95', 'shipMean',
      'unshipped', 'oldestPending', 'meanPendingAge', 'onBelt', 'tripsCreated', 'tripsDone', 'lifts', 'completedVisits',
      'retargetAccepted', 'retargetRejected', 'loadedCells', 'emptyCells', 'acceptedSha256', 'initialStockSha256',
      'initialLayoutSha256', 'error'],
    runs: runs.map(r => [r.seed, r.profile, r.policy, r.storagePolicy, r.tick, r.accepted, r.counts.assembled, r.counts.shipped,
      r.latency.shipping.p95, r.latency.shipping.mean, r.counts.unshipped, r.latency.unshippedAge.oldest, r.latency.unshippedAge.mean,
      r.counts.onBelt, r.counts.tripsCreated, r.counts.tripsDone, r.counts.lifts, r.counts.completedVisits, r.counts.redirects,
      r.counts.declined, r.movement.loaded, r.movement.empty, r.acceptedInput, r.initialStock, r.initialLayout, r.error]),
    pairedShipments: contrasts.map(c => ({ seed: c.seed, profile: c.profile, comparable: c.comparable,
      AtoBOriginal: c.plannedAtOriginal?.shipped, BtoCOriginal: c.adaptiveVsPlannedAtOriginal?.shipped,
      AtoBNearest: c.plannedAtNearest?.shipped, BtoCNearest: c.adaptiveVsPlannedAtNearest?.shipped,
      AOriginalToNearest: c.nearestAtSingle.shipped, COriginalToNearest: c.nearestAtAdaptive.shipped, interaction: c.interactionShipped })),
  },
  controls: { orderColumns: ['id','arrival','assembled','released','shipped'],
    milestoneColumns: ['tick','kind','trip','pallet','order','station','robot','oldGoal','newGoal','reason'], cases: ccases },
  browser: browser?.parsed ?? null,
};
writeFileSync(outputPath, JSON.stringify(data, null, 2) + '\n');

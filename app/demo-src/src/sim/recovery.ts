import type { Robot, Trip, Relocation } from './types.ts';
import type { Simulator } from './world.ts';

export const LIFT_TICKS = 3;
const REPAIR_TICKS = 8;

// Numeric values are shared with the Classic renderer's compact tow record.
export const Tow = { idle: 0, outbound: 1, carrying: 2, returning: 3, lifting: 4 } as const;
type TowState = typeof Tow[keyof typeof Tow];

function work(sim: Simulator, r: Robot): Trip | Relocation | undefined {
  return r.relocationId === undefined ? sim.trips.get(r.tripId) : sim.relocations.get(r.relocationId);
}

/** One recovery unit. Faults are committed between ticks, after any indivisible
 * operation. A trip owns the reservations, so replacing its executor is atomic. */
export class Recovery {
  readonly queue: number[] = [];
  private readonly requests = new Set<number>();
  private readonly repairs = new Map<number, number>();
  private readonly stranded = new Set<number>();
  state: TowState = Tow.idle;
  target = -1;
  cell: number;
  private lift = 0;
  private next = -1;

  constructor(depot: number) { this.cell = depot; }

  get active(): boolean {
    return !!(this.state || this.requests.size || this.queue.length || this.repairs.size || this.stranded.size);
  }

  /** Temporary floor obstacles do not occupy or release an inventory slot. */
  palletMask(parked: Uint8Array): Uint8Array {
    if (!this.stranded.size) return parked;
    const mask = parked.slice();
    for (const cell of this.stranded) mask[cell] = 1;
    return mask;
  }

  request(sim: Simulator, id: number): boolean {
    if (!Number.isInteger(id) || !sim.robots[id] || sim.robots[id].recovery || this.requests.has(id)) return false;
    this.requests.add(id);
    return true;
  }

  prepare(sim: Simulator): void {
    let newFault = false;
    for (const id of this.requests) {
      const robot = sim.robots[id];
      const task = work(sim, robot);
      if (task && ['service', 'grab', 'park', 'reload'].includes(task.stage)) {
        if (!robot.failurePending) { robot.failurePending = true; sim.markRobot(id); }
        continue;
      }
      this.requests.delete(id);
      newFault = true;
      delete robot.failurePending;
      delete robot.replacementId;
      delete robot.pickupTicks;
      if (task?.stage === 'holding') {
        task.stage = 'toPallet';
        sim.markTrip(task.id);
      }
      if (robot.palletId >= 0) {
        const pallet = sim.pallets[robot.palletId];
        pallet.state = 'stranded';
        pallet.cell = robot.cell;
        this.stranded.add(robot.cell);
        pallet.carrier = -1;
        robot.palletId = -1;
        sim.markPallet(pallet.id);
      }
      robot.recovery = 'waiting';
      robot.state = 'dwell';
      robot.pinned = true;
      robot.goal = robot.cell;
      this.queue.push(id);
      sim.markRobot(id);
      sim.journal.add(sim.tick, 'robot.failed', 'Robot ' + id + ' waiting for tow', 'warn',
        { robot: id, cell: robot.cell, trip: robot.tripId });
    }

    // Give interrupted trips first choice of free robots, even during a dense clearing wave.
    for (const r of sim.robots) {
      if (!r.recovery) continue;
      const task = work(sim, r);
      if (task) this.handoff(sim, r, task);
    }
    for (const [id, until] of this.repairs) {
      const robot = sim.robots[id];
      if (sim.tick < until || this.cell === robot.cell) continue;
      this.repairs.delete(id);
      delete robot.recovery;
      delete robot.replacementId;
      const task = work(sim, robot);
      // No substitute was available (e.g. a one-robot run). Resume the outstanding work.
      robot.state = task ? 'moving' : 'idle';
      robot.pinned = false;
      robot.goal = task ? sim.pallets[task.palletId].cell : robot.cell;
      sim.markRobot(id);
      sim.journal.add(sim.tick, 'robot.repaired', 'Robot ' + id + ' returned to service', 'info', { robot: id });
    }
    if (this.queue.length) this.dispatchTow(sim, newFault);
  }

  private dispatchTow(sim: Simulator, newFault: boolean): void {
    const doorway = sim.map.serviceApproaches.get(sim.config.repairCell);
    if (newFault && (this.state === Tow.carrying || this.state === Tow.lifting)
        && this.queue.some(id => sim.robots[id].cell === doorway)) {
      // The repair entrance closed after pickup. Set down the passenger here,
      // clear the entrance, then return to this exact cell for the passenger.
      const passenger = sim.robots[this.target];
      passenger.recovery = 'waiting';
      sim.markRobot(passenger.id);
      this.state = Tow.outbound;
      sim.journal.add(sim.tick, 'tow.interrupted', 'Clearing blocked repair entrance', 'warn',
        { robot: passenger.id, cell: passenger.cell });
    }
    if (this.state === Tow.idle || this.state === Tow.returning || (newFault && this.state === Tow.outbound)) {
      if (this.target >= 0) this.queue.unshift(this.target);
      // FIFO unless another failure blocks the only doorway to the first casualty.
      let index = 0;
      if (this.queue.length > 1) {
        const blocked = new Set(this.queue.map(id => sim.robots[id].cell));
        const reach = sim.map.bfs([this.cell], cell => !blocked.has(cell) && !sim.map.isService(cell));
        const accessible = (id: number) => sim.map.neighbors(sim.robots[id].cell).some(cell => reach[cell] >= 0);
        const blocking = this.queue.findIndex(id => sim.robots[id].cell === doorway && accessible(id));
        const first = blocking >= 0 ? blocking : this.queue.findIndex(accessible);
        if (first >= 0) index = first;
      }
      this.target = this.queue.splice(index, 1)[0];
      this.state = Tow.outbound;
    }
  }

  private handoff(sim: Simulator, failed: Robot, task: Trip | Relocation): void {
    const pickup = sim.pallets[task.palletId].cell;
    const distances = sim.emptyDistancesFrom(pickup);
    let best: Robot | undefined;
    let cost = Infinity;
    for (const r of sim.robots) {
      if (r.recovery || r.failurePending || r.pinned || r.state !== 'idle' || r.tripId >= 0
        || r.relocationId !== undefined || !sim.operations.robot(r.id)) continue;
      let distance = distances[r.cell];
      if (sim.map.isService(r.cell)) {
        distance = Infinity;
        for (const cell of sim.map.neighbors(r.cell)) if (distances[cell] >= 0) distance = Math.min(distance, distances[cell] + 1);
      }
      if (distance >= 0 && distance < cost) { best = r; cost = distance; }
    }
    if (!best) return;
    task.robotId = best.id;
    if ('visits' in task) {
      task.reassignedFrom = failed.id;
      best.tripId = task.id;
      failed.tripId = -1;
      sim.markTrip(task.id);
    } else {
      best.relocationId = task.id;
      delete failed.relocationId;
    }
    failed.replacementId = best.id;
    best.goal = pickup;
    best.state = 'moving';
    sim.markRobot(failed.id);
    sim.markRobot(best.id);
    sim.journal.add(sim.tick, 'robot.handoff', 'Robot ' + best.id + ' takes over from robot ' + failed.id, 'info',
      { robot: best.id, previous: failed.id, pallet: task.palletId, trip: best.tripId, cell: pickup });
  }

  /** Drop sites are temporary obstacles, not inventory slots or new parking leases. */
  pickupLoads(sim: Simulator): void {
    if (!this.stranded.size) return;
    for (const robot of sim.robots) {
      if (robot.recovery || robot.palletId >= 0 || robot.cell !== robot.goal) continue;
      const task = work(sim, robot);
      if (!task) continue;
      const pallet = sim.pallets[task.palletId];
      if (pallet.state !== 'stranded' || pallet.cell !== robot.cell) continue;
      if (robot.pickupTicks === undefined) {
        robot.pickupTicks = sim.config.grabTicks;
        robot.pinned = true;
        robot.state = 'dwell';
        sim.markRobot(robot.id);
      }
    }
  }

  advancePickups(sim: Simulator): void {
    if (!this.stranded.size) return;
    for (const r of sim.robots) {
      if (r.pickupTicks === undefined || r.recovery) continue;
      sim.markRobot(r.id);
      if (--r.pickupTicks > 0) continue;
      const task = work(sim, r)!;
      const pallet = sim.pallets[task.palletId];
      if (pallet.cell !== r.cell || pallet.state !== 'stranded') throw new Error('Lost interrupted pallet');
      delete r.pickupTicks;
      this.stranded.delete(r.cell);
      pallet.state = task.stage === 'toReload' ? 'reloading' : 'carried';
      pallet.cell = -1;
      pallet.carrier = r.id;
      r.palletId = pallet.id;
      r.goal = task.goal;
      r.state = 'moving';
      r.pinned = false;
      sim.markPallet(pallet.id);
      sim.measurements.palletLift();
      sim.journal.add(sim.tick, 'robot.reclaimed', 'Robot ' + r.id + ' recovered pallet ' + pallet.id, 'info',
        { robot: r.id, trip: r.tripId, pallet: pallet.id });
    }
  }

  plan(sim: Simulator) {
    const sharing = this.state === Tow.carrying || this.state === Tow.lifting;
    const goal = this.state === Tow.outbound ? sim.robots[this.target].cell
      : this.state === Tow.carrying ? sim.config.repairCell
      : this.state === Tow.returning ? sim.config.towDepot : this.cell;
    // Moving away after depositing a robot is the other legal shared cell.
    const unloading = this.state === Tow.returning || this.state === Tow.outbound;
    const deposited = unloading ? sim.robots.find(r => r.recovery && r.cell === this.cell)?.id : undefined;
    return { goal, pickup: this.state === Tow.outbound ? this.target : -1,
      shared: sharing ? this.target : deposited ?? -1, carrying: Number(sharing) };
  }

  acceptPlan(next: number): void { this.next = next; }

  advance(sim: Simulator): void {
    if (this.next < 0) return;
    this.cell = this.next;
    this.next = -1;
    const robot = sim.robots[this.target];
    switch (this.state) {
      case Tow.outbound:
        if (this.cell === robot.cell) { this.state = Tow.lifting; this.lift = LIFT_TICKS; }
        break;
      case Tow.lifting:
        if (--this.lift === 0) {
          robot.recovery = 'towed';
          this.state = Tow.carrying;
          sim.markRobot(robot.id);
        }
        break;
      case Tow.carrying:
        robot.cell = robot.goal = this.cell;
        sim.markRobot(robot.id);
        if (this.cell === sim.config.repairCell) {
          robot.recovery = 'repair';
          this.repairs.set(robot.id, sim.tick + 1 + REPAIR_TICKS);
          this.target = -1;
          this.state = Tow.returning;
        }
        break;
      case Tow.returning:
        if (this.cell === sim.config.towDepot) this.state = Tow.idle;
        break;
    }
  }
}

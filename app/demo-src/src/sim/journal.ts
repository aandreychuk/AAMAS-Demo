import type { JournalEvent, LogLevel } from './types.ts';

const MILESTONES = new Set(['order.created', 'order.assigned', 'trip.created', 'trip.plan', 'trip.retarget', 'trip.parking', 'box.closed', 'box.released', 'box.shipped',
  'robot.failed', 'robot.repaired', 'robot.handoff', 'robot.reclaimed', 'tow.interrupted',
  'supply.ordered', 'supply.reserved', 'supply.arrived',
  'dense.blocked', 'dense.plan', 'dense.relocation-start', 'dense.relocation-grabbed', 'dense.relocation-done', 'dense.unresolved', 'dense.cleared',
  'movement.yield', 'progress.movement-delay', 'progress.assignment-error', 'progress.no-work']);

/** Opt-in chronological trace; the first error survives wrap even when tracing is off. */
export class Journal {
  readonly events: JournalEvent[] = [];
  readonly capacity: number;
  readonly trace: boolean;
  firstError: JournalEvent | null = null;
  firstErrorContext: JournalEvent[] = [];
  errorCount = 0;
  private seq = 0;
  private recent: JournalEvent[] = [];
  private summarySeq = 0;

  constructor(capacity = 2000, trace = true) {
    if (!Number.isSafeInteger(capacity) || capacity < 1) throw new RangeError('Invalid journal capacity');
    this.capacity = capacity;
    this.trace = trace;
  }

  clear(): void {
    this.events.length = 0;
    this.seq = 0;
    this.firstError = null;
    this.firstErrorContext = [];
    this.errorCount = 0;
    this.recent.length = 0;
    this.summarySeq = 0;
  }

  add(tick: number, kind: string, message: string, level: LogLevel = 'info',
    data?: Record<string, string | number | boolean>): void {
    const milestone = MILESTONES.has(kind) || level === 'error';
    if (!milestone && !this.trace) return;
    const event: JournalEvent = { tick, seq: this.seq, kind, level, message, data };
    if (milestone) {
      this.recent.push({ ...event, seq: this.summarySeq++ });
      if (this.recent.length > 48) this.recent.shift();
    }
    if (!this.trace && level !== 'error') return;
    if (level === 'error') {
      this.errorCount++;
      if (!this.firstError) {
        this.firstError = event;
        this.firstErrorContext = [...this.since(this.seq - 5), event];
      }
    }
    this.events[this.seq++ % this.capacity] = event;
  }

  summary(): JournalEvent[] { return this.recent.slice(); }

  ordered(): JournalEvent[] {
    return this.since(0);
  }

  since(seq: number): JournalEvent[] {
    const result: JournalEvent[] = [];
    for (let i = Math.max(seq, this.seq - this.events.length); i < this.seq; i++) {
      result.push(this.events[i % this.capacity]);
    }
    return result;
  }
}

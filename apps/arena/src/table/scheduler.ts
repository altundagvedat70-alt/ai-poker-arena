/** Time and timers for a table, injectable so tests can run hours of play instantly. */
export interface Scheduler {
  now(): number;
  setTimeout(fn: () => void, ms: number): TimerHandle;
  clearTimeout(handle: TimerHandle): void;
}

export type TimerHandle = { readonly id: number };

export class RealScheduler implements Scheduler {
  private next = 1;
  private readonly timers = new Map<number, NodeJS.Timeout>();

  now(): number {
    return Date.now();
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.next++;
    this.timers.set(
      id,
      setTimeout(() => {
        this.timers.delete(id);
        fn();
      }, ms),
    );
    return { id };
  }

  clearTimeout(handle: TimerHandle): void {
    const timer = this.timers.get(handle.id);
    if (timer) clearTimeout(timer);
    this.timers.delete(handle.id);
  }
}

/** Deterministic scheduler: time moves only when `advance` is called. */
export class FakeScheduler implements Scheduler {
  private time: number;
  private next = 1;
  private timers: { id: number; at: number; fn: () => void }[] = [];

  constructor(start = 1_700_000_000_000) {
    this.time = start;
  }

  now(): number {
    return this.time;
  }

  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.next++;
    this.timers.push({ id, at: this.time + Math.max(0, ms), fn });
    return { id };
  }

  clearTimeout(handle: TimerHandle): void {
    this.timers = this.timers.filter((t) => t.id !== handle.id);
  }

  get pending(): number {
    return this.timers.length;
  }

  /** Run every timer due within `ms`, in time order, including timers they schedule. */
  advance(ms: number): void {
    const until = this.time + ms;
    for (;;) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      const due = this.timers[0];
      if (!due || due.at > until) break;
      this.timers.shift();
      this.time = due.at;
      due.fn();
    }
    this.time = until;
  }

  /** Run timers until none are left or `maxMs` of simulated time has passed. */
  runUntilIdle(maxMs = 24 * 3600_000): void {
    const stop = this.time + maxMs;
    while (this.timers.length > 0 && this.time < stop) {
      this.timers.sort((a, b) => a.at - b.at || a.id - b.id);
      this.advance(Math.max(0, this.timers[0]!.at - this.time));
    }
  }
}

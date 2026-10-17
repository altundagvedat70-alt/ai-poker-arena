import type { PublicEvent, SpectatorView } from "@arena/protocol";

/*
 * AnimationQueue (UI-UX-DIRECTION.md §3): serializes the visual transitions
 * of the event stream. Each cue is one public event plus the server view
 * after it. The cue plays (cards and chips fly), then its view is committed,
 * so what the table shows always equals a state the server actually sent.
 *
 * When events arrive faster than they can be animated (a backlog after a
 * reconnect, a hidden tab, or "Watch Live" catching up), the queue
 * fast-forwards: it commits views without playing them.
 */

export interface Cue {
  seq: number;
  event: PublicEvent;
  /** The server's view after this event's transition; null on the earlier events of a transition. */
  view: SpectatorView | null;
  /** The view committed before it (flight origins: bet lines, pot). */
  before: SpectatorView | null;
  /** When it was received (client clock). */
  at: number;
}

export function cueDuration(event: PublicEvent, reducedMotion: boolean): number {
  if (reducedMotion) return 0;
  switch (event.type) {
    case "HandStarted":
      return 650;
    case "BlindsPosted":
      return 320;
    case "ActionTaken":
      return event.action === "fold" ? 360 : event.action === "check" ? 260 : 340;
    case "UncalledBetReturned":
      return 300;
    case "StreetDealt":
      return event.street === "flop" ? 650 : 480;
    case "Showdown":
      return 900;
    case "HandEnded":
      return 700;
    default:
      return 0;
  }
}

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>) };

export interface QueueOptions {
  /** A cue starts playing: render its flight (duration 0 means instant). */
  onPlay(cue: Cue, durationMs: number): void;
  /** A cue finished: `view` (when not null) becomes the displayed state. */
  onCommit(view: SpectatorView | null, cue: Cue | null): void;
  /** More queued cues than this and the queue catches up instantly. */
  maxBacklog?: number;
  /** A cue received longer ago than this is committed without animating, so the table stays near live. */
  maxLagMs?: number;
  now?: () => number;
  reducedMotion?: () => boolean;
  /** True while the page is hidden: commit without animating. */
  hidden?: () => boolean;
  timers?: Timers;
}

export class AnimationQueue {
  private readonly queue: Cue[] = [];
  private playing: Cue | null = null;
  private timer: unknown = null;
  private committed: SpectatorView | null = null;
  readonly stats = { played: 0, skipped: 0, committed: 0 };

  constructor(private readonly o: QueueOptions) {}

  get displayed(): SpectatorView | null {
    return this.committed;
  }

  get backlog(): number {
    return this.queue.length + (this.playing ? 1 : 0);
  }

  /** Replace everything with a server snapshot (connect, resync). */
  reset(view: SpectatorView | null): void {
    this.cancel();
    this.queue.length = 0;
    this.committed = view;
    if (view) this.o.onCommit(view, null);
  }

  push(event: PublicEvent, view: SpectatorView | null, seq: number): void {
    this.queue.push({ seq, event, view, before: null, at: (this.o.now ?? Date.now)() });
    if (!this.playing) this.next();
  }

  /** Commit everything queued now (Watch Live: jump to the live edge). */
  fastForward(): void {
    this.cancel();
    const last = [...this.queue].reverse().find((c) => c.view !== null) ?? null;
    this.stats.skipped += this.queue.length;
    this.queue.length = 0;
    if (last) this.commit(last);
  }

  dispose(): void {
    this.cancel();
    this.queue.length = 0;
  }

  private cancel(): void {
    if (this.timer !== null) (this.o.timers ?? realTimers).clear(this.timer);
    this.timer = null;
    if (this.playing) {
      // Whatever was mid-flight lands at once.
      const cue = this.playing;
      this.playing = null;
      this.commit(cue);
    }
  }

  private next(): void {
    const cue = this.queue.shift();
    if (!cue) return;
    const lagging = (this.o.now ?? Date.now)() - cue.at > (this.o.maxLagMs ?? 2_500);
    const catchUp = lagging || this.queue.length >= (this.o.maxBacklog ?? 8) || (this.o.hidden?.() ?? false);
    const duration = catchUp ? 0 : cueDuration(cue.event, this.o.reducedMotion?.() ?? false);
    cue.before = this.committed;
    if (duration === 0) {
      if (catchUp) this.stats.skipped++;
      this.commit(cue);
      this.next();
      return;
    }
    this.playing = cue;
    this.stats.played++;
    this.o.onPlay(cue, duration);
    this.timer = (this.o.timers ?? realTimers).set(() => {
      this.timer = null;
      this.playing = null;
      this.commit(cue);
      this.next();
    }, duration);
  }

  /** Commit the cue's view; a cue without one (mid-transition) leaves the display unchanged. */
  private commit(cue: Cue): void {
    if (!cue.view) {
      this.o.onCommit(null, cue);
      return;
    }
    this.committed = cue.view;
    this.stats.committed++;
    this.o.onCommit(cue.view, cue);
  }
}

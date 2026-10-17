import { randomBytes } from "node:crypto";
import {
  LIVE_PROTOCOL_VERSION,
  ServerMessageSchema,
  type DecisionSummary,
  type HandResult,
  type LiveStatus,
  type RunInfo,
  type SequencedMessage,
  type ServerMessage,
  type SpectatorView,
} from "@arena/protocol";

/*
 * Spectator fan-out. Each table event is projected once (by the session) and
 * serialized once here, then sent to every spectator connection. Every
 * message passes the strict live-protocol schema first, and the parsed value
 * is what is serialized, so nothing outside the allow-list reaches a browser.
 *
 * Messages carry a sequence number. A reconnecting client sends the last one
 * it applied: if the ring buffer still holds everything after it, those
 * messages are replayed in order; otherwise it gets a fresh snapshot.
 */

/** What the hub needs from a spectator connection (a `ws` WebSocket fits). */
export interface SpectatorSocket {
  send(data: string): void;
  readonly bufferedAmount: number;
  readonly readyState: number;
}

export interface SnapshotSource {
  run(): RunInfo | null;
  view(): SpectatorView | null;
  status(): LiveStatus | null;
}

const OPEN = 1;
/** Beyond this much unsent data a connection skips deltas and resyncs with a snapshot. */
const BACKPRESSURE_BYTES = 1_000_000;
const RING_SIZE = 4_000;
const RECENT_HANDS = 30;
const RECENT_DECISIONS = 60;

type Unsequenced = SequencedMessage extends infer M ? (M extends { seq: number } ? Omit<M, "seq"> : never) : never;

export class SpectatorHub {
  /** Identifies this server process; sequence numbers are comparable only within it. */
  readonly epoch = randomBytes(6).toString("hex");
  private seq = 0;
  private readonly ring: { seq: number; json: string }[] = [];
  private readonly clients = new Map<SpectatorSocket, { needsSnapshot: boolean }>();
  private readonly recentHands: HandResult[] = [];
  private readonly recentDecisions: DecisionSummary[] = [];
  private readonly taps: ((message: ServerMessage) => void)[] = [];
  rejected = 0;

  constructor(private readonly source: SnapshotSource) {}

  get lastSeq(): number {
    return this.seq;
  }

  get connections(): number {
    return this.clients.size;
  }

  /** Observe every outbound message after validation (tests and audits). */
  tap(fn: (message: ServerMessage) => void): void {
    this.taps.push(fn);
  }

  /** Forget the previous run's results when a new run starts. */
  resetRunHistory(): void {
    this.recentHands.length = 0;
    this.recentDecisions.length = 0;
  }

  publish(message: Unsequenced): void {
    const parsed = this.validate({ ...message, seq: this.seq + 1 } as ServerMessage) as SequencedMessage | null;
    if (!parsed) return;
    this.seq++;
    if (parsed.type === "hand_result") this.remember(this.recentHands, parsed.result, RECENT_HANDS);
    if (parsed.type === "decision") this.remember(this.recentDecisions, parsed.decision, RECENT_DECISIONS);
    const json = JSON.stringify(parsed);
    this.ring.push({ seq: parsed.seq, json });
    if (this.ring.length > RING_SIZE) this.ring.splice(0, this.ring.length - RING_SIZE);
    for (const [socket, state] of this.clients) {
      if (socket.readyState !== OPEN) continue;
      if (state.needsSnapshot) {
        // Behind on a slow connection: wait until it drains, then resync in one message.
        if (socket.bufferedAmount < BACKPRESSURE_BYTES / 4) this.sendSnapshot(socket);
        continue;
      }
      if (socket.bufferedAmount > BACKPRESSURE_BYTES) {
        state.needsSnapshot = true;
        continue;
      }
      socket.send(json);
    }
  }

  /** A new connection: greet it; the client then asks to resume or for a snapshot. */
  attach(socket: SpectatorSocket): void {
    this.clients.set(socket, { needsSnapshot: false });
    const hello = this.validate({ type: "hello", protocol: LIVE_PROTOCOL_VERSION, epoch: this.epoch, serverTime: Date.now() });
    if (hello) socket.send(JSON.stringify(hello));
  }

  detach(socket: SpectatorSocket): void {
    this.clients.delete(socket);
  }

  resume(socket: SpectatorSocket, epoch: string | null, lastSeq: number | null): "replayed" | "snapshot" {
    const first = this.ring[0]?.seq ?? this.seq + 1;
    const replayable = epoch === this.epoch && lastSeq !== null && lastSeq <= this.seq && lastSeq >= first - 1;
    if (!replayable) {
      this.sendSnapshot(socket);
      return "snapshot";
    }
    for (const m of this.ring) if (m.seq > lastSeq) socket.send(m.json);
    return "replayed";
  }

  sendSnapshot(socket: SpectatorSocket): void {
    const state = this.clients.get(socket);
    if (state) state.needsSnapshot = false;
    const snapshot = this.validate({
      type: "snapshot",
      seq: this.seq,
      run: this.source.run(),
      view: this.source.view(),
      status: this.source.status(),
      recentHands: [...this.recentHands],
      recentDecisions: [...this.recentDecisions],
    });
    if (snapshot) socket.send(JSON.stringify(snapshot));
  }

  private validate(message: ServerMessage): ServerMessage | null {
    const result = ServerMessageSchema.safeParse(message);
    if (!result.success) {
      // Never send what the allow-list does not describe. Count it so tests and operators see it.
      this.rejected++;
      console.error(`spectator message rejected by schema (${message.type}): ${result.error.issues[0]?.message ?? "invalid"}`);
      return null;
    }
    for (const fn of this.taps) fn(result.data);
    return result.data;
  }

  private remember<T>(list: T[], item: T, max: number): void {
    list.push(item);
    if (list.length > max) list.splice(0, list.length - max);
  }
}

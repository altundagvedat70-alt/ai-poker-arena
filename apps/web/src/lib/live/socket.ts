import { ServerMessageSchema, type ClientMessage, type ServerMessage } from "@arena/protocol";
import type { Connection } from "./reducer";

/*
 * ArenaSocket: one spectator WebSocket per tab, resumable.
 *
 * Every inbound message is validated against the live protocol. Messages
 * are applied strictly in sequence: duplicates are dropped, and a gap makes
 * the socket ask the server to resume from the last applied message (the
 * server replays or sends a snapshot). After a disconnect it reconnects with
 * backoff and resumes the same way, so the page resynchronizes on its own.
 */

export interface SocketHandlers {
  onMessage(message: ServerMessage): void;
  onConnection(connection: Connection): void;
  /**
   * Player sign-in (optional): returns a fresh single-use ticket from this
   * app's server, or null to watch anonymously. Called on every connection,
   * so a reconnect re-authenticates.
   */
  ticket?: () => Promise<string | null>;
}

/** Minimal WebSocket surface, so tests can supply a fake. */
export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
}

export class ArenaSocket {
  private socket: SocketLike | null = null;
  private epoch: string | null = null;
  private lastSeq: number | null = null;
  private attempts = 0;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private stopped = true;
  private resyncing = false;
  readonly stats = { applied: 0, duplicates: 0, gaps: 0, invalid: 0, reconnects: 0 };

  constructor(
    private readonly url: string,
    private readonly handlers: SocketHandlers,
    private readonly create: (url: string) => SocketLike = (u) => new WebSocket(u) as unknown as SocketLike,
  ) {}

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.socket?.close();
    this.socket = null;
    this.handlers.onConnection("offline");
  }

  /** Send a player command on the open connection. Returns false when not connected. */
  send(command: ClientMessage): boolean {
    if (!this.socket || this.socket.readyState !== 1) return false;
    this.socket.send(JSON.stringify(command));
    return true;
  }

  /** Drop and re-open the connection (after signing in or out, to re-authenticate). */
  reconnect(): void {
    const old = this.socket;
    this.socket = null;
    old?.close();
    if (!this.stopped) this.connect();
  }

  /** Reconnect now if disconnected (Watch Live); otherwise no-op. */
  reconnectNow(): void {
    if (this.stopped) {
      this.start();
      return;
    }
    if (this.socket && this.socket.readyState <= 1) return;
    if (this.retry) clearTimeout(this.retry);
    this.retry = null;
    this.attempts = 0;
    this.connect();
  }

  private connect(): void {
    this.handlers.onConnection(this.attempts === 0 && this.lastSeq === null ? "connecting" : "reconnecting");
    let socket: SocketLike;
    try {
      socket = this.create(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.socket = socket;
    socket.onopen = () => {
      this.attempts = 0;
      this.resyncing = false;
      const resume = () => socket.send(JSON.stringify({ type: "resume", epoch: this.epoch, lastSeq: this.lastSeq }));
      if (!this.handlers.ticket) return resume();
      // Authenticate first (when signed in), then resume the spectator stream.
      this.handlers
        .ticket()
        .catch(() => null)
        .then((ticket) => {
          if (this.socket !== socket || socket.readyState !== 1) return;
          if (ticket) socket.send(JSON.stringify({ type: "auth", ticket }));
          resume();
        });
    };
    socket.onmessage = (ev) => this.receive(ev.data);
    // Some WebSocket implementations (Node's) fire only `error`, never `close`, when a
    // connection is refused: treat an error before the socket opens as a failed attempt.
    socket.onerror = () => {
      if (this.socket !== socket || socket.readyState === 1) return;
      this.socket = null;
      try {
        socket.close();
      } catch {
        // already closed
      }
      if (!this.stopped) this.scheduleReconnect();
    };
    socket.onclose = () => {
      if (this.socket !== socket) return;
      this.socket = null;
      if (!this.stopped) this.scheduleReconnect();
    };
  }

  private scheduleReconnect(): void {
    this.handlers.onConnection("reconnecting");
    this.stats.reconnects++;
    const delay = Math.min(8_000, 400 * 2 ** this.attempts) * (0.75 + Math.random() * 0.5);
    this.attempts++;
    this.retry = setTimeout(() => {
      this.retry = null;
      if (!this.stopped) this.connect();
    }, delay);
  }

  private receive(data: unknown): void {
    let message: ServerMessage;
    try {
      const parsed = ServerMessageSchema.safeParse(JSON.parse(String(data)));
      if (!parsed.success) {
        this.stats.invalid++;
        return;
      }
      message = parsed.data;
    } catch {
      this.stats.invalid++;
      return;
    }
    if (message.type === "you" || message.type === "command_result" || message.type === "session_ended" || message.type === "insight") {
      // Private to this connection, outside the sequenced stream.
      this.handlers.onMessage(message);
      return;
    }
    if (message.type === "hello") {
      if (this.epoch !== null && this.epoch !== message.epoch) this.lastSeq = null; // a restarted server: sequences start over
      this.epoch = message.epoch;
      this.handlers.onMessage(message);
      return;
    }
    if (message.type === "snapshot") {
      this.lastSeq = message.seq;
      this.resyncing = false;
      this.stats.applied++;
      this.handlers.onConnection("live");
      this.handlers.onMessage(message);
      return;
    }
    // Until the first snapshot or replay, nothing is applied: the snapshot already includes it.
    if (this.lastSeq === null) return;
    if (message.seq <= this.lastSeq) {
      this.stats.duplicates++;
      return;
    }
    if (message.seq > this.lastSeq + 1) {
      this.stats.gaps++;
      if (!this.resyncing && this.socket?.readyState === 1) {
        this.resyncing = true;
        this.socket.send(JSON.stringify({ type: "resume", epoch: this.epoch, lastSeq: this.lastSeq }));
      }
      return;
    }
    this.resyncing = false;
    this.lastSeq = message.seq;
    this.stats.applied++;
    this.handlers.onConnection("live");
    this.handlers.onMessage(message);
  }
}

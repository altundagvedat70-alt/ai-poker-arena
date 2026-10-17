import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { and, eq, gt, isNull } from "drizzle-orm";
import { schema, type ArenaDb } from "@arena/db";

/*
 * Human player identity (M4 phase 2): guest accounts with server-side sessions.
 *
 * - A session token is 32 random bytes, given once to the web server, which
 *   puts it in an httpOnly, SameSite=Strict cookie. Only its SHA-256 hash is
 *   stored, so a database leak does not yield usable tokens.
 * - Sessions expire (12 h) and can be revoked (sign out). Revocation closes
 *   that session's live connections at once.
 * - The browser never sends the token to the arena. To open a player
 *   connection it asks the web server for a ticket: 32 random bytes, valid
 *   60 s, single use, bound to the session.
 * - Guest sign-in is the local-development authentication (no passwords, no
 *   payments); the session model stays the same with a real provider later.
 */

export interface PlayerIdentity {
  sessionId: string;
  userId: string;
  displayName: string;
  expiresAt: number;
}

export const SESSION_TTL_MS = 12 * 60 * 60_000;
const TICKET_TTL_MS = 60_000;
const NAME = /^[\p{L}\p{N} ._'-]{2,24}$/u;

export function validDisplayName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.normalize("NFC").trim().replace(/\s+/g, " ");
  return NAME.test(trimmed) ? trimmed : null;
}

const hash = (token: string) => createHash("sha256").update(token).digest("hex");

interface Store {
  create(userId: string, displayName: string, sessionId: string, tokenHash: string, expiresAt: Date): Promise<void>;
  find(tokenHash: string): Promise<PlayerIdentity | null>;
  revoke(tokenHash: string): Promise<string | null>;
}

class DbStore implements Store {
  constructor(private readonly db: ArenaDb) {}
  async create(userId: string, displayName: string, sessionId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(schema.users).values({ id: userId, kind: "guest", displayName });
      await tx.insert(schema.playerSessions).values({ id: sessionId, userId, tokenHash, expiresAt });
    });
  }
  async find(tokenHash: string): Promise<PlayerIdentity | null> {
    const [row] = await this.db
      .select({ sessionId: schema.playerSessions.id, userId: schema.users.id, displayName: schema.users.displayName, expiresAt: schema.playerSessions.expiresAt })
      .from(schema.playerSessions)
      .innerJoin(schema.users, eq(schema.users.id, schema.playerSessions.userId))
      .where(and(eq(schema.playerSessions.tokenHash, tokenHash), isNull(schema.playerSessions.revokedAt), gt(schema.playerSessions.expiresAt, new Date())));
    return row ? { ...row, expiresAt: row.expiresAt.getTime() } : null;
  }
  async revoke(tokenHash: string): Promise<string | null> {
    const rows = await this.db
      .update(schema.playerSessions)
      .set({ revokedAt: new Date() })
      .where(and(eq(schema.playerSessions.tokenHash, tokenHash), isNull(schema.playerSessions.revokedAt)))
      .returning({ id: schema.playerSessions.id });
    return rows[0]?.id ?? null;
  }
}

/** Without a database (persistence off): sessions live in this process only. */
class MemoryStore implements Store {
  private readonly sessions = new Map<string, PlayerIdentity & { revoked: boolean }>();
  async create(userId: string, displayName: string, sessionId: string, tokenHash: string, expiresAt: Date): Promise<void> {
    this.sessions.set(tokenHash, { sessionId, userId, displayName, expiresAt: expiresAt.getTime(), revoked: false });
  }
  async find(tokenHash: string): Promise<PlayerIdentity | null> {
    const s = this.sessions.get(tokenHash);
    if (!s || s.revoked || s.expiresAt <= Date.now()) return null;
    const { revoked: _, ...identity } = s;
    return identity;
  }
  async revoke(tokenHash: string): Promise<string | null> {
    const s = this.sessions.get(tokenHash);
    if (!s || s.revoked) return null;
    s.revoked = true;
    return s.sessionId;
  }
}

export class PlayerAuth {
  private readonly store: Store;
  private readonly tickets = new Map<string, { identity: PlayerIdentity; expiresAt: number }>();

  constructor(db: ArenaDb | undefined, private readonly sessionTtlMs = SESSION_TTL_MS) {
    this.store = db ? new DbStore(db) : new MemoryStore();
  }

  /** A new guest account and session. The raw token is returned once and never stored. */
  async createGuest(displayName: string): Promise<{ token: string; identity: PlayerIdentity }> {
    const token = randomBytes(32).toString("base64url");
    const identity: PlayerIdentity = { sessionId: randomUUID(), userId: `guest-${randomUUID()}`, displayName, expiresAt: Date.now() + this.sessionTtlMs };
    await this.store.create(identity.userId, displayName, identity.sessionId, hash(token), new Date(identity.expiresAt));
    return { token, identity };
  }

  async resolve(token: unknown): Promise<PlayerIdentity | null> {
    if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
    return this.store.find(hash(token));
  }

  /** Sign out. Returns the revoked session's id (to close its connections). */
  async revoke(token: unknown): Promise<string | null> {
    if (typeof token !== "string" || token.length < 20 || token.length > 200) return null;
    return this.store.revoke(hash(token));
  }

  async issueTicket(token: unknown): Promise<string | null> {
    const identity = await this.resolve(token);
    if (!identity) return null;
    const now = Date.now();
    for (const [t, v] of this.tickets) if (v.expiresAt < now) this.tickets.delete(t);
    const ticket = randomBytes(32).toString("base64url");
    this.tickets.set(ticket, { identity, expiresAt: now + TICKET_TTL_MS });
    return ticket;
  }

  /** Single use: a ticket works once, within 60 seconds. */
  consumeTicket(ticket: string): PlayerIdentity | null {
    for (const [t, v] of this.tickets) {
      const a = Buffer.from(t);
      const b = Buffer.from(ticket);
      if (a.length === b.length && timingSafeEqual(a, b)) {
        this.tickets.delete(t);
        return v.expiresAt >= Date.now() && v.identity.expiresAt > Date.now() ? v.identity : null;
      }
    }
    return null;
  }
}

import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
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
  create(userId: string, displayName: string, sessionId: string, tokenHash: string, expiresAt: Date, kind?: "guest" | "operator"): Promise<void>;
  find(tokenHash: string): Promise<PlayerIdentity | null>;
  revoke(tokenHash: string): Promise<string | null>;
}

/* ── Owner access (deployment): one passphrase, scrypt-hashed, brute-force limited ── */

export const OWNER_SESSION_TTL_MS = 30 * 24 * 60 * 60_000;
const OWNER_USER_ID = "owner";

/**
 * `scrypt:N:r:p:salt:hash` (base64url). Generate with `pnpm owner:hash`.
 * Colons, not dollar signs: env files (Docker Compose) would interpolate `$`.
 */
export function hashPassphrase(passphrase: string, salt = randomBytes(16)): string {
  const N = 1 << 15;
  const r = 8;
  const p = 1;
  const key = scryptSync(passphrase.normalize("NFKC"), salt, 32, { N, r, p, maxmem: 64 * 1024 * 1024 });
  return `scrypt:${N}:${r}:${p}:${salt.toString("base64url")}:${key.toString("base64url")}`;
}

export function verifyPassphrase(passphrase: string, stored: string): boolean {
  const parts = stored.split(":");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const [, n, r, p, salt, hash] = parts;
  const expected = Buffer.from(hash!, "base64url");
  const key = scryptSync(passphrase.normalize("NFKC"), Buffer.from(salt!, "base64url"), expected.length, {
    N: Number(n),
    r: Number(r),
    p: Number(p),
    maxmem: 64 * 1024 * 1024,
  });
  return key.length === expected.length && timingSafeEqual(key, expected);
}

/** Failed-login limits: per client (5 per 15 min) and overall (20 per hour). */
const CLIENT_WINDOW_MS = 15 * 60_000;
const CLIENT_LIMIT = 5;
const GLOBAL_WINDOW_MS = 60 * 60_000;
const GLOBAL_LIMIT = 20;

class LoginLimiter {
  private readonly perClient = new Map<string, number[]>();
  private global: number[] = [];
  /** 0 when the client may try; otherwise how long until it may (the oldest counted failure expiring). */
  retryAfterMs(client: string, now = Date.now()): number {
    const mine = (this.perClient.get(client) ?? []).filter((t) => now - t < CLIENT_WINDOW_MS);
    this.perClient.set(client, mine);
    this.global = this.global.filter((t) => now - t < GLOBAL_WINDOW_MS);
    let wait = 0;
    if (mine.length >= CLIENT_LIMIT) wait = Math.max(wait, mine[mine.length - CLIENT_LIMIT]! + CLIENT_WINDOW_MS - now);
    if (this.global.length >= GLOBAL_LIMIT) wait = Math.max(wait, this.global[this.global.length - GLOBAL_LIMIT]! + GLOBAL_WINDOW_MS - now);
    return wait;
  }
  /** Records a failure; returns the client's failures in the current window. */
  fail(client: string, now = Date.now()): number {
    const mine = [...(this.perClient.get(client) ?? []), now];
    this.perClient.set(client, mine);
    this.global.push(now);
    return mine.length;
  }
  succeed(client: string): void {
    this.perClient.delete(client);
  }
}

export type OwnerLoginResult =
  | { ok: true; token: string; identity: PlayerIdentity }
  | { ok: false; reason: "wrong"; failures: number; limit: number }
  | { ok: false; reason: "locked"; retryAfterMs: number };

class DbStore implements Store {
  constructor(private readonly db: ArenaDb) {}
  async create(userId: string, displayName: string, sessionId: string, tokenHash: string, expiresAt: Date, kind: "guest" | "operator" = "guest"): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.insert(schema.users).values({ id: userId, kind, displayName }).onConflictDoUpdate({ target: schema.users.id, set: { displayName } });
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
  private readonly limiter = new LoginLimiter();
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

  /**
   * Owner sign-in (owner access mode). Wrong passphrases count toward the
   * client's and the server's lockout; while locked, nothing is checked.
   */
  async ownerLogin(passphrase: unknown, client: string, ownerHash: string, ownerName: string, now = Date.now()): Promise<OwnerLoginResult> {
    const wait = this.limiter.retryAfterMs(client, now);
    if (wait > 0) return { ok: false, reason: "locked", retryAfterMs: wait };
    if (typeof passphrase !== "string" || passphrase.length < 1 || passphrase.length > 512 || !verifyPassphrase(passphrase, ownerHash)) {
      return { ok: false, reason: "wrong", failures: this.limiter.fail(client, now), limit: CLIENT_LIMIT };
    }
    this.limiter.succeed(client);
    const token = randomBytes(32).toString("base64url");
    const identity: PlayerIdentity = { sessionId: randomUUID(), userId: OWNER_USER_ID, displayName: ownerName, expiresAt: Date.now() + OWNER_SESSION_TTL_MS };
    await this.store.create(identity.userId, ownerName, identity.sessionId, hash(token), new Date(identity.expiresAt), "operator");
    return { ok: true, token, identity };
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

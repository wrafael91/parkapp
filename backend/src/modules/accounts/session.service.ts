import type { Prisma, Role } from "../../generated/prisma/client.js";
import { verifyPassword } from "./password.js";
import { isSessionActive, sessionExpiry } from "./session-policy.js";
import { createSessionToken, hashSessionToken } from "./session-token.js";

// Each function receives the transaction it runs in, so the route decides the
// transaction and the tests can run everything as parkapp_app and roll back.
type Db = Prisma.TransactionClient;

export interface SessionUser {
  id: number;
  name: string;
  role: Role;
  mustChangePassword: boolean;
}

export type SignInResult = { ok: true; token: string; user: SessionUser } | { ok: false };

// NFR-03: 5 wrong passwords in 15 minutes lock the account for 15 minutes.
const MAX_FAILED_ATTEMPTS = 5;
const FAILURE_WINDOW_MS = 15 * 60_000;
const LOCKOUT_MS = 15 * 60_000;
// One transaction-level advisory lock per account, in namespace 3 (NFR-03), as
// BR-19 uses namespace 19 for the vehicle types.
const LOCKOUT_LOCK_NAMESPACE = 3;

// Verified when the email does not exist, so that answer takes as long as a
// wrong password and the response time does not reveal which accounts exist.
const UNKNOWN_ACCOUNT_HASH =
  "$argon2id$v=19$m=19456,t=2,p=1$D8aoTOr0ny0XLrY0IrZLaA$oAoZA1F5umSGJ9cpiE6tRJIZTGGjqX8NlysJDgmQz+c";

interface SignInInput {
  email: string;
  password: string;
  ip: string;
  now: Date;
}

// FR-01, NFR-03. Every failure gets the same answer; only the audit log keeps the
// reason (docs/modelo-datos.md, 4.1). The audit log never stores the password
// or the token (RI-14).
export async function signIn(db: Db, input: SignInInput): Promise<SignInResult> {
  // RI-15: emails are stored and looked up in lowercase, without spaces.
  const email = input.email.trim().toLowerCase();
  const user = await db.user.findUnique({ where: { email } });

  if (user === null) {
    await verifyPassword(UNKNOWN_ACCOUNT_HASH, input.password);
    await logFailure(db, null, "CUENTA_INEXISTENTE", input);
    return { ok: false };
  }
  // NFR-03: the password is verified even when the account is locked, so the
  // response time does not reveal the lock.
  if (!(await verifyPassword(user.passwordHash, input.password))) {
    await recordWrongPassword(db, user.id, input);
    return { ok: false };
  }
  if (isLocked(user.lockedUntil, input.now)) {
    await logFailure(db, user.id, "CUENTA_BLOQUEADA", input);
    return { ok: false };
  }
  if (!user.active) {
    await logFailure(db, user.id, "CUENTA_DESACTIVADA", input);
    return { ok: false };
  }

  const { token, tokenHash } = createSessionToken();
  const session = await db.session.create({
    data: {
      userId: user.id,
      tokenHash,
      ip: input.ip,
      createdAt: input.now,
      lastActivityAt: input.now,
      expiresAt: sessionExpiry(input.now),
    },
  });
  await db.auditEvent.create({
    data: {
      action: "LOGIN_SUCCEEDED",
      userId: user.id,
      entity: "sesion",
      entityId: session.id,
      ip: input.ip,
      occurredAt: input.now,
    },
  });
  return { ok: true, token, user: toSessionUser(user) };
}

// NFR-04: returns the user of an active session and refreshes its last
// activity, or null if the session is unknown, expired, revoked or belongs to
// a deactivated account.
export async function authenticate(
  db: Db,
  input: { token: string; now: Date },
): Promise<SessionUser | null> {
  const session = await db.session.findUnique({
    where: { tokenHash: hashSessionToken(input.token) },
    include: { user: true },
  });
  if (session === null || !isSessionActive(session, input.now) || !session.user.active) {
    return null;
  }
  await db.session.update({ where: { id: session.id }, data: { lastActivityAt: input.now } });
  return toSessionUser(session.user);
}

// FR-02: revokes the session at once (NFR-04). An unknown token changes nothing.
export async function signOut(db: Db, input: { token: string; now: Date }): Promise<void> {
  await db.session.updateMany({
    where: { tokenHash: hashSessionToken(input.token), revokedAt: null },
    data: { revokedAt: input.now },
  });
}

// NFR-03 (docs/modelo-datos.md, decision 6). Simultaneous wrong passwords on
// the same account wait for each other here, so each one counts the ones before
// it. The lock is taken after argon2, so a wait never holds a hash calculation.
async function recordWrongPassword(db: Db, userId: number, input: SignInInput) {
  await db.$executeRaw`SELECT pg_advisory_xact_lock(${LOCKOUT_LOCK_NAMESPACE}::int, ${userId}::int)`;
  // Read again: an attempt that held the lock may have just locked the account.
  const { lockedUntil } = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: { lockedUntil: true },
  });
  // Attempts while the account is locked neither count nor extend the lock.
  if (isLocked(lockedUntil, input.now)) {
    await logFailure(db, userId, "CUENTA_BLOQUEADA", input);
    return;
  }
  await logFailure(db, userId, "CREDENCIALES_INVALIDAS", input);
  const failures = await db.auditEvent.count({
    where: {
      action: "LOGIN_FAILED",
      entity: "usuario",
      entityId: userId,
      detail: { path: ["motivo"], equals: "CREDENCIALES_INVALIDAS" },
      occurredAt: { gt: await countingSince(db, userId, input.now) },
    },
  });
  if (failures >= MAX_FAILED_ATTEMPTS) {
    await db.user.update({
      where: { id: userId },
      data: { lockedUntil: new Date(input.now.getTime() + LOCKOUT_MS) },
    });
  }
}

// The failures of the last 15 minutes, but only those after the account's last
// successful sign-in or password reset: an operator unlocked with US-04 is not
// locked again by his first mistake with the new password.
async function countingSince(db: Db, userId: number, now: Date): Promise<Date> {
  const windowStart = new Date(now.getTime() - FAILURE_WINDOW_MS);
  const latest = await db.auditEvent.findFirst({
    where: {
      OR: [
        { action: "LOGIN_SUCCEEDED", userId },
        { action: "PASSWORD_RESET", entity: "usuario", entityId: userId },
      ],
    },
    orderBy: { occurredAt: "desc" },
    select: { occurredAt: true },
  });
  return latest !== null && latest.occurredAt > windowStart ? latest.occurredAt : windowStart;
}

function isLocked(lockedUntil: Date | null, now: Date): boolean {
  return lockedUntil !== null && lockedUntil > now;
}

async function logFailure(
  db: Db,
  userId: number | null,
  reason: string,
  input: { ip: string; now: Date },
) {
  // The person is not authenticated, so userId stays null; the account, if it
  // exists, is the entity of the event. The time is the attempt's, which the
  // NFR-03 count compares with.
  await db.auditEvent.create({
    data: {
      action: "LOGIN_FAILED",
      entity: userId === null ? null : "usuario",
      entityId: userId,
      detail: { motivo: reason },
      ip: input.ip,
      occurredAt: input.now,
    },
  });
}

function toSessionUser(user: SessionUser): SessionUser {
  return {
    id: user.id,
    name: user.name,
    role: user.role,
    mustChangePassword: user.mustChangePassword,
  };
}

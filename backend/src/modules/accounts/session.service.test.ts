import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { hashPassword } from "./password.js";
import { applyPasswordReset } from "./password-reset.js";
import { hashSessionToken } from "./session-token.js";
import { authenticate, signIn, signOut } from "./session.service.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

class Rollback extends Error {}

// Runs a test as parkapp_app, the API's database role, and always rolls back.
// A missing grant fails here instead of in AWS (S2-19).
async function asApp(test: (db: Prisma.TransactionClient) => Promise<void>): Promise<void> {
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
        await test(tx);
        throw new Rollback();
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

const EMAIL = "admin.sesiones@example.com";
const PASSWORD = "una frase de paso bastante larga";
const IP = "203.0.113.10";
const NOW = new Date("2026-11-05T13:00:00.000Z");
const MINUTE = 60_000;

async function createUser(db: Prisma.TransactionClient, active = true) {
  return db.user.create({
    data: {
      name: "Administradora de prueba",
      email: EMAIL,
      passwordHash: await hashPassword(PASSWORD),
      role: "ADMINISTRATOR",
      active,
    },
  });
}

function auditEvents(db: Prisma.TransactionClient) {
  return db.auditEvent.findMany({ where: { ip: IP }, orderBy: { id: "asc" } });
}

describe("signIn (FR-01, NFR-04)", () => {
  it("creates a session that stores only the token hash and lasts 12 hours", async () => {
    await asApp(async (db) => {
      const user = await createUser(db);

      const result = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: NOW });

      if (!result.ok) throw new Error("sign-in failed");
      const session = await db.session.findUniqueOrThrow({
        where: { tokenHash: hashSessionToken(result.token) },
      });
      expect(session.userId).toBe(user.id);
      expect(session.ip).toBe(IP);
      expect(session.expiresAt).toEqual(new Date(NOW.getTime() + 12 * 60 * MINUTE));
      expect(result.user).toEqual({
        id: user.id,
        name: "Administradora de prueba",
        role: "ADMINISTRATOR",
        mustChangePassword: true,
      });
      const [event] = await auditEvents(db);
      expect(event).toMatchObject({
        action: "LOGIN_SUCCEEDED",
        userId: user.id,
        entity: "sesion",
        entityId: session.id,
      });
    });
  });

  it("ignores uppercase letters and spaces around the email (RI-15)", async () => {
    await asApp(async (db) => {
      await createUser(db);

      const result = await signIn(db, {
        email: "  Admin.Sesiones@Example.com ",
        password: PASSWORD,
        ip: IP,
        now: NOW,
      });

      expect(result.ok).toBe(true);
    });
  });

  it.each([
    ["a wrong password", true, EMAIL, `${PASSWORD}!`, "CREDENCIALES_INVALIDAS"],
    ["a deactivated account", false, EMAIL, PASSWORD, "CUENTA_DESACTIVADA"],
    ["an unknown email", true, "nadie@example.com", PASSWORD, "CUENTA_INEXISTENTE"],
  ])("rejects %s and records why", async (_case, active, email, password, reason) => {
    await asApp(async (db) => {
      const user = await createUser(db, active);

      const result = await signIn(db, { email, password, ip: IP, now: NOW });

      expect(result).toEqual({ ok: false });
      expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
      const [event] = await auditEvents(db);
      expect(event).toMatchObject({
        action: "LOGIN_FAILED",
        userId: null,
        entity: reason === "CUENTA_INEXISTENTE" ? null : "usuario",
        entityId: reason === "CUENTA_INEXISTENTE" ? null : user.id,
        detail: { motivo: reason },
      });
    });
  });

  it("never writes the password or the token to the audit log (RI-14)", async () => {
    await asApp(async (db) => {
      await createUser(db);

      const result = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: NOW });
      await signIn(db, { email: EMAIL, password: `${PASSWORD}!`, ip: IP, now: NOW });

      if (!result.ok) throw new Error("sign-in failed");
      const logged = JSON.stringify(await auditEvents(db), (_key, value) =>
        typeof value === "bigint" ? value.toString() : value,
      );
      expect(logged).not.toContain(PASSWORD);
      expect(logged).not.toContain(result.token);
    });
  });
});

describe("signIn lockout (NFR-03)", () => {
  function at(minutes: number): Date {
    return new Date(NOW.getTime() + minutes * MINUTE);
  }

  function attempt(db: Prisma.TransactionClient, password: string, minutes: number) {
    return signIn(db, { email: EMAIL, password, ip: IP, now: at(minutes) });
  }

  async function failTimes(db: Prisma.TransactionClient, times: number, minutes: number) {
    for (let i = 0; i < times; i++) await attempt(db, `${PASSWORD}!`, minutes);
  }

  async function lockedUntil(db: Prisma.TransactionClient): Promise<Date | null> {
    return (await db.user.findUniqueOrThrow({ where: { email: EMAIL } })).lockedUntil;
  }

  async function reasons(db: Prisma.TransactionClient): Promise<unknown[]> {
    return (await auditEvents(db)).map((event) => (event.detail as { motivo?: string }).motivo);
  }

  it("locks the account for 15 minutes at the fifth wrong password", async () => {
    await asApp(async (db) => {
      await createUser(db);

      await failTimes(db, 4, 0);
      expect(await lockedUntil(db)).toBeNull();
      await attempt(db, `${PASSWORD}!`, 1);

      expect(await lockedUntil(db)).toEqual(at(16));
    });
  });

  it("counts only the wrong passwords of the last 15 minutes", async () => {
    await asApp(async (db) => {
      await createUser(db);

      await failTimes(db, 4, 0);
      await attempt(db, `${PASSWORD}!`, 15);

      expect(await lockedUntil(db)).toBeNull();
    });
  });

  it("rejects the right password while the account is locked, and records why", async () => {
    await asApp(async (db) => {
      const user = await createUser(db);
      await failTimes(db, 5, 0);

      const result = await attempt(db, PASSWORD, 14);

      expect(result).toEqual({ ok: false });
      expect(await db.session.count({ where: { userId: user.id } })).toBe(0);
      expect((await reasons(db)).at(-1)).toBe("CUENTA_BLOQUEADA");
    });
  });

  it("does not count or extend the lock with attempts made while locked", async () => {
    await asApp(async (db) => {
      await createUser(db);
      await failTimes(db, 5, 0);

      await failTimes(db, 3, 10);

      expect(await lockedUntil(db)).toEqual(at(15));
      expect(await reasons(db)).toEqual([
        ...Array(5).fill("CREDENCIALES_INVALIDAS"),
        ...Array(3).fill("CUENTA_BLOQUEADA"),
      ]);
    });
  });

  it("does not count the attempts made while locked once the lock ends", async () => {
    await asApp(async (db) => {
      await createUser(db);
      await failTimes(db, 5, 0);
      await failTimes(db, 3, 10);

      await failTimes(db, 4, 16);

      // The lock that ended stays as it was: no new lock.
      expect(await lockedUntil(db)).toEqual(at(15));
    });
  });

  it("lets the account sign in when the lock ends", async () => {
    await asApp(async (db) => {
      await createUser(db);
      await failTimes(db, 5, 0);

      const result = await attempt(db, PASSWORD, 15);

      expect(result.ok).toBe(true);
    });
  });

  it("starts the count again after a successful sign-in", async () => {
    await asApp(async (db) => {
      await createUser(db);
      expect((await attempt(db, PASSWORD, 0)).ok).toBe(true);
      await failTimes(db, 4, 1);
      expect((await attempt(db, PASSWORD, 2)).ok).toBe(true);

      await failTimes(db, 4, 3);
      expect(await lockedUntil(db)).toBeNull();
      await attempt(db, `${PASSWORD}!`, 4);

      expect(await lockedUntil(db)).toEqual(at(19));
    });
  });

  it("starts the count again after a password reset (US-04)", async () => {
    await asApp(async (db) => {
      const user = await createUser(db);
      await failTimes(db, 5, 0);
      await applyPasswordReset(db, {
        userId: user.id,
        password: PASSWORD,
        now: at(1),
        resetBy: null,
      });

      await attempt(db, `${PASSWORD}!`, 2);

      expect(await lockedUntil(db)).toBeNull();
    });
  });
});

describe("signIn lockout with simultaneous attempts (NFR-03)", () => {
  // Each attempt runs in its own transaction, as in the API, so this test
  // commits: the account has a random email and is never deleted (RI-13), and
  // its own IP keeps its events out of the other tests' lists.
  it("counts each wrong password once and locks at the fifth", async () => {
    const email = `bloqueo-${randomUUID()}@prueba.local`;
    const user = await prisma.user.create({
      data: {
        name: "Cuenta de prueba del bloqueo",
        email,
        passwordHash: await hashPassword(PASSWORD),
        role: "OPERATOR",
      },
    });
    const now = new Date();

    await Promise.all(
      Array.from({ length: 10 }, () =>
        prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
            return signIn(tx, { email, password: `${PASSWORD}!`, ip: "203.0.113.11", now });
          },
          { timeout: 15_000 },
        ),
      ),
    );

    const events = await prisma.auditEvent.findMany({
      where: { action: "LOGIN_FAILED", entity: "usuario", entityId: user.id },
    });
    const count = (reason: string) =>
      events.filter((event) => (event.detail as { motivo: string }).motivo === reason).length;
    expect(count("CREDENCIALES_INVALIDAS")).toBe(5);
    expect(count("CUENTA_BLOQUEADA")).toBe(5);
    const { lockedUntil } = await prisma.user.findUniqueOrThrow({ where: { id: user.id } });
    expect(lockedUntil).toEqual(new Date(now.getTime() + 15 * MINUTE));
  });
});

describe("authenticate and signOut (NFR-04, FR-02)", () => {
  async function signedIn(db: Prisma.TransactionClient): Promise<string> {
    await createUser(db);
    const result = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: NOW });
    if (!result.ok) throw new Error("sign-in failed");
    return result.token;
  }

  it("finds the user of an active session and refreshes its last activity", async () => {
    await asApp(async (db) => {
      const token = await signedIn(db);
      const later = new Date(NOW.getTime() + 20 * MINUTE);

      const user = await authenticate(db, { token, now: later });

      expect(user?.name).toBe("Administradora de prueba");
      const session = await db.session.findUniqueOrThrow({
        where: { tokenHash: hashSessionToken(token) },
      });
      expect(session.lastActivityAt).toEqual(later);
    });
  });

  it("rejects an unknown token", async () => {
    await asApp(async (db) => {
      await signedIn(db);

      expect(await authenticate(db, { token: "token-inventado", now: NOW })).toBeNull();
    });
  });

  it("rejects a session after 30 minutes without activity", async () => {
    await asApp(async (db) => {
      const token = await signedIn(db);

      const user = await authenticate(db, { token, now: new Date(NOW.getTime() + 30 * MINUTE) });

      expect(user).toBeNull();
    });
  });

  it("rejects a session after signing out", async () => {
    await asApp(async (db) => {
      const token = await signedIn(db);

      await signOut(db, { token, now: new Date(NOW.getTime() + MINUTE) });

      expect(await authenticate(db, { token, now: new Date(NOW.getTime() + 2 * MINUTE) })).toBeNull();
    });
  });

  it("rejects the session of an account deactivated after sign-in (NFR-04)", async () => {
    await asApp(async (db) => {
      const token = await signedIn(db);
      await db.user.update({ where: { email: EMAIL }, data: { active: false } });

      expect(await authenticate(db, { token, now: NOW })).toBeNull();
    });
  });
});

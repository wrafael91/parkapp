import { afterAll, describe, expect, it } from "vitest";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma } from "../../generated/prisma/client.js";
import { createOperator, resetOperatorPassword, setAccountActive } from "./operator-accounts.js";
import { verifyPassword } from "./password.js";
import { authenticate, signIn } from "./session.service.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

class Rollback extends Error {}

// Runs a test as parkapp_app, the role of the API, and always rolls back.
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

const IP = "203.0.113.30";
const NOW = new Date("2026-11-16T02:00:00.000Z");
const EMAIL = "operador.cuentas@example.com";
const PASSWORD = "la contraseña inicial del operador";

async function administrator(db: Prisma.TransactionClient) {
  return db.user.create({
    data: {
      name: "Administrador de cuentas",
      email: "admin.cuentas@example.com",
      passwordHash: "not-a-real-hash",
      role: "ADMINISTRATOR",
    },
  });
}

async function operator(db: Prisma.TransactionClient, adminId: number) {
  const result = await createOperator(db, {
    name: "Operador de cuentas",
    email: EMAIL,
    password: PASSWORD,
    now: NOW,
    createdBy: { userId: adminId, ip: IP },
  });
  if (!result.ok) throw new Error("setup failed");
  return result.userId;
}

describe("createOperator (US-02, FR-03)", () => {
  it("creates an active operator who must change the password (RI-16)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);

      const result = await createOperator(db, {
        name: "  Operador de cuentas ",
        email: "  Operador.Cuentas@Example.com ",
        password: PASSWORD,
        now: NOW,
        createdBy: { userId: admin.id, ip: IP },
      });

      if (!result.ok) throw new Error("account not created");
      const user = await db.user.findUniqueOrThrow({ where: { id: result.userId } });
      // RI-15: the email is stored in lowercase, without spaces.
      expect(user).toMatchObject({
        name: "Operador de cuentas",
        email: EMAIL,
        role: "OPERATOR",
        active: true,
        mustChangePassword: true,
        createdAt: NOW,
      });
      // NFR-01: only the Argon2id hash is stored.
      expect(user.passwordHash).toMatch(/^\$argon2id\$/);
      expect(await verifyPassword(user.passwordHash, PASSWORD)).toBe(true);
    });
  });

  it("records CUENTA_CREADA with the administrator and the IP, without the password", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);

      const userId = await operator(db, admin.id);

      const events = await db.auditEvent.findMany({
        where: { action: "ACCOUNT_CREATED", entity: "usuario", entityId: userId },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ userId: admin.id, ip: IP, detail: null, occurredAt: NOW });
    });
  });

  it("creates an account that can sign in (FR-01)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      await operator(db, admin.id);

      const result = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: NOW });

      expect(result.ok).toBe(true);
    });
  });

  it.each([
    ["shorter than 15", "a".repeat(14)],
    ["longer than 64", "a".repeat(65)],
  ])("rejects a password %s characters and creates nothing (NFR-02)", async (_case, password) => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const eventsBefore = await db.auditEvent.count();

      const result = await createOperator(db, {
        name: "Operador",
        email: EMAIL,
        password,
        now: NOW,
        createdBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: false, reason: "passwordLength" });
      expect(await db.user.findUnique({ where: { email: EMAIL } })).toBeNull();
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it.each([
    ["a common or breached password", "1qaz2wsx3edc4rfv"],
    ["the account's email, in other capitals", "Operador.Cuentas@Example.com"],
  ])("rejects %s and creates nothing (NFR-02)", async (_case, password) => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const eventsBefore = await db.auditEvent.count();

      const result = await createOperator(db, {
        name: "Operador",
        email: EMAIL,
        password,
        now: NOW,
        createdBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: false, reason: "commonPassword" });
      expect(await db.user.findUnique({ where: { email: EMAIL } })).toBeNull();
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it("rejects an email already in use, whatever its capitals and spaces (RI-15)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      await operator(db, admin.id);
      const eventsBefore = await db.auditEvent.count();

      const result = await createOperator(db, {
        name: "Otra persona",
        email: " OPERADOR.cuentas@example.com",
        password: PASSWORD,
        now: NOW,
        createdBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: false, reason: "emailInUse" });
      expect(await db.user.count({ where: { email: EMAIL } })).toBe(1);
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });
});

describe("setAccountActive (US-03, FR-04)", () => {
  const LATER = new Date("2026-11-16T03:00:00.000Z");

  it("deactivates an operator, revokes the open sessions and records it (NFR-04)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const userId = await operator(db, admin.id);
      const signedIn = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: LATER });
      if (!signedIn.ok) throw new Error("setup failed");

      const result = await setAccountActive(db, {
        userId,
        active: false,
        now: LATER,
        changedBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: true });
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).active).toBe(false);
      const sessions = await db.session.findMany({ where: { userId } });
      expect(sessions.map((session) => session.revokedAt)).toEqual([LATER]);
      const events = await db.auditEvent.findMany({
        where: { action: "ACCOUNT_DEACTIVATED", entity: "usuario", entityId: userId },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ userId: admin.id, ip: IP, occurredAt: LATER });
    });
  });

  it("reactivates an operator without reviving the sessions revoked before", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const userId = await operator(db, admin.id);
      const signedIn = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: LATER });
      if (!signedIn.ok) throw new Error("setup failed");
      const changedBy = { userId: admin.id, ip: IP };
      await setAccountActive(db, { userId, active: false, now: LATER, changedBy });

      const result = await setAccountActive(db, { userId, active: true, now: LATER, changedBy });

      expect(result).toEqual({ ok: true });
      expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).active).toBe(true);
      // The old token stays revoked; signing in again works.
      expect(await authenticate(db, { token: signedIn.token, now: LATER })).toBeNull();
      expect((await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: LATER })).ok).toBe(
        true,
      );
      const events = await db.auditEvent.count({
        where: { action: "ACCOUNT_REACTIVATED", entity: "usuario", entityId: userId },
      });
      expect(events).toBe(1);
    });
  });

  it("keeps the sessions of other accounts open", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const userId = await operator(db, admin.id);
      const other = await createOperator(db, {
        name: "Otro operador",
        email: "otro.operador@example.com",
        password: PASSWORD,
        now: NOW,
        createdBy: { userId: admin.id, ip: IP },
      });
      if (!other.ok) throw new Error("setup failed");
      const otherSession = await signIn(db, {
        email: "otro.operador@example.com",
        password: PASSWORD,
        ip: IP,
        now: LATER,
      });
      if (!otherSession.ok) throw new Error("setup failed");

      await setAccountActive(db, {
        userId,
        active: false,
        now: LATER,
        changedBy: { userId: admin.id, ip: IP },
      });

      expect(await authenticate(db, { token: otherSession.token, now: LATER })).not.toBeNull();
    });
  });

  it.each([
    ["deactivate an account already deactivated", false, false, "alreadyInState"],
    ["reactivate an account already active", true, true, "alreadyInState"],
  ])("refuses to %s and changes nothing", async (_case, before, active, reason) => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const userId = await operator(db, admin.id);
      await db.user.update({ where: { id: userId }, data: { active: before } });
      const eventsBefore = await db.auditEvent.count();

      const result = await setAccountActive(db, {
        userId,
        active,
        now: LATER,
        changedBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: false, reason });
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it("refuses to deactivate an administrator account and changes nothing", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const signedIn = await db.session.create({
        data: {
          userId: admin.id,
          tokenHash: "hash-de-prueba-del-administrador",
          ip: IP,
          expiresAt: new Date(LATER.getTime() + 60_000),
        },
      });
      const eventsBefore = await db.auditEvent.count();

      const result = await setAccountActive(db, {
        userId: admin.id,
        active: false,
        now: LATER,
        changedBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: false, reason: "notOperator" });
      expect((await db.user.findUniqueOrThrow({ where: { id: admin.id } })).active).toBe(true);
      expect(
        (await db.session.findUniqueOrThrow({ where: { id: signedIn.id } })).revokedAt,
      ).toBeNull();
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it("answers notFound for an account that does not exist", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);

      const result = await setAccountActive(db, {
        userId: 2_147_483_647,
        active: false,
        now: LATER,
        changedBy: { userId: admin.id, ip: IP },
      });

      expect(result).toEqual({ ok: false, reason: "notFound" });
    });
  });
});

describe("resetOperatorPassword (US-04, FR-05)", () => {
  const LATER = new Date("2026-11-28T15:00:00.000Z");
  const TEMPORARY = "una contraseña temporal del administrador";

  // An operator who already changed the initial password and is locked, so the
  // test can see that the reset changes both.
  async function settledOperator(db: Prisma.TransactionClient, adminId: number) {
    return settle(db, await operator(db, adminId));
  }

  function settle(db: Prisma.TransactionClient, userId: number) {
    return db.user.update({
      where: { id: userId },
      data: { mustChangePassword: false, lockedUntil: new Date(LATER.getTime() + 15 * 60_000) },
    });
  }

  // The same operator with a session opened before the lock: a locked account
  // cannot sign in (NFR-03), but the lock does not end its open sessions.
  async function signedInSettledOperator(db: Prisma.TransactionClient, adminId: number) {
    const userId = await operator(db, adminId);
    const own = await signIn(db, { email: EMAIL, password: PASSWORD, ip: IP, now: LATER });
    if (!own.ok) throw new Error("setup failed");
    return { before: await settle(db, userId), token: own.token };
  }

  function reset(adminId: number, userId: number) {
    return { userId, password: TEMPORARY, now: LATER, resetBy: { userId: adminId, ip: IP } };
  }

  it("replaces the operator's password, which must change, and unlocks the account", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const before = await settledOperator(db, admin.id);

      const result = await resetOperatorPassword(db, reset(admin.id, before.id));

      expect(result).toEqual({ ok: true });
      const user = await db.user.findUniqueOrThrow({ where: { id: before.id } });
      expect(user).toMatchObject({
        name: before.name,
        email: EMAIL,
        role: "OPERATOR",
        active: true,
        mustChangePassword: true,
        lockedUntil: null,
      });
      // NFR-01: only the Argon2id hash of the temporary password is stored.
      expect(user.passwordHash).toMatch(/^\$argon2id\$/);
      expect(await verifyPassword(user.passwordHash, TEMPORARY)).toBe(true);
      expect(await verifyPassword(user.passwordHash, PASSWORD)).toBe(false);
    });
  });

  it("keeps a deactivated account deactivated", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const before = await settledOperator(db, admin.id);
      await db.user.update({ where: { id: before.id }, data: { active: false } });

      const result = await resetOperatorPassword(db, reset(admin.id, before.id));

      expect(result).toEqual({ ok: true });
      expect((await db.user.findUniqueOrThrow({ where: { id: before.id } })).active).toBe(false);
    });
  });

  it("revokes the open sessions of that account and no other (NFR-04)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const { before, token } = await signedInSettledOperator(db, admin.id);
      const other = await createOperator(db, {
        name: "Otro operador",
        email: "otro.operador@example.com",
        password: PASSWORD,
        now: NOW,
        createdBy: { userId: admin.id, ip: IP },
      });
      if (!other.ok) throw new Error("setup failed");
      const otherSession = await signIn(db, {
        email: "otro.operador@example.com",
        password: PASSWORD,
        ip: IP,
        now: LATER,
      });
      if (!otherSession.ok) throw new Error("setup failed");

      await resetOperatorPassword(db, reset(admin.id, before.id));

      expect(await authenticate(db, { token, now: LATER })).toBeNull();
      expect(await authenticate(db, { token: otherSession.token, now: LATER })).not.toBeNull();
    });
  });

  it("records CONTRASENA_RESTABLECIDA with the administrator and the IP (RI-14)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const before = await settledOperator(db, admin.id);

      await resetOperatorPassword(db, reset(admin.id, before.id));

      const events = await db.auditEvent.findMany({
        where: { action: "PASSWORD_RESET", entity: "usuario", entityId: before.id },
      });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        userId: admin.id,
        ip: IP,
        detail: null,
        occurredAt: LATER,
      });
    });
  });

  it("lets the operator sign in with the temporary password, which must change (RI-16)", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const before = await settledOperator(db, admin.id);

      await resetOperatorPassword(db, reset(admin.id, before.id));

      const attempt = (password: string) =>
        signIn(db, { email: EMAIL, password, ip: IP, now: LATER });
      const withTemporary = await attempt(TEMPORARY);
      if (!withTemporary.ok) throw new Error("the temporary password does not sign in");
      expect(withTemporary.user.mustChangePassword).toBe(true);
      expect((await attempt(PASSWORD)).ok).toBe(false);
    });
  });
  it.each([
    ["shorter than 15", "a".repeat(14)],
    ["longer than 64", "a".repeat(65)],
  ])("rejects a password %s characters and changes nothing (NFR-02)", async (_case, password) => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const { before, token } = await signedInSettledOperator(db, admin.id);
      const eventsBefore = await db.auditEvent.count();

      const result = await resetOperatorPassword(db, { ...reset(admin.id, before.id), password });

      expect(result).toEqual({ ok: false, reason: "passwordLength" });
      expect(await db.user.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
      expect(await authenticate(db, { token, now: LATER })).not.toBeNull();
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it.each([
    ["a common or breached password", "1qaz2wsx3edc4rfv"],
    ["the operator's email, in other capitals", "Operador.Cuentas@Example.com"],
  ])("rejects %s and changes nothing (NFR-02)", async (_case, password) => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const { before, token } = await signedInSettledOperator(db, admin.id);
      const eventsBefore = await db.auditEvent.count();

      const result = await resetOperatorPassword(db, { ...reset(admin.id, before.id), password });

      expect(result).toEqual({ ok: false, reason: "commonPassword" });
      expect(await db.user.findUniqueOrThrow({ where: { id: before.id } })).toEqual(before);
      expect(await authenticate(db, { token, now: LATER })).not.toBeNull();
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it("refuses an administrator account, reset with the recovery script, and changes nothing", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const open = await db.session.create({
        data: {
          userId: admin.id,
          tokenHash: "hash-de-prueba-del-administrador",
          ip: IP,
          expiresAt: new Date(LATER.getTime() + 60_000),
        },
      });
      const eventsBefore = await db.auditEvent.count();

      const result = await resetOperatorPassword(db, reset(admin.id, admin.id));

      expect(result).toEqual({ ok: false, reason: "notOperator" });
      expect(await db.user.findUniqueOrThrow({ where: { id: admin.id } })).toEqual(admin);
      expect((await db.session.findUniqueOrThrow({ where: { id: open.id } })).revokedAt).toBeNull();
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });

  it("answers notFound for an account that does not exist", async () => {
    await asApp(async (db) => {
      const admin = await administrator(db);
      const eventsBefore = await db.auditEvent.count();

      const result = await resetOperatorPassword(db, reset(admin.id, 2_147_483_647));

      expect(result).toEqual({ ok: false, reason: "notFound" });
      expect(await db.auditEvent.count()).toBe(eventsBefore);
    });
  });
});

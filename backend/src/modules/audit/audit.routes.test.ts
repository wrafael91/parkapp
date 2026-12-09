// Tests of GET /api/bitacora (audit.routes.ts).
import type { Express } from "express";
import request from "supertest";
import { afterAll, describe, expect, it } from "vitest";
import { createApp } from "../../app.js";
import { config } from "../../config.js";
import { createPrismaClient } from "../../db.js";
import type { Prisma, PrismaClient, Role } from "../../generated/prisma/client.js";
import { closeCurrentVersions } from "../../versions.test-helper.js";
import { hashSessionToken } from "../accounts/session-token.js";
import { setGracePeriod, setRate } from "../rates/rate-settings.js";
import { registerEntry } from "../stays/entry.service.js";

const prisma = createPrismaClient(config.databaseUrl);

afterAll(async () => {
  await prisma.$disconnect();
});

class Rollback extends Error {}

const ORIGIN = "https://rolopark.com";
const IP = "198.51.100.62";
const OTHER_IP = "203.0.113.24";
const TOKEN = "token-de-prueba-de-la-ruta-de-la-bitacora-01";
const URL = "/api/bitacora";

// Like the other route tests, each test runs as parkapp_app and always rolls
// back. The route's transaction is a savepoint inside the test transaction.
async function withApp(test: (app: Express, db: Prisma.TransactionClient) => Promise<void>) {
  try {
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
        const prismaInTest = {
          $transaction: async (run: (db: Prisma.TransactionClient) => Promise<unknown>) => {
            await tx.$executeRawUnsafe("SAVEPOINT route");
            try {
              const result = await run(tx);
              await tx.$executeRawUnsafe("RELEASE SAVEPOINT route");
              return result;
            } catch (error) {
              await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT route");
              throw error;
            }
          },
        } as unknown as PrismaClient;
        await test(createApp(prismaInTest, { allowedOrigin: ORIGIN }), tx);
        throw new Rollback();
      },
      { timeout: 15_000 },
    );
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

// A user of the given role with an active session, and an operator. The events
// of these tests are written directly, in 2031, so no other event gets in.
async function setUp(
  db: Prisma.TransactionClient,
  role: Role,
  options: { mustChangePassword?: boolean } = {},
) {
  const user = await db.user.create({
    data: {
      name: "Usuaria de la bitácora",
      email: "usuaria.bitacora@example.com",
      passwordHash: "not-a-real-hash",
      role,
      mustChangePassword: options.mustChangePassword ?? false,
    },
  });
  const session = await db.session.create({
    data: {
      userId: user.id,
      tokenHash: hashSessionToken(TOKEN),
      ip: IP,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    },
  });
  const operator = await db.user.create({
    data: {
      name: "Operador de la bitácora",
      email: "operador.bitacora@example.com",
      passwordHash: "not-a-real-hash",
      role: "OPERATOR",
      mustChangePassword: false,
    },
  });
  return { user, session, operator, cookie: `sesion=${TOKEN}` };
}

// An event of the log, as the services write them (docs/modelo-datos.md, 4.1).
function event(db: Prisma.TransactionClient, data: Prisma.AuditEventUncheckedCreateInput) {
  return db.auditEvent.create({ data });
}

// Failed sign-ins of an account that does not exist, one a second from the
// given time: they have no user and no entity.
async function failedSignIns(db: Prisma.TransactionClient, count: number, from: string) {
  const start = new Date(from).getTime();
  await db.auditEvent.createMany({
    data: Array.from({ length: count }, (_, second) => ({
      action: "LOGIN_FAILED" as const,
      ip: IP,
      detail: { motivo: "CUENTA_INEXISTENTE" },
      occurredAt: new Date(start + second * 1000),
    })),
  });
}

// Nginx sends the client's IP in X-Forwarded-For (arquitectura 6.3). A GET does
// not need Origin.
function getLog(app: Express, query: string, cookie?: string) {
  const req = request(app).get(`${URL}${query}`).set("X-Forwarded-For", IP);
  return cookie === undefined ? req : req.set("Cookie", cookie);
}

const INVALID_INPUT = {
  error: { codigo: "ENTRADA_INVALIDA", mensaje: "Los datos enviados no son válidos." },
};

// FR-19: the range is required, its days exist and are in order, and a filter
// the log does not have is a 400, like the filter by the affected record.
const INVALID_QUERIES = [
  ["no range", ""],
  ["no end day", "?desde=2031-04-14"],
  ["no start day", "?hasta=2031-04-14"],
  ["a day that does not exist", "?desde=2031-02-29&hasta=2031-03-01"],
  ["a month without its day", "?desde=2031-04&hasta=2031-04-15"],
  ["a day in another format", "?desde=14/04/2031&hasta=2031-04-15"],
  ["a day with a time", "?desde=2031-04-14T00:00&hasta=2031-04-15"],
  ["a range that ends before it starts", "?desde=2031-04-15&hasta=2031-04-14"],
  ["the start day twice", "?desde=2031-04-14&desde=2031-04-15&hasta=2031-04-15"],
  ["an unknown field", "?desde=2031-04-14&hasta=2031-04-15&entidad=estadia"],
  ["an action by its name in the code", "?desde=2031-04-14&hasta=2031-04-15&accion=ACCESS_DENIED"],
  ["an action in lowercase", "?desde=2031-04-14&hasta=2031-04-15&accion=acceso_denegado"],
  ["an action that does not exist", "?desde=2031-04-14&hasta=2031-04-15&accion=EVENTO_BORRADO"],
  ["an empty action", "?desde=2031-04-14&hasta=2031-04-15&accion="],
  ["two actions", "?desde=2031-04-14&hasta=2031-04-15&accion=ACCESO_DENEGADO&accion=CUENTA_CREADA"],
  ["the user 0", "?desde=2031-04-14&hasta=2031-04-15&usuario=0"],
  ["a negative user", "?desde=2031-04-14&hasta=2031-04-15&usuario=-1"],
  ["a user with a leading zero", "?desde=2031-04-14&hasta=2031-04-15&usuario=01"],
  ["a user with decimals", "?desde=2031-04-14&hasta=2031-04-15&usuario=1.5"],
  ["a user that is not a number", "?desde=2031-04-14&hasta=2031-04-15&usuario=abc"],
  ["a user over the INTEGER range", "?desde=2031-04-14&hasta=2031-04-15&usuario=2147483648"],
  ["an empty user", "?desde=2031-04-14&hasta=2031-04-15&usuario="],
  ["two users", "?desde=2031-04-14&hasta=2031-04-15&usuario=1&usuario=2"],
] as const;

// The 18 actions as the database stores them (docs/modelo-datos.md, 4.1).
const ACTIONS = [
  "INICIO_SESION_EXITOSO",
  "INICIO_SESION_FALLIDO",
  "ACCESO_DENEGADO",
  "INGRESO_REGISTRADO",
  "INGRESO_RECHAZADO_PLACA_ACTIVA",
  "INGRESO_RECHAZADO_SIN_CUPO",
  "SALIDA_REGISTRADA",
  "ESTADIA_ANULADA",
  "ESTADIA_CORREGIDA",
  "TARIFA_CAMBIADA",
  "PERIODO_GRACIA_CAMBIADO",
  "TOPE_PERIODO_CAMBIADO",
  "CUPO_CAMBIADO",
  "CUENTA_CREADA",
  "CUENTA_DESACTIVADA",
  "CUENTA_REACTIVADA",
  "CONTRASENA_RESTABLECIDA",
  "CONTRASENA_CAMBIADA",
] as const;

describe("GET /api/bitacora (FR-19, US-14)", () => {
  it("answers the events of the days in Bogotá, newest first, with who, what, when and from where", async () => {
    await withApp(async (app, db) => {
      const { user, session, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      // April 13 in Bogotá, its last millisecond: an event of the system (no
      // user and no IP), out of the range.
      await event(db, {
        action: "ACCOUNT_CREATED",
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-14T04:59:59.999Z"),
      });
      // April 14, its first millisecond: a failed sign-in of an account that
      // does not exist, with no user and no entity.
      const failed = await event(db, {
        action: "LOGIN_FAILED",
        ip: OTHER_IP,
        detail: { motivo: "CUENTA_INEXISTENTE" },
        occurredAt: new Date("2031-04-14T05:00:00.000Z"),
      });
      // The system (the start-up script): no user and no IP (RI-18).
      const grace = await event(db, {
        action: "GRACE_PERIOD_CHANGED",
        entity: "periodo_gracia",
        entityId: 3,
        occurredAt: new Date("2031-04-14T10:00:00.000Z"),
      });
      const denied = await event(db, {
        action: "ACCESS_DENIED",
        userId: operator.id,
        ip: IP,
        detail: { metodo: "GET", ruta: "/api/tarifas" },
        occurredAt: new Date("2031-04-14T15:00:00.000Z"),
      });
      // April 15: two events at the same time, the second written later.
      const signedIn = await event(db, {
        action: "LOGIN_SUCCEEDED",
        userId: user.id,
        ip: IP,
        entity: "sesion",
        entityId: session.id,
        occurredAt: new Date("2031-04-15T13:00:00.000Z"),
      });
      const rate = await event(db, {
        action: "RATE_CHANGED",
        userId: user.id,
        ip: IP,
        entity: "tarifa",
        entityId: 7,
        occurredAt: new Date("2031-04-15T13:00:00.000Z"),
      });
      // The last millisecond of April 15 in Bogotá, and the first of April 16,
      // out of the range.
      const deactivated = await event(db, {
        action: "ACCOUNT_DEACTIVATED",
        userId: user.id,
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-16T04:59:59.999Z"),
      });
      await event(db, {
        action: "PASSWORD_CHANGED",
        userId: operator.id,
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-16T05:00:00.000Z"),
      });
      const before = await db.auditEvent.count();

      const response = await getLog(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({
        eventos: [
          {
            id: deactivated.id.toString(),
            accion: "CUENTA_DESACTIVADA",
            ocurridoEn: "2031-04-16T04:59:59.999Z",
            usuario: { id: user.id, nombre: "Usuaria de la bitácora" },
            ip: IP,
            entidad: "usuario",
            entidadId: operator.id,
            referencia: "Operador de la bitácora",
            detalle: null,
          },
          {
            id: rate.id.toString(),
            accion: "TARIFA_CAMBIADA",
            ocurridoEn: "2031-04-15T13:00:00.000Z",
            usuario: { id: user.id, nombre: "Usuaria de la bitácora" },
            ip: IP,
            entidad: "tarifa",
            entidadId: 7,
            referencia: null,
            detalle: null,
          },
          {
            id: signedIn.id.toString(),
            accion: "INICIO_SESION_EXITOSO",
            ocurridoEn: "2031-04-15T13:00:00.000Z",
            usuario: { id: user.id, nombre: "Usuaria de la bitácora" },
            ip: IP,
            entidad: "sesion",
            entidadId: session.id,
            referencia: null,
            detalle: null,
          },
          {
            id: denied.id.toString(),
            accion: "ACCESO_DENEGADO",
            ocurridoEn: "2031-04-14T15:00:00.000Z",
            usuario: { id: operator.id, nombre: "Operador de la bitácora" },
            ip: IP,
            entidad: null,
            entidadId: null,
            referencia: null,
            detalle: { metodo: "GET", ruta: "/api/tarifas" },
          },
          {
            id: grace.id.toString(),
            accion: "PERIODO_GRACIA_CAMBIADO",
            ocurridoEn: "2031-04-14T10:00:00.000Z",
            usuario: null,
            ip: null,
            entidad: "periodo_gracia",
            entidadId: 3,
            referencia: null,
            detalle: null,
          },
          {
            id: failed.id.toString(),
            accion: "INICIO_SESION_FALLIDO",
            ocurridoEn: "2031-04-14T05:00:00.000Z",
            usuario: null,
            ip: OTHER_IP,
            entidad: null,
            entidadId: null,
            referencia: null,
            detalle: { motivo: "CUENTA_INEXISTENTE" },
          },
        ],
        hayMas: false,
      });
      // Data model 4.1, discarded events: the query itself is not logged.
      expect(await db.auditEvent.count()).toBe(before);
    });
  });

  // The record each event is about, in words: the plate or the code of a stay,
  // or the name of an account. Any other record (a session, a rate, the
  // spaces) is only its table and its id.
  it("names the stay or the account of each event, not the account that acted", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      await closeCurrentVersions(db);
      const ratesFrom = new Date(Date.now() - 60 * 60 * 1000);
      const car = await setRate(db, {
        vehicleType: "CAR",
        valuePerMinute: 230,
        createdById: user.id,
        now: ratesFrom,
      });
      const bicycle = await setRate(db, {
        vehicleType: "BICYCLE",
        valuePerMinute: 10,
        createdById: user.id,
        now: ratesFrom,
      });
      const grace = await setGracePeriod(db, { minutes: 5, createdById: user.id, now: ratesFrom });
      if (!car.ok || !bicycle.ok || !grace.ok) throw new Error("setup failed");
      // The entries write their events, as in the app.
      for (const [vehicleType, plate, time] of [
        ["CAR", "BIT123", "2031-04-14T13:00:00.000Z"],
        ["BICYCLE", undefined, "2031-04-14T14:00:00.000Z"],
      ] as const) {
        const entry = await registerEntry(db, {
          plate,
          vehicleType,
          color: "Gris",
          userId: operator.id,
          ip: IP,
          now: new Date(time),
        });
        if (!entry.ok) throw new Error("setup failed");
      }
      const code = await db.stay.findFirstOrThrow({ where: { vehicleType: "BICYCLE" } });
      // The administrator reactivates the operator, the operator fails to sign
      // in (the account exists, nobody acted), the spaces change and a session
      // starts.
      await event(db, {
        action: "ACCOUNT_REACTIVATED",
        userId: user.id,
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-14T15:00:00.000Z"),
      });
      await event(db, {
        action: "LOGIN_FAILED",
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        detail: { motivo: "CREDENCIALES_INVALIDAS" },
        occurredAt: new Date("2031-04-14T16:00:00.000Z"),
      });
      await event(db, {
        action: "CAPACITY_CHANGED",
        userId: user.id,
        ip: IP,
        entity: "cupo",
        entityId: operator.id,
        occurredAt: new Date("2031-04-14T17:00:00.000Z"),
      });
      await event(db, {
        action: "LOGIN_SUCCEEDED",
        userId: operator.id,
        ip: IP,
        entity: "sesion",
        entityId: code.id,
        occurredAt: new Date("2031-04-14T18:00:00.000Z"),
      });

      const response = await getLog(app, "?desde=2031-04-14&hasta=2031-04-14", cookie);

      expect(response.status).toBe(200);
      expect(
        response.body.eventos.map((evento: { accion: string; referencia: string | null }) => [
          evento.accion,
          evento.referencia,
        ]),
      ).toEqual([
        ["INICIO_SESION_EXITOSO", null],
        ["CUPO_CAMBIADO", null],
        ["INICIO_SESION_FALLIDO", "Operador de la bitácora"],
        ["CUENTA_REACTIVADA", "Operador de la bitácora"],
        ["INGRESO_REGISTRADO", code.plate],
        ["INGRESO_REGISTRADO", "BIT123"],
      ]);
      expect(code.plate).toMatch(/^B[1-9][0-9]*$/);
    });
  });

  it("answers an empty list for days without events", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getLog(app, "?desde=2031-05-30&hasta=2031-06-01", cookie);

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ eventos: [], hayMas: false });
    });
  });

  // The 500 events bound the answer, so the range has no maximum (FR-19). It
  // starts in 2031: the local database may keep events of today.
  it("accepts a range of many years", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");
      await failedSignIns(db, 1, "2031-04-14T15:00:00.000Z");

      const response = await getLog(app, "?desde=2031-01-01&hasta=2099-12-31", cookie);

      expect(response.status).toBe(200);
      expect(response.body.eventos).toHaveLength(1);
    });
  });

  it("answers the 500 most recent events of a day, and says there are more", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");
      await failedSignIns(db, 501, "2031-04-14T15:00:00.000Z");

      const response = await getLog(app, "?desde=2031-04-14&hasta=2031-04-14", cookie);

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(true);
      expect(response.body.eventos).toHaveLength(500);
      // The newest is the 501st, 500 seconds after the first, which is left out.
      expect(response.body.eventos[0].ocurridoEn).toBe("2031-04-14T15:08:20.000Z");
      expect(response.body.eventos[499].ocurridoEn).toBe("2031-04-14T15:00:01.000Z");
    });
  });

  it("does not say there are more with exactly 500 events", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");
      await failedSignIns(db, 500, "2031-04-14T15:00:00.000Z");

      const response = await getLog(app, "?desde=2031-04-14&hasta=2031-04-14", cookie);

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(false);
      expect(response.body.eventos).toHaveLength(500);
    });
  });

  it("filters by action, within the days", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      const denied = (userId: number, time: string) =>
        event(db, {
          action: "ACCESS_DENIED",
          userId,
          ip: IP,
          detail: { metodo: "GET", ruta: "/api/tarifas" },
          occurredAt: new Date(time),
        });
      const first = await denied(operator.id, "2031-04-14T15:00:00.000Z");
      const second = await denied(user.id, "2031-04-15T15:00:00.000Z");
      // Another day, and another action of the same day.
      await denied(operator.id, "2031-04-16T15:00:00.000Z");
      await failedSignIns(db, 1, "2031-04-15T16:00:00.000Z");

      const response = await getLog(
        app,
        "?desde=2031-04-14&hasta=2031-04-15&accion=ACCESO_DENEGADO",
        cookie,
      );

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(false);
      expect(response.body.eventos.map((evento: { id: string }) => evento.id)).toEqual([
        second.id.toString(),
        first.id.toString(),
      ]);
    });
  });

  // The filter goes to the database: the 500 most recent are of that action.
  it("finds the events of an action behind 500 more recent ones of other actions", async () => {
    await withApp(async (app, db) => {
      const { operator, cookie } = await setUp(db, "ADMINISTRATOR");
      await event(db, {
        action: "PASSWORD_CHANGED",
        userId: operator.id,
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-14T14:00:00.000Z"),
      });
      await failedSignIns(db, 501, "2031-04-14T15:00:00.000Z");

      const response = await getLog(
        app,
        "?desde=2031-04-14&hasta=2031-04-14&accion=CONTRASENA_CAMBIADA",
        cookie,
      );

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(false);
      expect(response.body.eventos).toHaveLength(1);
      expect(response.body.eventos[0].accion).toBe("CONTRASENA_CAMBIADA");
    });
  });

  it("accepts each of the 18 actions", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      for (const accion of ACTIONS) {
        const response = await getLog(
          app,
          `?desde=2031-04-14&hasta=2031-04-15&accion=${accion}`,
          cookie,
        );

        expect(response.status, accion).toBe(200);
        expect(response.body, accion).toEqual({ eventos: [], hayMas: false });
      }
    });
  });

  // The user is the account that acted (usuario_id), not the account an event
  // is about: a failed sign-in or a deactivation of an operator is not his.
  it("filters by the account that acted, within the days, alone or with an action", async () => {
    await withApp(async (app, db) => {
      const { user, operator, cookie } = await setUp(db, "ADMINISTRATOR");
      const denied = await event(db, {
        action: "ACCESS_DENIED",
        userId: operator.id,
        ip: IP,
        detail: { metodo: "GET", ruta: "/api/tarifas" },
        occurredAt: new Date("2031-04-14T15:00:00.000Z"),
      });
      const changed = await event(db, {
        action: "PASSWORD_CHANGED",
        userId: operator.id,
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-15T15:00:00.000Z"),
      });
      // About the operator, by the administrator or by nobody.
      await event(db, {
        action: "ACCOUNT_DEACTIVATED",
        userId: user.id,
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        occurredAt: new Date("2031-04-15T16:00:00.000Z"),
      });
      await event(db, {
        action: "LOGIN_FAILED",
        ip: IP,
        entity: "usuario",
        entityId: operator.id,
        detail: { motivo: "CUENTA_DESACTIVADA" },
        occurredAt: new Date("2031-04-15T17:00:00.000Z"),
      });
      // The operator, another day.
      await event(db, {
        action: "ACCESS_DENIED",
        userId: operator.id,
        ip: IP,
        detail: { metodo: "GET", ruta: "/api/tarifas" },
        occurredAt: new Date("2031-04-16T15:00:00.000Z"),
      });
      const ids = (response: request.Response) =>
        response.body.eventos.map((evento: { id: string }) => evento.id);

      const alone = await getLog(
        app,
        `?desde=2031-04-14&hasta=2031-04-15&usuario=${operator.id}`,
        cookie,
      );
      const withAction = await getLog(
        app,
        `?desde=2031-04-14&hasta=2031-04-15&accion=ACCESO_DENEGADO&usuario=${operator.id}`,
        cookie,
      );

      expect(alone.status).toBe(200);
      expect(ids(alone)).toEqual([changed.id.toString(), denied.id.toString()]);
      expect(alone.body.eventos[0].usuario).toEqual({
        id: operator.id,
        nombre: "Operador de la bitácora",
      });
      expect(withAction.status).toBe(200);
      expect(ids(withAction)).toEqual([denied.id.toString()]);
    });
  });

  // The filter goes to the database: the 500 most recent are of that account.
  it("finds the events of an account behind 500 more recent ones without an account", async () => {
    await withApp(async (app, db) => {
      const { operator, cookie } = await setUp(db, "ADMINISTRATOR");
      await event(db, {
        action: "ACCESS_DENIED",
        userId: operator.id,
        ip: IP,
        detail: { metodo: "GET", ruta: "/api/tarifas" },
        occurredAt: new Date("2031-04-14T14:00:00.000Z"),
      });
      await failedSignIns(db, 501, "2031-04-14T15:00:00.000Z");

      const response = await getLog(
        app,
        `?desde=2031-04-14&hasta=2031-04-14&usuario=${operator.id}`,
        cookie,
      );

      expect(response.status).toBe(200);
      expect(response.body.hayMas).toBe(false);
      expect(response.body.eventos).toHaveLength(1);
      expect(response.body.eventos[0].usuario.id).toBe(operator.id);
    });
  });

  it("answers an empty list for an account that does not exist", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");
      await failedSignIns(db, 1, "2031-04-14T15:00:00.000Z");

      const response = await getLog(
        app,
        "?desde=2031-04-14&hasta=2031-04-15&usuario=2147483647",
        cookie,
      );

      expect(response.status).toBe(200);
      expect(response.body).toEqual({ eventos: [], hayMas: false });
    });
  });

  it("answers 401 NO_AUTENTICADO without a session, before validating the range", async () => {
    await withApp(async (app) => {
      const valid = await getLog(app, "?desde=2031-04-14&hasta=2031-04-15");
      const invalid = await getLog(app, "?desde=2031-02-30");

      expect(valid.status).toBe(401);
      expect(valid.body.error.codigo).toBe("NO_AUTENTICADO");
      expect(invalid.status).toBe(401);
    });
  });

  // Requirements, section 1.2: the log is only the administrator's.
  it("answers an operator 403, before validating the range, and logs ACCESO_DENEGADO without the query", async () => {
    await withApp(async (app, db) => {
      const { user, cookie } = await setUp(db, "OPERATOR");

      const valid = await getLog(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);
      const invalid = await getLog(app, "?desde=2031-02-30", cookie);

      expect(valid.status).toBe(403);
      expect(valid.body).toEqual({
        error: { codigo: "ACCESO_DENEGADO", mensaje: "No tienes permiso para esta acción." },
      });
      expect(invalid.status).toBe(403);
      const events = await db.auditEvent.findMany({
        where: { action: "ACCESS_DENIED", userId: user.id },
      });
      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({ detail: { metodo: "GET", ruta: URL }, ip: IP });
    });
  });

  // RI-16: the log waits, like every route after the sign-in.
  it("answers 403 CAMBIO_CONTRASENA_PENDIENTE to an administrator who must change the password", async () => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR", { mustChangePassword: true });

      const response = await getLog(app, "?desde=2031-04-14&hasta=2031-04-15", cookie);

      expect(response.status).toBe(403);
      expect(response.body.error.codigo).toBe("CAMBIO_CONTRASENA_PENDIENTE");
    });
  });

  it.each(INVALID_QUERIES)("rejects %s with 400 ENTRADA_INVALIDA", async (_case, query) => {
    await withApp(async (app, db) => {
      const { cookie } = await setUp(db, "ADMINISTRATOR");

      const response = await getLog(app, query, cookie);

      expect(response.status).toBe(400);
      expect(response.body).toEqual(INVALID_INPUT);
    });
  });

  // NFR-12: the log is read-only in the app. No route changes or deletes an
  // event; parkapp_app cannot either (permissions.test.ts).
  it.each(["put", "patch", "delete"] as const)(
    "has no %s route: 404, and the event does not change",
    async (method) => {
      await withApp(async (app, db) => {
        const { user, cookie } = await setUp(db, "ADMINISTRATOR");
        const recorded = await event(db, {
          action: "ACCESS_DENIED",
          userId: user.id,
          ip: IP,
          detail: { metodo: "GET", ruta: "/api/tarifas" },
          occurredAt: new Date("2031-04-14T15:00:00.000Z"),
        });
        const before = await db.auditEvent.count();

        for (const url of [URL, `${URL}/${recorded.id}`]) {
          const response = await request(app)
            [method](url)
            .set("Origin", ORIGIN)
            .set("Cookie", cookie)
            .set("X-Forwarded-For", IP)
            .send({ accion: "INGRESO_REGISTRADO", detalle: null });

          expect(response.status).toBe(404);
          expect(response.body.error.codigo).toBe("NO_ENCONTRADO");
        }
        expect(await db.auditEvent.count()).toBe(before);
        expect(await db.auditEvent.findUnique({ where: { id: recorded.id } })).toEqual(recorded);
      });
    },
  );
});

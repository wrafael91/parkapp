import { afterAll, describe, expect, it } from "vitest";
import { config } from "./config.js";
import { createPrismaClient } from "./db.js";

const prisma = createPrismaClient(config.databaseUrl);

class Rollback extends Error {}

// Runs one statement as parkapp_app and always rolls back.
async function runAsApp(sql: string): Promise<void> {
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SET LOCAL ROLE parkapp_app");
      await tx.$executeRawUnsafe(sql);
      throw new Rollback();
    });
  } catch (error) {
    if (!(error instanceof Rollback)) throw error;
  }
}

afterAll(async () => {
  await prisma.$disconnect();
});

describe("parkapp_app privileges (NFR-12)", () => {
  it("can read and insert in the audit log", async () => {
    await expect(runAsApp("SELECT * FROM evento_auditoria")).resolves.toBeUndefined();
    await expect(
      runAsApp("INSERT INTO evento_auditoria (accion) VALUES ('INICIO_SESION_FALLIDO')"),
    ).resolves.toBeUndefined();
  });

  it("cannot update or delete the audit log", async () => {
    await expect(runAsApp("UPDATE evento_auditoria SET ip = 'x'")).rejects.toThrow(/permission denied/);
    await expect(runAsApp("DELETE FROM evento_auditoria")).rejects.toThrow(/permission denied/);
  });

  it("can read the legal cap but not change it (BR-15)", async () => {
    await expect(runAsApp("SELECT * FROM tope_legal")).resolves.toBeUndefined();
    await expect(runAsApp("UPDATE tope_legal SET valor_minuto = 1")).rejects.toThrow(/permission denied/);
    await expect(
      runAsApp(
        "INSERT INTO tope_legal (tipo_vehiculo, valor_minuto, con_sello_oro, norma, vigente_desde) VALUES ('CARRO', 1, false, 'x', now())",
      ),
    ).rejects.toThrow(/permission denied/);
  });

  // WHERE false checks the column privileges without touching existing stays, which
  // the integrity constraints (S3-03) would reject.
  it("can update a stay's exit data but not its entry data (BR-17)", async () => {
    await expect(runAsApp("UPDATE estadia SET estado = 'CERRADA' WHERE false")).resolves.toBeUndefined();
    await expect(runAsApp("UPDATE estadia SET placa = 'XXX000' WHERE false")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("can insert and close a cap version, but not edit or delete it (RI-08)", async () => {
    await expect(
      runAsApp(
        "INSERT INTO tope_periodo (horas, valor, creado_por_id) SELECT 12, 11000, id FROM usuario WHERE false",
      ),
    ).resolves.toBeUndefined();
    await expect(
      runAsApp("UPDATE tope_periodo SET vigente_hasta = now() WHERE false"),
    ).resolves.toBeUndefined();
    await expect(runAsApp("UPDATE tope_periodo SET valor = 1 WHERE false")).rejects.toThrow(
      /permission denied/,
    );
    await expect(runAsApp("DELETE FROM tope_periodo WHERE false")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("can insert and close a spaces version, but not edit or delete it (RI-08)", async () => {
    await expect(
      runAsApp(
        "INSERT INTO cupo (tipo_vehiculo, cupos, creado_por_id) SELECT 'CARRO', 30, id FROM usuario WHERE false",
      ),
    ).resolves.toBeUndefined();
    await expect(
      runAsApp("UPDATE cupo SET vigente_hasta = now() WHERE false"),
    ).resolves.toBeUndefined();
    await expect(runAsApp("UPDATE cupo SET cupos = 99 WHERE false")).rejects.toThrow(
      /permission denied/,
    );
    await expect(runAsApp("UPDATE cupo SET tipo_vehiculo = 'MOTO' WHERE false")).rejects.toThrow(
      /permission denied/,
    );
    await expect(runAsApp("DELETE FROM cupo WHERE false")).rejects.toThrow(/permission denied/);
  });

  // setval needs UPDATE on the sequence and RESTART needs its owner, so the app cannot
  // hand out a bicycle code a second time (RI-22).
  it("can take the next bicycle code, but not reset the sequence (RI-22)", async () => {
    await expect(runAsApp("SELECT nextval('codigo_bicicleta_seq')")).resolves.toBeUndefined();
    await expect(runAsApp("SELECT setval('codigo_bicicleta_seq', 1)")).rejects.toThrow(
      /permission denied/,
    );
    await expect(runAsApp("ALTER SEQUENCE codigo_bicicleta_seq RESTART")).rejects.toThrow(
      /must be owner/,
    );
  });

  it("cannot change the cap a stay entered with (BR-11)", async () => {
    await expect(runAsApp("UPDATE estadia SET tope_periodo_id = NULL WHERE false")).rejects.toThrow(
      /permission denied/,
    );
  });

  it("cannot create objects in the schema", async () => {
    await expect(runAsApp("CREATE TABLE intrusion (id int)")).rejects.toThrow(/permission denied/);
  });
});

describe("privilege guard", () => {
  it("every model table grants SELECT to parkapp_app", async () => {
        const tablesWithoutPrivileges = await prisma.$queryRaw<{ tablename: string }[]>`
        SELECT tablename FROM pg_tables
        WHERE schemaname = 'public'
            AND tablename <> '_prisma_migrations'
            AND NOT has_table_privilege('parkapp_app', format('%I.%I', schemaname, tablename), 'SELECT')
    `;
    expect(tablesWithoutPrivileges).toEqual([]);
  });

  it("_prisma_migrations grants nothing to parkapp_app", async () => {
    const [row] = await prisma.$queryRaw<{ has_any: boolean }[]>`
      SELECT has_table_privilege(
        'parkapp_app', 'public._prisma_migrations',
        'SELECT, INSERT, UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER'
      ) AS has_any
    `;
    expect(row?.has_any).toBe(false);
  });
});

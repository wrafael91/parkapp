import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import AuditLog from "./AuditLog.tsx";
import { jsonResponse, stubFetch } from "./test-helpers.ts";

// Only Date is faked, so userEvent keeps its real timers. 03:30 UTC on November
// 16 is 22:30 on November 15 in Bogotá: a page that used UTC would ask for the
// 16th.
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

afterEach(() => {
  vi.useRealTimers();
});

// Events as GET /api/bitacora answers them (ADR 0008), newest first: a sign-in,
// a failed sign-in, where nobody was signed in but there is an IP, and the
// first administrator created by the deployment script, with neither a user
// nor an IP (RI-18).
const SIGN_IN = {
  id: "290",
  accion: "INICIO_SESION_EXITOSO",
  ocurridoEn: "2026-11-16T01:52:10.000Z",
  usuario: { id: 1, nombre: "William Manchabajoy" },
  ip: "181.50.10.20",
  entidad: "sesion",
  entidadId: 88,
  referencia: null,
  detalle: null,
};
const FAILED_SIGN_IN = {
  id: "289",
  accion: "INICIO_SESION_FALLIDO",
  ocurridoEn: "2026-11-16T01:50:00.000Z",
  usuario: null,
  ip: "181.50.10.20",
  entidad: "usuario",
  entidadId: 2,
  referencia: "Operador de Prueba",
  detalle: { motivo: "CREDENCIALES_INVALIDAS" },
};
const SYSTEM = {
  id: "1",
  accion: "CUENTA_CREADA",
  ocurridoEn: "2026-11-15T12:00:00.000Z",
  usuario: null,
  ip: null,
  entidad: "usuario",
  entidadId: 1,
  referencia: "William Manchabajoy",
  detalle: null,
};
const NONE = { eventos: [], hayMas: false };
const INTERNAL_ERROR = {
  error: { codigo: "ERROR_INTERNO", mensaje: "Ocurrió un error inesperado." },
};
// The accounts as GET /api/usuarios answers them, oldest first.
const ACCOUNTS = {
  usuarios: [
    {
      id: 1,
      nombre: "William Manchabajoy",
      correo: "admin@rolopark.com",
      rol: "ADMINISTRADOR",
      activa: true,
      creadaEn: "2026-11-01T12:00:00.000Z",
    },
    {
      id: 2,
      nombre: "Ana Pérez",
      correo: "ana@rolopark.com",
      rol: "OPERADOR",
      activa: false,
      creadaEn: "2026-11-02T12:00:00.000Z",
    },
    {
      id: 3,
      nombre: "Carlos Ruiz",
      correo: "carlos@rolopark.com",
      rol: "OPERADOR",
      activa: true,
      creadaEn: "2026-11-03T12:00:00.000Z",
    },
  ],
};

function renderAuditLog(onSessionEnded = vi.fn()) {
  render(<AuditLog onSessionEnded={onSessionEnded} />);
}

// The screen asks for today's events and then for the accounts of the user
// filter, so the accounts are the second answer. A name is also an option of
// that filter, so the tests look for it in a cell.
function stubLog(first: Response | Error, ...rest: (Response | Error)[]) {
  return stubFetch(first, jsonResponse(200, ACCOUNTS), ...rest);
}

// The URLs of the requests to the log, without the one for the accounts.
function logRequests(fetchMock: ReturnType<typeof stubFetch>) {
  return fetchMock.mock.calls
    .map(([url]) => String(url))
    .filter((url) => url.startsWith("/api/bitacora"));
}

// The cells of each row of the table, without the header.
function rows() {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    );
}

// The value of a date field of the range.
function dateValue(label: "Desde" | "Hasta") {
  return (screen.getByLabelText(label) as HTMLInputElement).value;
}

describe("audit log of a range of days (FR-19)", () => {
  it.each([
    [
      "after 19:00 in Bogotá, already the next day in UTC",
      "2026-11-16T03:30:00.000Z",
      "2026-11-15",
    ],
    [
      "after midnight in Bogotá, still the day before in California",
      "2026-11-16T07:30:00.000Z",
      "2026-11-16",
    ],
  ])("opens with today in Bogotá %s", async (_case, now, today) => {
    setNow(now);
    const fetchMock = stubLog(jsonResponse(200, NONE));
    renderAuditLog();
    await screen.findByText("No hay eventos con esos filtros.");
    screen.getByRole("heading", { name: "Bitácora" });
    // A relative URL and no credentials (docs/modelo-amenazas.md, 7.3).
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/bitacora?desde=${today}&hasta=${today}`);
    expect(init).not.toHaveProperty("credentials");
    expect(dateValue("Desde")).toBe(today);
    expect(dateValue("Hasta")).toBe(today);
  });

  it("shows each event with its time in Bogotá, who acted, the action, what it is about, its detail and the IP", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    stubLog(jsonResponse(200, { eventos: [SIGN_IN, FAILED_SIGN_IN, SYSTEM], hayMas: false }));
    renderAuditLog();
    await screen.findByText("Sistema");
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Fecha y hora",
      "Usuario",
      "Acción",
      "Sobre",
      "Detalle",
      "IP",
    ]);
    expect(rows()).toEqual([
      [
        "15/11/2026 20:52",
        "William Manchabajoy",
        "Inicio de sesión",
        "Sesión",
        "—",
        "181.50.10.20",
      ],
      // Nobody signed in, but the request came from an IP.
      [
        "15/11/2026 20:50",
        "—",
        "Inicio de sesión fallido",
        "Operador de Prueba",
        "Contraseña incorrecta",
        "181.50.10.20",
      ],
      // Neither a user nor an IP: the deployment script (RI-18).
      ["15/11/2026 07:00", "Sistema", "Cuenta creada", "William Manchabajoy", "—", "—"],
    ]);
    expect(screen.queryByText(/500 eventos más recientes/)).toBeNull();
  });

  it("says when only the 500 most recent are shown", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    stubLog(jsonResponse(200, { eventos: [SIGN_IN], hayMas: true }));
    renderAuditLog();
    expect(
      await screen.findByText(
        "Se muestran los 500 eventos más recientes. Acorta las fechas o elige una acción o un usuario para ver los demás.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText("No hay eventos con esos filtros.")).toBeNull();
  });

  it.each([
    ["fails", jsonResponse(500, INTERNAL_ERROR)],
    ["cannot be reached", new TypeError("Failed to fetch")],
  ])("says so when the server %s", async (_case, answer) => {
    stubLog(answer);
    renderAuditLog();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("No se pudo cargar la bitácora.");
  });

  it("goes back to sign in when the session ended", async () => {
    const onSessionEnded = vi.fn();
    stubLog(jsonResponse(401, { error: { codigo: "NO_AUTENTICADO", mensaje: "x" } }));
    renderAuditLog(onSessionEnded);
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });
});

describe("range of days of the audit log (FR-19)", () => {
  it("searches with the range that was chosen", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const fetchMock = stubLog(
      jsonResponse(200, NONE),
      jsonResponse(200, { eventos: [SIGN_IN], hayMas: false }),
    );
    const user = userEvent.setup();
    renderAuditLog();
    await screen.findByText("No hay eventos con esos filtros.");
    // An earlier Desde leaves Hasta as it was.
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-11-10" } });
    expect(dateValue("Hasta")).toBe("2026-11-15");
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    await screen.findByRole("cell", { name: "William Manchabajoy" });
    expect(logRequests(fetchMock)[1]).toBe("/api/bitacora?desde=2026-11-10&hasta=2026-11-15");
  });

  it.each([
    ["Desde is later than Hasta", "2026-11-15", "2026-11-20"],
    ["Hasta is empty", "", "2026-11-12"],
  ])("moves Hasta to Desde when %s", async (_case, hasta, desde) => {
    setNow("2026-11-16T03:30:00.000Z");
    stubLog(jsonResponse(200, NONE));
    renderAuditLog();
    await screen.findByText("No hay eventos con esos filtros.");
    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: hasta } });
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: desde } });
    expect(dateValue("Desde")).toBe(desde);
    expect(dateValue("Hasta")).toBe(desde);
  });

  it.each([
    ["an empty Desde", "Desde", "", "Elige las dos fechas."],
    ["an empty Hasta", "Hasta", "", "Elige las dos fechas."],
    ["Desde after Hasta", "Hasta", "2026-11-10", "«Desde» no puede ser posterior a «Hasta»."],
  ])("rejects %s without asking the API", async (_case, field, value, message) => {
    setNow("2026-11-16T03:30:00.000Z");
    const fetchMock = stubLog(jsonResponse(200, NONE));
    const user = userEvent.setup();
    renderAuditLog();
    await screen.findByText("No hay eventos con esos filtros.");
    fireEvent.change(screen.getByLabelText(field), { target: { value } });
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(logRequests(fetchMock)).toHaveLength(1);
  });
});

// FR-19: one action as the database stores it, chosen by its name in Spanish
// (docs/modelo-datos.md, 4.1).
describe("action filter of the audit log (FR-19)", () => {
  it("lists the 18 actions by name and searches by the chosen one", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const fetchMock = stubLog(jsonResponse(200, NONE), jsonResponse(200, NONE));
    const user = userEvent.setup();
    renderAuditLog();
    await screen.findByText("No hay eventos con esos filtros.");
    const action = screen.getByLabelText("Acción") as HTMLSelectElement;
    expect(action.value).toBe("");
    expect([...action.options].map((option) => [option.value, option.text])).toEqual([
      ["", "Todas"],
      ["INICIO_SESION_EXITOSO", "Inicio de sesión"],
      ["INICIO_SESION_FALLIDO", "Inicio de sesión fallido"],
      ["ACCESO_DENEGADO", "Acceso denegado"],
      ["INGRESO_REGISTRADO", "Ingreso"],
      ["INGRESO_RECHAZADO_PLACA_ACTIVA", "Ingreso rechazado (placa activa)"],
      ["INGRESO_RECHAZADO_SIN_CUPO", "Ingreso rechazado (sin cupo)"],
      ["SALIDA_REGISTRADA", "Salida"],
      ["ESTADIA_ANULADA", "Estadía anulada"],
      ["ESTADIA_CORREGIDA", "Estadía corregida"],
      ["TARIFA_CAMBIADA", "Tarifa cambiada"],
      ["PERIODO_GRACIA_CAMBIADO", "Periodo de gracia cambiado"],
      ["TOPE_PERIODO_CAMBIADO", "Tope por periodo cambiado"],
      ["CUPO_CAMBIADO", "Cupos cambiados"],
      ["CUENTA_CREADA", "Cuenta creada"],
      ["CUENTA_DESACTIVADA", "Cuenta desactivada"],
      ["CUENTA_REACTIVADA", "Cuenta reactivada"],
      ["CONTRASENA_RESTABLECIDA", "Contraseña restablecida"],
      ["CONTRASENA_CAMBIADA", "Contraseña cambiada"],
    ]);
    await user.selectOptions(action, "Acceso denegado");
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    await vi.waitFor(() => expect(logRequests(fetchMock)).toHaveLength(2));
    expect(logRequests(fetchMock)[1]).toBe(
      "/api/bitacora?desde=2026-11-15&hasta=2026-11-15&accion=ACCESO_DENEGADO",
    );
  });
});

// FR-19: the account that acted (usuario_id), chosen by its name from GET
// /api/usuarios, which is also only for an administrator (A-53).
describe("user filter of the audit log (FR-19)", () => {
  it("lists every account by name, marks the deactivated ones and searches by the chosen one", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const fetchMock = stubLog(jsonResponse(200, NONE), jsonResponse(200, NONE));
    const user = userEvent.setup();
    renderAuditLog();
    await screen.findByRole("option", { name: "Ana Pérez (desactivada)" });
    const account = screen.getByLabelText("Usuario") as HTMLSelectElement;
    expect(fetchMock.mock.calls[1][0]).toBe("/api/usuarios");
    expect(account.disabled).toBe(false);
    expect([...account.options].map((option) => [option.value, option.text])).toEqual([
      ["", "Todos"],
      ["2", "Ana Pérez (desactivada)"],
      ["3", "Carlos Ruiz"],
      ["1", "William Manchabajoy"],
    ]);
    await user.selectOptions(screen.getByLabelText("Acción"), "Salida");
    await user.selectOptions(account, "Carlos Ruiz");
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    await vi.waitFor(() => expect(logRequests(fetchMock)).toHaveLength(2));
    expect(logRequests(fetchMock)[1]).toBe(
      "/api/bitacora?desde=2026-11-15&hasta=2026-11-15&accion=SALIDA_REGISTRADA&usuario=3",
    );
  });

  it.each([
    ["fails", jsonResponse(500, INTERNAL_ERROR)],
    ["cannot be reached", new TypeError("Failed to fetch")],
  ])(
    "disables the user filter and keeps searching when the list of accounts %s",
    async (_case, answer) => {
      setNow("2026-11-16T03:30:00.000Z");
      const fetchMock = stubFetch(jsonResponse(200, NONE), answer, jsonResponse(200, NONE));
      const user = userEvent.setup();
      renderAuditLog();
      expect(await screen.findByText("No se pudo cargar la lista de usuarios.")).toBeTruthy();
      expect((screen.getByLabelText("Usuario") as HTMLSelectElement).disabled).toBe(true);
      await user.click(screen.getByRole("button", { name: "Buscar" }));
      await vi.waitFor(() => expect(logRequests(fetchMock)).toHaveLength(2));
      expect(logRequests(fetchMock)[1]).toBe("/api/bitacora?desde=2026-11-15&hasta=2026-11-15");
    },
  );

  it("goes back to sign in when the session ended while asking for the accounts", async () => {
    const onSessionEnded = vi.fn();
    stubFetch(
      jsonResponse(200, NONE),
      jsonResponse(401, { error: { codigo: "NO_AUTENTICADO", mensaje: "x" } }),
    );
    renderAuditLog(onSessionEnded);
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });
});

// An event of the administrator, with what changes from one case to another.
function adminEvent(id: string, fields: Record<string, unknown>) {
  return { ...SIGN_IN, id, ...fields };
}

// FR-19: the record each event is about, in words, and its detail as stored,
// which never holds passwords or tokens (RI-14).
describe("what each event of the audit log is about and its detail (FR-19)", () => {
  it("shows the plate or the code of a stay, the name of an account or the kind of record", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const events = [
      adminEvent("10", { accion: "INGRESO_REGISTRADO", entidad: "estadia", referencia: "TST311" }),
      adminEvent("9", { accion: "SALIDA_REGISTRADA", entidad: "estadia", referencia: "B4" }),
      adminEvent("8", {
        accion: "CUENTA_DESACTIVADA",
        entidad: "usuario",
        referencia: "Ana Pérez",
      }),
      // The API did not find the account: its kind, as for the other records.
      adminEvent("7", { accion: "CUENTA_REACTIVADA", entidad: "usuario", referencia: null }),
      adminEvent("6", { accion: "TARIFA_CAMBIADA", entidad: "tarifa" }),
      adminEvent("5", { accion: "PERIODO_GRACIA_CAMBIADO", entidad: "periodo_gracia" }),
      adminEvent("4", { accion: "TOPE_PERIODO_CAMBIADO", entidad: "tope_periodo" }),
      adminEvent("3", { accion: "CUPO_CAMBIADO", entidad: "cupo" }),
      adminEvent("2", { accion: "INICIO_SESION_EXITOSO", entidad: "sesion" }),
      // A denied access is about no record.
      adminEvent("1", {
        accion: "ACCESO_DENEGADO",
        entidad: null,
        entidadId: null,
        detalle: { metodo: "GET", ruta: "/api/bitacora" },
      }),
    ];
    stubLog(jsonResponse(200, { eventos: events, hayMas: false }));
    renderAuditLog();
    await screen.findByText("TST311");
    expect(rows().map((cells) => cells[3])).toEqual([
      "TST311",
      "B4",
      "Ana Pérez",
      "Cuenta",
      "Tarifa",
      "Periodo de gracia",
      "Tope por periodo",
      "Cupos",
      "Sesión",
      "—",
    ]);
  });

  it.each([
    ["CREDENCIALES_INVALIDAS", "Contraseña incorrecta"],
    ["CUENTA_DESACTIVADA", "Cuenta desactivada"],
    ["CUENTA_BLOQUEADA", "Cuenta bloqueada"],
    ["CUENTA_INEXISTENTE", "Cuenta inexistente"],
  ])("says why a sign-in failed: %s", async (motivo, words) => {
    setNow("2026-11-16T03:30:00.000Z");
    stubLog(
      jsonResponse(200, {
        eventos: [{ ...FAILED_SIGN_IN, detalle: { motivo } }],
        hayMas: false,
      }),
    );
    renderAuditLog();
    await screen.findByText("Operador de Prueba");
    expect(rows()[0][4]).toBe(words);
  });

  it("shows the method and the path of a denied access, and any other detail as key: value", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const events = [
      adminEvent("4", {
        accion: "ACCESO_DENEGADO",
        usuario: { id: 2, nombre: "Operador de Prueba" },
        entidad: null,
        entidadId: null,
        detalle: { metodo: "GET", ruta: "/api/bitacora" },
      }),
      adminEvent("3", {
        accion: "INGRESO_RECHAZADO_PLACA_ACTIVA",
        entidad: "estadia",
        referencia: "TST311",
        detalle: { color: "Rojo", marca: "Mazda", tipo_vehiculo: "CARRO" },
      }),
      // A bicycle has no plate, and a vehicle may have no brand.
      adminEvent("2", {
        accion: "INGRESO_RECHAZADO_SIN_CUPO",
        entidad: "cupo",
        detalle: { color: "Azul", marca: null, placa: null, dentro: 12 },
      }),
      adminEvent("1", {
        accion: "ESTADIA_CORREGIDA",
        entidad: "estadia",
        referencia: "TST310",
        detalle: { estadia_cerrada: 41 },
      }),
    ];
    stubLog(jsonResponse(200, { eventos: events, hayMas: false }));
    renderAuditLog();
    await screen.findByText("TST311");
    expect(rows().map((cells) => cells[4])).toEqual([
      "GET /api/bitacora",
      "color: Rojo · marca: Mazda · tipo_vehiculo: CARRO",
      "color: Azul · marca: — · placa: — · dentro: 12",
      "estadia_cerrada: 41",
    ]);
  });
});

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

function renderAuditLog(onSessionEnded = vi.fn()) {
  render(<AuditLog onSessionEnded={onSessionEnded} />);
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
    const fetchMock = stubFetch(jsonResponse(200, NONE));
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

  it("shows each event with its time in Bogotá, who acted, the name of the action and the IP", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    stubFetch(jsonResponse(200, { eventos: [SIGN_IN, FAILED_SIGN_IN, SYSTEM], hayMas: false }));
    renderAuditLog();
    await screen.findByText("William Manchabajoy");
    expect(screen.getAllByRole("columnheader").map((header) => header.textContent)).toEqual([
      "Fecha y hora",
      "Usuario",
      "Acción",
      "IP",
    ]);
    expect(rows()).toEqual([
      ["15/11/2026 20:52", "William Manchabajoy", "Inicio de sesión", "181.50.10.20"],
      // Nobody signed in, but the request came from an IP.
      ["15/11/2026 20:50", "—", "Inicio de sesión fallido", "181.50.10.20"],
      // Neither a user nor an IP: the deployment script (RI-18).
      ["15/11/2026 07:00", "Sistema", "Cuenta creada", "—"],
    ]);
    expect(screen.queryByText(/500 eventos más recientes/)).toBeNull();
  });

  it("says when only the 500 most recent are shown", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    stubFetch(jsonResponse(200, { eventos: [SIGN_IN], hayMas: true }));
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
    stubFetch(answer);
    renderAuditLog();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("No se pudo cargar la bitácora.");
  });

  it("goes back to sign in when the session ended", async () => {
    const onSessionEnded = vi.fn();
    stubFetch(jsonResponse(401, { error: { codigo: "NO_AUTENTICADO", mensaje: "x" } }));
    renderAuditLog(onSessionEnded);
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });
});

describe("range of days of the audit log (FR-19)", () => {
  it("searches with the range that was chosen", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const fetchMock = stubFetch(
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
    await screen.findByText("William Manchabajoy");
    expect(fetchMock.mock.calls[1][0]).toBe("/api/bitacora?desde=2026-11-10&hasta=2026-11-15");
  });

  it.each([
    ["Desde is later than Hasta", "2026-11-15", "2026-11-20"],
    ["Hasta is empty", "", "2026-11-12"],
  ])("moves Hasta to Desde when %s", async (_case, hasta, desde) => {
    setNow("2026-11-16T03:30:00.000Z");
    stubFetch(jsonResponse(200, NONE));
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
    const fetchMock = stubFetch(jsonResponse(200, NONE));
    const user = userEvent.setup();
    renderAuditLog();
    await screen.findByText("No hay eventos con esos filtros.");
    fireEvent.change(screen.getByLabelText(field), { target: { value } });
    await user.click(screen.getByRole("button", { name: "Buscar" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// FR-19: one action as the database stores it, chosen by its name in Spanish
// (docs/modelo-datos.md, 4.1).
describe("action filter of the audit log (FR-19)", () => {
  it("lists the 18 actions by name and searches by the chosen one", async () => {
    setNow("2026-11-16T03:30:00.000Z");
    const fetchMock = stubFetch(jsonResponse(200, NONE), jsonResponse(200, NONE));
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
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(fetchMock.mock.calls[1][0]).toBe(
      "/api/bitacora?desde=2026-11-15&hasta=2026-11-15&accion=ACCESO_DENEGADO",
    );
  });
});

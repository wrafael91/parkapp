import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import History from "./History.tsx";
import { jsonResponse, stubFetch } from "./test-helpers.ts";

// The correction of an exit registered to the wrong stay as the administrator
// goes through it, from History (FR-22, US-10). Only Date is faked, so userEvent
// keeps its real timers: History opens with the 15th, today in Bogotá.
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// The car TST130 (entry 19:02 in Bogotá) shows as closed at 20:02 with receipt
// N.º 8 for $11.000, but the vehicle that left was the motorcycle TST13A.
const CLOSED_BY_MISTAKE = {
  id: 30,
  placa: "TST130",
  tipoVehiculo: "CARRO",
  color: "Azul",
  marca: "Kia",
  horaIngreso: "2026-11-16T00:02:00.000Z",
  horaSalida: "2026-11-16T01:02:00.000Z",
  estado: "CERRADA",
  comprobante: { consecutivo: 8, total: 11_000 },
};
const LIST = { estadias: [CLOSED_BY_MISTAKE], hayMas: false };

// The vehicles inside, as GET /api/estadias?estado=ACTIVA answers them: the
// motorcycle entered at 19:30, and the bicycle B7 at 20:10, after the exit.
const MOTORCYCLE = {
  id: 31,
  placa: "TST13A",
  tipoVehiculo: "MOTO",
  color: "Negro",
  marca: null,
  horaIngreso: "2026-11-16T00:30:00.000Z",
};
const LATE_BICYCLE = {
  id: 33,
  placa: "B7",
  tipoVehiculo: "BICICLETA",
  color: "Rojo",
  marca: null,
  horaIngreso: "2026-11-16T01:10:00.000Z",
};
const INSIDE = { estadias: [LATE_BICYCLE, MOTORCYCLE] };

// The motorcycle's new receipt, as POST /api/estadias/30/correccion-salida
// answers it: 32 minutes at $161 = $5.152, rounded down to $5.150 (ADR 0008).
const CORRECTED = {
  consecutivo: 41,
  estadiaId: 31,
  placa: "TST13A",
  tipoVehiculo: "MOTO",
  horaIngreso: MOTORCYCLE.horaIngreso,
  horaSalida: CLOSED_BY_MISTAKE.horaSalida,
  minutosCompletos: 32,
  valorMinuto: 161,
  topePeriodo: null,
  subtotal: 5_152,
  descuentoTope: 0,
  ajusteRedondeo: 2,
  total: 5_150,
  reemplazaA: 30,
  comprobanteAnulado: { consecutivo: 8, total: 11_000 },
};

// The history after the correction: the car inside again, its voided stay and
// the motorcycle closed.
const AFTER = {
  estadias: [
    { ...CLOSED_BY_MISTAKE, id: 32, horaSalida: null, estado: "ACTIVA", comprobante: null },
    { ...CLOSED_BY_MISTAKE, estado: "ANULADA" },
    {
      ...MOTORCYCLE,
      horaSalida: CLOSED_BY_MISTAKE.horaSalida,
      estado: "CERRADA",
      comprobante: { consecutivo: 41, total: 5_150 },
    },
  ],
  hayMas: false,
};

function renderHistory(onSessionEnded = vi.fn()) {
  setNow("2026-11-16T03:30:00.000Z");
  render(<History onSessionEnded={onSessionEnded} canVoid />);
}

// Each term of the panel or the receipt with its value.
function fields() {
  const values = screen.getAllByRole("definition");
  return screen
    .getAllByRole("term")
    .map((term, index) => [term.textContent, values[index].textContent]);
}

async function startCorrection(user: UserEvent) {
  await user.click(await screen.findByRole("button", { name: "Corregir salida de TST130" }));
}

// Chooses the motorcycle, writes the reason and saves, as a person would.
async function chooseMotorcycle(user: UserEvent) {
  await user.selectOptions(await screen.findByLabelText("Vehículo que salió"), "31");
  await user.type(screen.getByLabelText("Motivo"), "La salida era de la moto");
  await user.click(screen.getByRole("button", { name: "Guardar corrección" }));
}

describe("form to correct an exit (FR-22)", () => {
  it("shows the stay closed by mistake and says what happens to its receipt", async () => {
    stubFetch(jsonResponse(200, LIST), jsonResponse(200, INSIDE));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    screen.getByRole("heading", { name: "Corregir salida" });
    expect(fields()).toEqual([
      ["Placa", "TST130"],
      ["Tipo", "Carro"],
      ["Ingreso", "15/11/2026 19:02"],
      ["Salida", "15/11/2026 20:02"],
    ]);
    screen.getByText(
      "El comprobante N.º 8 por $11.000 queda anulado, TST130 vuelve a aparecer dentro y el vehículo que elijas sale a esta hora con un comprobante nuevo.",
    );
    expect(screen.queryByRole("heading", { name: "Historial" })).toBeNull();
  });

  it("lists the vehicles inside that entered before that exit, and none chosen", async () => {
    const fetchMock = stubFetch(jsonResponse(200, LIST), jsonResponse(200, INSIDE));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    const list = (await screen.findByLabelText("Vehículo que salió")) as HTMLSelectElement;
    // RI-05: the bicycle entered after the exit, so it could not be the one that left.
    expect(
      within(list)
        .getAllByRole("option")
        .map((option) => option.textContent),
    ).toEqual(["Elige el vehículo", "TST13A · Moto · ingreso 15/11/2026 19:30"]);
    expect(list.value).toBe("");
    expect(list.required).toBe(true);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/estadias?estado=ACTIVA", {
      signal: expect.any(AbortSignal),
    });
  });

  it("says so when no vehicle inside could be the one that left, and only lets cancel", async () => {
    stubFetch(jsonResponse(200, LIST), jsonResponse(200, { estadias: [LATE_BICYCLE] }));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await screen.findByText(
      "No hay vehículos dentro que hayan entrado antes de esta salida: ninguno pudo ser el que salió.",
    );
    expect(screen.queryByRole("button", { name: "Guardar corrección" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    screen.getByRole("heading", { name: "Historial" });
  });

  it("says so when the vehicles inside cannot be loaded", async () => {
    stubFetch(jsonResponse(200, LIST), jsonResponse(500, {}));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "No se pudieron cargar los vehículos dentro. Cancela e intenta de nuevo.",
    );
    expect(screen.queryByRole("button", { name: "Guardar corrección" })).toBeNull();
  });

  it("sends the stay that left and the reason, with the default fetch", async () => {
    const fetchMock = stubFetch(
      jsonResponse(200, LIST),
      jsonResponse(200, INSIDE),
      jsonResponse(201, CORRECTED),
    );
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await chooseMotorcycle(user);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(3));
    // No time is sent: the server copies the exit (BR-16). No credentials
    // (docs/modelo-amenazas.md, 7.3).
    expect(fetchMock).toHaveBeenLastCalledWith("/api/estadias/30/correccion-salida", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ estadiaSalida: 31, motivo: "La salida era de la moto" }),
    });
  });

  it("goes back to the history without asking when canceled", async () => {
    const fetchMock = stubFetch(jsonResponse(200, LIST), jsonResponse(200, INSIDE));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await screen.findByLabelText("Vehículo que salió");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    screen.getByRole("heading", { name: "Historial" });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("corrected exit (FR-22, BR-17)", () => {
  it("shows the new receipt of the vehicle that left and what to settle outside the system", async () => {
    stubFetch(jsonResponse(200, LIST), jsonResponse(200, INSIDE), jsonResponse(201, CORRECTED));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await chooseMotorcycle(user);
    const receipt = (await screen.findByRole("heading", { name: "Comprobante N.º 41" }))
      .parentElement!;
    within(receipt).getByText("Reemplaza al comprobante N.º 8");
    within(receipt).getByText("TST13A");
    const summary = screen.getByRole("status");
    expect(summary.textContent).toBe(
      "Salida corregida: salió TST13A y TST130 vuelve a estar dentro. El comprobante N.º 8 por $11.000 quedó anulado; el nuevo es por $5.150. Devuelve $5.850 fuera del sistema.",
    );
    // Only the receipt is printed (styles/receipt.css): the summary is outside it.
    expect(receipt.contains(summary)).toBe(false);
  });

  it("goes back to the history and asks for it again when the receipt is closed", async () => {
    const fetchMock = stubFetch(
      jsonResponse(200, LIST),
      jsonResponse(200, INSIDE),
      jsonResponse(201, CORRECTED),
      jsonResponse(200, AFTER),
    );
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await chooseMotorcycle(user);
    await user.click(await screen.findByRole("button", { name: "Cerrar" }));
    await screen.findByText("N.º 41 · $5.150");
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/estadias?desde=2026-11-15&hasta=2026-11-15", {
      signal: undefined,
    });
    screen.getByText("N.º 8 · Anulado");
  });
});

describe("rejected correction of an exit", () => {
  it.each([
    [
      "one of the stays changed meanwhile",
      jsonResponse(409, { error: { codigo: "ESTADIA_CAMBIADA", mensaje: "x" } }),
      "Una de las estadías cambió mientras tanto: puede que ya se haya registrado una salida, anulado o corregido. Revísalas y vuelve a intentarlo.",
    ],
    [
      "a stay does not exist",
      jsonResponse(404, { error: { codigo: "NO_ENCONTRADO", mensaje: "x" } }),
      "La estadía no existe.",
    ],
  ])(
    "goes back to the history, says so and asks for it again when %s",
    async (_case, answer, message) => {
      const fetchMock = stubFetch(
        jsonResponse(200, LIST),
        jsonResponse(200, INSIDE),
        answer,
        jsonResponse(200, AFTER),
      );
      const user = userEvent.setup();
      renderHistory();
      await startCorrection(user);
      await chooseMotorcycle(user);
      await waitFor(() =>
        expect(screen.queryByRole("heading", { name: "Corregir salida" })).toBeNull(),
      );
      expect(screen.getByRole("alert").textContent).toBe(message);
      await screen.findByText("N.º 41 · $5.150");
      expect(fetchMock).toHaveBeenCalledTimes(4);
    },
  );

  it.each([
    [
      "INGRESO_POSTERIOR",
      400,
      "El vehículo elegido entró después de esa salida: no pudo ser el que salió.",
    ],
    [
      "PLACA_ACTIVA",
      409,
      "La placa del vehículo que sigue dentro ya tiene otra estadía activa. Anula primero ese ingreso repetido.",
    ],
    ["ENTRADA_INVALIDA", 400, "Elige el vehículo que salió y escribe el motivo."],
  ])("keeps what was chosen and says why for %s", async (codigo, status, message) => {
    stubFetch(
      jsonResponse(200, LIST),
      jsonResponse(200, INSIDE),
      jsonResponse(status, { error: { codigo, mensaje: "x" } }),
    );
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await chooseMotorcycle(user);
    expect((await screen.findByRole("alert")).textContent).toBe(message);
    screen.getByRole("heading", { name: "Corregir salida" });
    expect((screen.getByLabelText("Vehículo que salió") as HTMLSelectElement).value).toBe("31");
    expect((screen.getByLabelText("Motivo") as HTMLInputElement).value).toBe(
      "La salida era de la moto",
    );
  });

  it("asks to sign in again when the session ended", async () => {
    const onSessionEnded = vi.fn();
    stubFetch(
      jsonResponse(200, LIST),
      jsonResponse(200, INSIDE),
      jsonResponse(401, { error: { codigo: "NO_AUTENTICADO", mensaje: "x" } }),
    );
    const user = userEvent.setup();
    renderHistory(onSessionEnded);
    await startCorrection(user);
    await chooseMotorcycle(user);
    await waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });
});

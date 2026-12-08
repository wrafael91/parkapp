import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import History from "./History.tsx";
import { jsonResponse, stubFetch } from "./test-helpers.ts";

// The correction of a closed stay as the administrator goes through it, from
// History (FR-21, US-10). Only Date is faked, so userEvent keeps its real timers:
// History opens with the 15th, today in Bogotá.
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

// A motorcycle that left with receipt N.º 8: 5 minutes at $161 = $805, rounded
// down to $800. 00:42 UTC on November 16 is 19:42 on November 15 in Bogotá.
const CLOSED = {
  id: 30,
  placa: "TST13A",
  tipoVehiculo: "MOTO",
  color: "Azul",
  marca: "Yamaha",
  horaIngreso: "2026-11-16T00:42:22.000Z",
  horaSalida: "2026-11-16T00:47:26.000Z",
  estado: "CERRADA",
  comprobante: { consecutivo: 8, total: 800 },
};
const LIST = { estadias: [CLOSED], hayMas: false };

// It was a car: the new receipt, as POST /api/estadias/30/correccion answers it,
// charges 5 minutes at $230 (ADR 0008).
const CORRECTED = {
  consecutivo: 41,
  estadiaId: 32,
  placa: "TST133",
  tipoVehiculo: "CARRO",
  horaIngreso: CLOSED.horaIngreso,
  horaSalida: CLOSED.horaSalida,
  minutosCompletos: 5,
  valorMinuto: 230,
  topePeriodo: null,
  subtotal: 1150,
  descuentoTope: 0,
  ajusteRedondeo: 0,
  total: 1150,
  reemplazaA: 30,
  comprobanteAnulado: { consecutivo: 8, total: 800 },
};

// The history after the correction: the replacement and the voided stay.
const AFTER = {
  estadias: [
    {
      ...CLOSED,
      id: 32,
      placa: "TST133",
      tipoVehiculo: "CARRO",
      comprobante: { consecutivo: 41, total: 1150 },
    },
    { ...CLOSED, estado: "ANULADA" },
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
  await user.click(await screen.findByRole("button", { name: "Corregir estadía de TST13A" }));
}

// Types the right plate and type and the reason, and saves, as a person would.
async function correctToCar(user: UserEvent) {
  const plate = screen.getByLabelText("Placa");
  await user.clear(plate);
  await user.type(plate, "TST133");
  await user.selectOptions(screen.getByLabelText("Tipo de vehículo"), "CARRO");
  await user.type(screen.getByLabelText("Motivo"), "Era un carro");
  await user.click(screen.getByRole("button", { name: "Guardar corrección" }));
}

describe("correction form of a closed stay (FR-21)", () => {
  it("fills in the current data, shows both times and says the receipt is voided and a new one issued", async () => {
    stubFetch(jsonResponse(200, LIST));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    screen.getByRole("heading", { name: "Corregir estadía" });
    expect(fields()).toEqual([
      ["Ingreso", "15/11/2026 19:42"],
      ["Salida", "15/11/2026 19:47"],
    ]);
    screen.getByText(
      "El comprobante N.º 8 por $800 queda anulado y se emite uno nuevo con el cobro recalculado.",
    );
    expect((screen.getByLabelText("Placa") as HTMLInputElement).value).toBe("TST13A");
    expect((screen.getByLabelText("Tipo de vehículo") as HTMLSelectElement).value).toBe("MOTO");
    expect((screen.getByLabelText("Color") as HTMLInputElement).value).toBe("Azul");
    expect((screen.getByLabelText("Marca (opcional)") as HTMLInputElement).value).toBe("Yamaha");
    expect((screen.getByLabelText("Motivo") as HTMLInputElement).value).toBe("");
  });

  it("takes the place of the history, and goes back without asking when canceled", async () => {
    const fetchMock = stubFetch(jsonResponse(200, LIST));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    expect(screen.queryByRole("heading", { name: "Historial" })).toBeNull();
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    screen.getByRole("heading", { name: "Historial" });
    screen.getByText("TST13A");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("sends the corrected data, the reason and the state it showed, with the default fetch", async () => {
    const fetchMock = stubFetch(jsonResponse(200, LIST), jsonResponse(201, CORRECTED));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await correctToCar(user);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // The state it showed stops the correction if the stay changed since; the
    // server copies the times (BR-16). No credentials (docs/modelo-amenazas.md, 7.3).
    expect(fetchMock).toHaveBeenLastCalledWith("/api/estadias/30/correccion", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        placa: "TST133",
        tipoVehiculo: "CARRO",
        color: "Azul",
        marca: "Yamaha",
        motivo: "Era un carro",
        estado: "CERRADA",
      }),
    });
  });
});

describe("corrected closed stay (FR-21, BR-17)", () => {
  it("shows the new receipt, which receipt it replaces and what to settle outside the system", async () => {
    stubFetch(jsonResponse(200, LIST), jsonResponse(201, CORRECTED));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await correctToCar(user);
    const receipt = (await screen.findByRole("heading", { name: "Comprobante N.º 41" }))
      .parentElement!;
    within(receipt).getByText("Reemplaza al comprobante N.º 8");
    expect(fields()).toEqual([
      ["Placa", "TST133"],
      ["Tipo", "Carro"],
      ["Ingreso", "15/11/2026 19:42:22"],
      ["Salida", "15/11/2026 19:47:26"],
      ["Minutos cobrados", "5"],
      ["Tarifa por minuto", "$230"],
      ["Subtotal", "$1.150"],
      ["Ajuste por redondeo", "$0"],
      ["Total (IVA incluido)", "$1.150"],
    ]);
    const summary = screen.getByRole("status");
    expect(summary.textContent).toBe(
      "Estadía corregida: TST133. El comprobante N.º 8 por $800 quedó anulado; el nuevo es por $1.150. Cobra $350 fuera del sistema.",
    );
    // Only the receipt is printed (styles/receipt.css): the summary is outside it.
    expect(receipt.contains(summary)).toBe(false);
  });

  it.each([
    ["less", 500, "el nuevo es por $500. Devuelve $300 fuera del sistema."],
    ["the same", 800, "el nuevo es por $800. El valor no cambió."],
  ])("says so when the new receipt charges %s", async (_case, total, end) => {
    stubFetch(jsonResponse(200, LIST), jsonResponse(201, { ...CORRECTED, total }));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await correctToCar(user);
    expect((await screen.findByRole("status")).textContent?.endsWith(end)).toBe(true);
  });

  it("prints the new receipt with the browser", async () => {
    const print = vi.fn();
    vi.stubGlobal("print", print);
    stubFetch(jsonResponse(200, LIST), jsonResponse(201, CORRECTED));
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await correctToCar(user);
    await user.click(await screen.findByRole("button", { name: "Imprimir" }));
    expect(print).toHaveBeenCalledTimes(1);
  });

  it("goes back to the history and asks for it again when the receipt is closed", async () => {
    const fetchMock = stubFetch(
      jsonResponse(200, LIST),
      jsonResponse(201, CORRECTED),
      jsonResponse(200, AFTER),
    );
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await correctToCar(user);
    await user.click(await screen.findByRole("button", { name: "Cerrar" }));
    await screen.findByText("TST133");
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock).toHaveBeenLastCalledWith("/api/estadias?desde=2026-11-15&hasta=2026-11-15", {
      signal: undefined,
    });
    screen.getByText("N.º 8 · Anulado");
    screen.getByText("N.º 41 · $1.150");
  });
});

describe("rejected correction of a closed stay", () => {
  it.each([
    [
      "changed meanwhile",
      jsonResponse(409, { error: { codigo: "ESTADIA_CAMBIADA", mensaje: "x" } }),
      "La estadía cambió mientras tanto: puede que ya se haya anulado o corregido. Revísala y vuelve a intentarlo.",
    ],
    [
      "does not exist",
      jsonResponse(404, { error: { codigo: "NO_ENCONTRADO", mensaje: "x" } }),
      "La estadía no existe.",
    ],
  ])(
    "goes back to the history, says so and asks for it again when the stay %s",
    async (_case, answer, message) => {
      const fetchMock = stubFetch(jsonResponse(200, LIST), answer, jsonResponse(200, AFTER));
      const user = userEvent.setup();
      renderHistory();
      await startCorrection(user);
      await correctToCar(user);
      await waitFor(() =>
        expect(screen.queryByRole("heading", { name: "Corregir estadía" })).toBeNull(),
      );
      expect(screen.getByRole("alert").textContent).toBe(message);
      await screen.findByText("TST133");
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it("keeps what was typed and says why when nothing changed", async () => {
    stubFetch(
      jsonResponse(200, LIST),
      jsonResponse(400, { error: { codigo: "SIN_CAMBIOS", mensaje: "x" } }),
    );
    const user = userEvent.setup();
    renderHistory();
    await startCorrection(user);
    await correctToCar(user);
    expect((await screen.findByRole("alert")).textContent).toBe(
      "La corrección no cambia ningún dato.",
    );
    screen.getByRole("heading", { name: "Corregir estadía" });
    expect((screen.getByLabelText("Placa") as HTMLInputElement).value).toBe("TST133");
  });
});

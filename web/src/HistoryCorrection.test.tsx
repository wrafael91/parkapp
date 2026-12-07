import { render, screen, waitFor } from "@testing-library/react";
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

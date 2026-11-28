import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import Collection from "./Collection.tsx";
import { jsonResponse, stubFetch } from "./test-helpers.ts";

// Only Date is faked, so userEvent keeps its real timers. 03:30 UTC on November
// 23 is 22:30 on November 22 in Bogotá: a page that used UTC would ask for the
// 23rd.
function setNow(iso: string) {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(iso));
}

afterEach(() => {
  vi.useRealTimers();
});

// The collection summary as the API answers it (ADR 0008).
const ZERO = { valor: 0, vehiculos: 0 };
const ONE_DAY = {
  desde: "2026-11-22",
  hasta: "2026-11-22",
  total: { valor: 9_600, vehiculos: 3 },
  porTipoVehiculo: [
    { tipoVehiculo: "CARRO", valor: 8_250, vehiculos: 2 },
    { tipoVehiculo: "MOTO", valor: 1_350, vehiculos: 1 },
  ],
  porOperador: [
    {
      id: 1,
      nombre: "William Manchabajoy",
      correo: "wrmp25@gmail.com",
      valor: 8_250,
      vehiculos: 2,
    },
    {
      id: 4,
      nombre: "Operador de prueba",
      correo: "operador.prueba@rolopark.com",
      valor: 1_350,
      vehiculos: 1,
    },
  ],
  porDia: [{ fecha: "2026-11-22", valor: 9_600, vehiculos: 3 }],
  anulados: { valor: 1_350, vehiculos: 1 },
};
const THREE_DAYS = {
  ...ONE_DAY,
  desde: "2026-11-20",
  hasta: "2026-11-22",
  porDia: [
    { fecha: "2026-11-20", valor: 2_087_000, vehiculos: 1 },
    { fecha: "2026-11-21", ...ZERO },
    { fecha: "2026-11-22", valor: 9_600, vehiculos: 3 },
  ],
};
const NOTHING = {
  desde: "2026-11-22",
  hasta: "2026-11-22",
  total: ZERO,
  porTipoVehiculo: [
    { tipoVehiculo: "CARRO", ...ZERO },
    { tipoVehiculo: "MOTO", ...ZERO },
  ],
  porOperador: [],
  porDia: [{ fecha: "2026-11-22", ...ZERO }],
  anulados: ZERO,
};
const INVALID = { error: { codigo: "ENTRADA_INVALIDA", mensaje: "x" } };

function renderCollection(onSessionEnded = vi.fn()) {
  render(<Collection onSessionEnded={onSessionEnded} />);
}

// The cells of each row of the table under a heading, without the header.
function rowsOf(heading: string) {
  const section = screen.getByRole("heading", { name: heading }).closest("section");
  if (section === null) throw new Error(`no section for ${heading}`);
  return within(section)
    .getAllByRole("row")
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole("cell")
        .map((cell) => cell.textContent),
    );
}

// The total of the period: what was collected and the vehicles.
function total() {
  return Object.fromEntries(
    screen
      .getAllByRole("term")
      .map((term) => [term.textContent, term.nextElementSibling?.textContent]),
  );
}

describe("collection of a period (US-15)", () => {
  it.each([
    [
      "after 19:00 in Bogotá, already the next day in UTC",
      "2026-11-23T03:30:00.000Z",
      "2026-11-22",
    ],
    [
      "after midnight in Bogotá, still the day before in California",
      "2026-11-23T07:30:00.000Z",
      "2026-11-23",
    ],
  ])("opens with today in Bogotá in both days %s", async (_case, now, today) => {
    setNow(now);
    const fetchMock = stubFetch(jsonResponse(200, NOTHING));
    renderCollection();
    await screen.findByText("Sin comprobantes anulados en el periodo.");
    // A relative URL and no credentials (docs/modelo-amenazas.md, 7.3).
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`/api/recaudo?desde=${today}&hasta=${today}`);
    expect(init).not.toHaveProperty("credentials");
    expect((screen.getByLabelText("Desde") as HTMLInputElement).value).toBe(today);
    expect((screen.getByLabelText("Hasta") as HTMLInputElement).value).toBe(today);
  });

  it("shows the total, the voided receipts apart and the tables by vehicle type and by operator", async () => {
    setNow("2026-11-23T03:30:00.000Z");
    stubFetch(jsonResponse(200, ONE_DAY));
    renderCollection();
    await screen.findByText("22/11/2026");
    expect(total()).toEqual({ Recaudado: "$9.600", Vehículos: "3" });
    expect(screen.getByText("1 comprobante anulado por $1.350: no se suma al total.")).toBeTruthy();
    expect(rowsOf("Por tipo de vehículo")).toEqual([
      ["Carro", "2", "$8.250"],
      ["Moto", "1", "$1.350"],
    ]);
    expect(rowsOf("Por operador")).toEqual([
      ["William Manchabajoy", "wrmp25@gmail.com", "2", "$8.250"],
      ["Operador de prueba", "operador.prueba@rolopark.com", "1", "$1.350"],
    ]);
    // One day: the table by day would repeat the total.
    expect(screen.queryByRole("heading", { name: "Por día" })).toBeNull();
  });

  it("shows every day of a longer period, also the days without exits", async () => {
    setNow("2026-11-23T03:30:00.000Z");
    stubFetch(jsonResponse(200, THREE_DAYS));
    renderCollection();
    await screen.findByText("Del 20/11/2026 al 22/11/2026");
    expect(rowsOf("Por día")).toEqual([
      ["vie 20/11/2026", "1", "$2.087.000"],
      ["sáb 21/11/2026", "0", "$0"],
      ["dom 22/11/2026", "3", "$9.600"],
    ]);
  });

  it.each([
    ["none", ZERO, "Sin comprobantes anulados en el periodo."],
    [
      "several",
      { valor: 8_500, vehiculos: 2 },
      "2 comprobantes anulados por $8.500: no se suman al total.",
    ],
  ])("says how many receipts were voided: %s", async (_case, anulados, message) => {
    setNow("2026-11-23T03:30:00.000Z");
    stubFetch(jsonResponse(200, { ...ONE_DAY, anulados }));
    renderCollection();
    expect(await screen.findByText(message)).toBeTruthy();
  });

  it("says when nobody registered an exit in the period", async () => {
    setNow("2026-11-23T03:30:00.000Z");
    stubFetch(jsonResponse(200, NOTHING));
    renderCollection();
    await screen.findByText("Nadie registró salidas en el periodo.");
    expect(total()).toEqual({ Recaudado: "$0", Vehículos: "0" });
    expect(rowsOf("Por tipo de vehículo")).toEqual([
      ["Carro", "0", "$0"],
      ["Moto", "0", "$0"],
    ]);
  });
});

describe("period of the summary", () => {
  it("asks for the days chosen", async () => {
    setNow("2026-11-23T03:30:00.000Z");
    const fetchMock = stubFetch(jsonResponse(200, NOTHING), jsonResponse(200, THREE_DAYS));
    const user = userEvent.setup();
    renderCollection();
    await screen.findByText("Sin comprobantes anulados en el periodo.");
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-11-20" } });
    await user.click(screen.getByRole("button", { name: "Consultar" }));
    await screen.findByText("Del 20/11/2026 al 22/11/2026");
    expect(fetchMock.mock.calls[1][0]).toBe("/api/recaudo?desde=2026-11-20&hasta=2026-11-22");
  });

  it("asks for both days without asking the API", async () => {
    setNow("2026-11-23T03:30:00.000Z");
    const fetchMock = stubFetch(jsonResponse(200, NOTHING));
    const user = userEvent.setup();
    renderCollection();
    await screen.findByText("Sin comprobantes anulados en el periodo.");
    fireEvent.change(screen.getByLabelText("Hasta"), { target: { value: "" } });
    await user.click(screen.getByRole("button", { name: "Consultar" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Elige el día de inicio y el de fin.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("asks to check the period when the API rejects it", async () => {
    setNow("2026-11-23T03:30:00.000Z");
    stubFetch(jsonResponse(200, NOTHING), jsonResponse(400, INVALID));
    const user = userEvent.setup();
    renderCollection();
    await screen.findByText("Sin comprobantes anulados en el periodo.");
    fireEvent.change(screen.getByLabelText("Desde"), { target: { value: "2026-10-01" } });
    await user.click(screen.getByRole("button", { name: "Consultar" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(
      "Revisa el periodo: el día de fin no puede ser anterior al de inicio, y el periodo puede tener hasta 31 días.",
    );
    expect(screen.queryByText("Sin comprobantes anulados en el periodo.")).toBeNull();
  });
});

describe("errors of the summary", () => {
  it.each([
    [
      "the user is not an administrator",
      jsonResponse(403, { error: { codigo: "ACCESO_DENEGADO", mensaje: "x" } }),
      "Solo un administrador puede ver el recaudo.",
    ],
    [
      "the server fails",
      jsonResponse(500, { error: { codigo: "ERROR_INTERNO", mensaje: "x" } }),
      "No se pudo cargar el recaudo.",
    ],
    [
      "the server cannot be reached",
      new TypeError("Failed to fetch"),
      "No se pudo cargar el recaudo.",
    ],
  ])("says so when %s", async (_case, answer, message) => {
    stubFetch(answer);
    renderCollection();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(message);
  });

  it("goes back to sign in when the session ended", async () => {
    const onSessionEnded = vi.fn();
    stubFetch(jsonResponse(401, { error: { codigo: "NO_AUTENTICADO", mensaje: "x" } }));
    renderCollection(onSessionEnded);
    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });
});

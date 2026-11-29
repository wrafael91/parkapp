import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import Stays from "./Stays.tsx";
import { jsonResponse, stubFetch } from "./test-helpers.ts";

// The exit as the operator goes through it, from the list of vehicles inside.
// 02:22 UTC on November 11 is 21:22 on November 10 in Bogotá.
const CAR = {
  id: 7,
  placa: "ABC123",
  tipoVehiculo: "CARRO",
  color: "Rojo",
  marca: null,
  horaIngreso: "2026-11-11T02:22:00.000Z",
};
const MOTORCYCLE = {
  id: 8,
  placa: "ABC12D",
  tipoVehiculo: "MOTO",
  color: "Negro",
  marca: "Yamaha",
  horaIngreso: "2026-11-11T02:24:00.000Z",
};
const BOTH = { estadias: [MOTORCYCLE, CAR] };
// The board of spaces, asked for after the list (Stays.tsx): without spaces, as
// in production before the administrator sets them.
const NO_SPACES = {
  cupos: [
    { tipoVehiculo: "CARRO", cupos: null, ocupados: 0, libres: null },
    { tipoVehiculo: "MOTO", cupos: null, ocupados: 0, libres: null },
  ],
};

// The demo example: 6 min 10 s at $230 with 5 minutes of grace. The receipt
// number is not the stay's id, so a page that showed the id would fail.
const RECEIPT = {
  consecutivo: 15,
  estadiaId: 7,
  placa: "ABC123",
  tipoVehiculo: "CARRO",
  horaIngreso: "2026-11-11T02:22:00.000Z",
  horaSalida: "2026-11-11T02:28:10.000Z",
  minutosCompletos: 6,
  valorMinuto: 230,
  topePeriodo: null,
  subtotal: 1380,
  descuentoTope: 0,
  ajusteRedondeo: 30,
  total: 1350,
};

function renderStays(onSessionEnded = vi.fn()) {
  render(<Stays onSessionEnded={onSessionEnded} />);
}

// The plate of each row of the list, without the header.
function plates() {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => within(row).getAllByRole("cell")[0].textContent);
}

// Each term of the panel or the receipt with its value.
function fields() {
  const values = screen.getAllByRole("definition");
  return screen
    .getAllByRole("term")
    .map((term, index) => [term.textContent, values[index].textContent]);
}

async function startExit(user: UserEvent, placa: string) {
  await user.click(await screen.findByRole("button", { name: `Registrar salida de ${placa}` }));
}

async function confirmExit(user: UserEvent) {
  await user.click(screen.getByRole("button", { name: "Confirmar salida" }));
}

// The panel goes away when the API answers, with the receipt or the list.
async function panelClosed() {
  await waitFor(() =>
    expect(screen.queryByRole("heading", { name: "Verificar salida" })).toBeNull(),
  );
}

describe("exit verification", () => {
  it("shows the entry data in place of the form and the list", async () => {
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    expect(screen.getByRole("heading", { name: "Verificar salida" })).toBeTruthy();
    // BR-04: the operator checks them against the vehicle that leaves.
    expect(fields()).toEqual([
      ["Placa", "ABC123"],
      ["Tipo", "Carro"],
      ["Color", "Rojo"],
      ["Marca", "—"],
      ["Ingreso", "10/11 21:22"],
    ]);
    expect(screen.queryByRole("heading", { name: "Registrar ingreso" })).toBeNull();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("goes back to the list without asking the server when canceled", async () => {
    const fetchMock = stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC12D");
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(plates()).toEqual(["ABC12D", "ABC123"]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("asks for the exit of that stay with the default fetch and no body", async () => {
    const fetchMock = stubFetch(
      jsonResponse(200, BOTH),
      jsonResponse(200, NO_SPACES),
      jsonResponse(201, RECEIPT),
    );
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await panelClosed();
    // The server sets the exit time and calculates the fee (BR-16, BR-11).
    // No credentials (docs/modelo-amenazas.md, 7.3).
    expect(fetchMock).toHaveBeenLastCalledWith("/api/estadias/7/salida", { method: "POST" });
  });

  it("disables the buttons until the API answers", async () => {
    const fetchMock = stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES));
    let answer!: (response: Response) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    const confirm = screen.getByRole("button", { name: "Confirmar salida" }) as HTMLButtonElement;
    const cancel = screen.getByRole("button", { name: "Cancelar" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(true);
    expect(cancel.disabled).toBe(true);
    answer(jsonResponse(201, RECEIPT));
    await panelClosed();
  });
});

describe("receipt", () => {
  it("shows the BR-14 fields, with the times in Bogotá", async () => {
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(201, RECEIPT));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await screen.findByRole("heading", { name: "Comprobante N.º 15" });
    expect(screen.getByText("RoloPark")).toBeTruthy();
    expect(fields()).toEqual([
      ["Placa", "ABC123"],
      ["Tipo", "Carro"],
      ["Ingreso", "10/11/2026 21:22:00"],
      ["Salida", "10/11/2026 21:28:10"],
      ["Minutos cobrados", "6"],
      ["Tarifa por minuto", "$230"],
      ["Subtotal", "$1.380"],
      ["Ajuste por redondeo", "−$30"],
      ["Total (IVA incluido)", "$1.350"],
    ]);
  });

  it("groups the thousands and shows a zero adjustment without a sign", async () => {
    // A motorcycle of more than six days that entered with no cap, at its own
    // rate, so a page with a fixed rate would fail.
    const long = {
      consecutivo: 16,
      estadiaId: 8,
      placa: "ABC12D",
      tipoVehiculo: "MOTO",
      horaIngreso: "2026-11-05T00:00:00.000Z",
      horaSalida: "2026-11-11T06:00:00.000Z",
      minutosCompletos: 9000,
      valorMinuto: 161,
      topePeriodo: null,
      subtotal: 1449000,
      descuentoTope: 0,
      ajusteRedondeo: 0,
      total: 1449000,
    };
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(201, long));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC12D");
    await confirmExit(user);
    await screen.findByRole("heading", { name: "Comprobante N.º 16" });
    expect(fields()).toEqual([
      ["Placa", "ABC12D"],
      ["Tipo", "Moto"],
      ["Ingreso", "04/11/2026 19:00:00"],
      ["Salida", "11/11/2026 01:00:00"],
      ["Minutos cobrados", "9.000"],
      ["Tarifa por minuto", "$161"],
      ["Subtotal", "$1.449.000"],
      ["Ajuste por redondeo", "$0"],
      ["Total (IVA incluido)", "$1.449.000"],
    ]);
  });

  // Case 12 of the business rules: 15 hours at $33 with lot B's cap of $11,000
  // every 12 hours. 18:00 on November 10 to 09:00 on November 11 in Bogotá.
  it("shows the cap and its discount when the cap lowered the fee (BR-14, BR-18)", async () => {
    const capped = {
      ...RECEIPT,
      horaIngreso: "2026-11-10T23:00:00.000Z",
      horaSalida: "2026-11-11T14:00:00.000Z",
      minutosCompletos: 900,
      valorMinuto: 33,
      topePeriodo: { horas: 12, valor: 11000 },
      subtotal: 29700,
      descuentoTope: 12760,
      ajusteRedondeo: 40,
      total: 16900,
    };
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(201, capped));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await screen.findByRole("heading", { name: "Comprobante N.º 15" });
    expect(fields().slice(4)).toEqual([
      ["Minutos cobrados", "900"],
      ["Tarifa por minuto", "$33"],
      ["Subtotal", "$29.700"],
      ["Tope por periodo ($11.000 cada 12 h)", "−$12.760"],
      ["Ajuste por redondeo", "−$40"],
      ["Total (IVA incluido)", "$16.900"],
    ]);
  });

  // Case 8: the stay entered with a cap that it did not reach, so the receipt
  // has no cap line. Passes from the start, on purpose.
  it("leaves the cap out when it did not lower the fee", async () => {
    const notReached = {
      ...RECEIPT,
      minutosCompletos: 333,
      valorMinuto: 33,
      topePeriodo: { horas: 12, valor: 11000 },
      subtotal: 10989,
      descuentoTope: 0,
      ajusteRedondeo: 39,
      total: 10950,
    };
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(201, notReached));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await screen.findByRole("heading", { name: "Comprobante N.º 15" });
    expect(fields().map(([term]) => term)).not.toContain("Tope por periodo ($11.000 cada 12 h)");
    expect(fields().slice(6)).toEqual([
      ["Subtotal", "$10.989"],
      ["Ajuste por redondeo", "−$39"],
      ["Total (IVA incluido)", "$10.950"],
    ]);
  });

  it("prints it with the browser", async () => {
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(201, RECEIPT));
    const print = vi.fn();
    vi.stubGlobal("print", print);
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await user.click(await screen.findByRole("button", { name: "Imprimir" }));
    expect(print).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("heading", { name: "Comprobante N.º 15" })).toBeTruthy();
  });

  it("goes back to the list without that vehicle when closed", async () => {
    const fetchMock = stubFetch(
      jsonResponse(200, BOTH),
      jsonResponse(200, NO_SPACES),
      jsonResponse(201, RECEIPT),
    );
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await user.click(await screen.findByRole("button", { name: "Cerrar" }));
    expect(plates()).toEqual(["ABC12D"]);
    // The list is not asked for again.
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe("exit from a search", () => {
  // BR-13: a lost ticket. The operator finds the vehicle by plate and goes
  // through the same exit (BR-04).
  it("registers the exit from a filtered row and keeps the search", async () => {
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(201, RECEIPT));
    const user = userEvent.setup();
    renderStays();
    await user.type(await screen.findByLabelText("Buscar por placa o código"), "abc");
    await startExit(user, "ABC123");
    await confirmExit(user);
    await user.click(await screen.findByRole("button", { name: "Cerrar" }));
    expect(plates()).toEqual(["ABC12D"]);
    expect((screen.getByLabelText("Buscar por placa o código") as HTMLInputElement).value).toBe(
      "abc",
    );
  });
});

describe("rejected exit", () => {
  // Criterion 11 of #116: an administrator may have corrected the stay while the
  // operator checked it, so the list and the board are asked for again and the
  // replacement shows in its place.
  it.each([
    [
      "the stay is not active",
      409,
      "ESTADIA_NO_ACTIVA",
      "La estadía ya no está activa: puede que ya se haya registrado su salida o que ya se haya corregido.",
    ],
    ["the stay does not exist", 404, "NO_ENCONTRADO", "La estadía no existe."],
  ])(
    "shows an alert and asks for the list and the board again when %s",
    async (_case, status, codigo, message) => {
      const rejected = { error: { codigo, mensaje: "Mensaje de la API." } };
      const replacement = { ...CAR, id: 12, placa: "ABC128" };
      const fetchMock = stubFetch(
        jsonResponse(200, BOTH),
        jsonResponse(200, NO_SPACES),
        jsonResponse(status, rejected),
        jsonResponse(200, { estadias: [MOTORCYCLE, replacement] }),
        jsonResponse(200, NO_SPACES),
      );
      const user = userEvent.setup();
      renderStays();
      await startExit(user, "ABC123");
      await confirmExit(user);
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(message);
      await screen.findByText("ABC128");
      expect(plates()).toEqual(["ABC12D", "ABC128"]);
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
        "/api/estadias?estado=ACTIVA",
        "/api/cupos",
        "/api/estadias/7/salida",
        "/api/estadias?estado=ACTIVA",
        "/api/cupos",
      ]);
    },
  );

  // Passes from the start, on purpose: the exit already took the row out.
  it("takes the row out right away, before the list comes back", async () => {
    const gone = { error: { codigo: "ESTADIA_NO_ACTIVA", mensaje: "Mensaje de la API." } };
    const fetchMock = stubFetch(
      jsonResponse(200, BOTH),
      jsonResponse(200, NO_SPACES),
      jsonResponse(409, gone),
    );
    // The list is asked for again but has not come back yet.
    fetchMock.mockReturnValueOnce(new Promise(() => {}));
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    await screen.findByRole("alert");
    expect(plates()).toEqual(["ABC12D"]);
  });

  it("goes back to sign in when the session ended", async () => {
    const onSessionEnded = vi.fn();
    const ended = { error: { codigo: "NO_AUTENTICADO", mensaje: "No hay una sesión activa." } };
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), jsonResponse(401, ended));
    const user = userEvent.setup();
    renderStays(onSessionEnded);
    await startExit(user, "ABC123");
    await confirmExit(user);
    await waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
  });

  it.each([
    ["fails", jsonResponse(500, { error: { codigo: "ERROR_INTERNO", mensaje: "Error." } })],
    ["cannot be reached", new TypeError("Failed to fetch")],
  ])("keeps the panel and shows a general error when the server %s", async (_case, answer) => {
    stubFetch(jsonResponse(200, BOTH), jsonResponse(200, NO_SPACES), answer);
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "ABC123");
    await confirmExit(user);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("No se pudo registrar la salida. Intenta de nuevo.");
    const confirm = screen.getByRole("button", { name: "Confirmar salida" }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
    await user.click(screen.getByRole("button", { name: "Cancelar" }));
    expect(plates()).toEqual(["ABC12D", "ABC123"]);
  });
});

// BR-20: a bicycle's code is not a plate, so the panel and the receipt call it
// Código and show it in its own style.
describe("exit of a bicycle (BR-20)", () => {
  const BICYCLE = {
    id: 10,
    placa: "B24",
    tipoVehiculo: "BICICLETA",
    color: "Azul",
    marca: "GW",
    horaIngreso: "2026-11-11T02:26:00.000Z",
  };
  const BICYCLE_RECEIPT = {
    ...RECEIPT,
    consecutivo: 16,
    estadiaId: 10,
    placa: "B24",
    tipoVehiculo: "BICICLETA",
    horaIngreso: "2026-11-11T02:26:00.000Z",
    horaSalida: "2026-11-11T03:03:00.000Z",
    minutosCompletos: 37,
    valorMinuto: 10,
    subtotal: 370,
    ajusteRedondeo: 20,
    total: 350,
  };

  it("shows Código and the bicycle style in the verification and in the receipt", async () => {
    stubFetch(
      jsonResponse(200, { estadias: [BICYCLE, CAR] }),
      jsonResponse(200, NO_SPACES),
      jsonResponse(201, BICYCLE_RECEIPT),
    );
    const user = userEvent.setup();
    renderStays();
    await startExit(user, "B24");
    expect(fields()).toEqual([
      ["Código", "B24"],
      ["Tipo", "Bicicleta"],
      ["Color", "Azul"],
      ["Marca", "GW"],
      ["Ingreso", "10/11 21:26"],
    ]);
    expect(screen.getByText("B24").className).toBe("plate plate-bicycle plate-large");

    await confirmExit(user);
    await screen.findByRole("heading", { name: "Comprobante N.º 16" });
    expect(fields()).toEqual([
      ["Código", "B24"],
      ["Tipo", "Bicicleta"],
      ["Ingreso", "10/11/2026 21:26:00"],
      ["Salida", "10/11/2026 22:03:00"],
      ["Minutos cobrados", "37"],
      ["Tarifa por minuto", "$10"],
      ["Subtotal", "$370"],
      ["Ajuste por redondeo", "−$20"],
      ["Total (IVA incluido)", "$350"],
    ]);
    expect(screen.getByText("B24").className).toBe("plate plate-bicycle");
  });
});

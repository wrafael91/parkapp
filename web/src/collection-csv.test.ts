import { describe, expect, it } from "vitest";
import {
  type ComprobanteRecaudo,
  collectionCsv,
  collectionFileName,
  type Recaudo,
} from "./collection-csv.ts";

// The summary and the detail as the API answers them (ADR 0008).
const ZERO = { valor: 0, vehiculos: 0 };
const RECAUDO: Recaudo = {
  desde: "2026-11-21",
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
  porDia: [
    { fecha: "2026-11-21", ...ZERO },
    { fecha: "2026-11-22", valor: 9_600, vehiculos: 3 },
  ],
  anulados: { valor: 1_350, vehiculos: 1 },
};

function receipt(overrides: Partial<ComprobanteRecaudo>): ComprobanteRecaudo {
  return {
    consecutivo: 14,
    horaIngreso: "2026-11-22T15:00:00.000Z",
    horaSalida: "2026-11-22T15:37:50.000Z",
    tipoVehiculo: "CARRO",
    minutosCompletos: 37,
    total: 8_500,
    salidaPor: "William Manchabajoy",
    anulado: false,
    motivoAnulacion: null,
    ...overrides,
  };
}

const RECEIPTS = [
  receipt({}),
  receipt({
    consecutivo: 15,
    horaIngreso: "2026-11-22T16:07:00.000Z",
    horaSalida: "2026-11-22T16:10:05.000Z",
    tipoVehiculo: "MOTO",
    minutosCompletos: 3,
    total: 0,
    salidaPor: "Operador de prueba",
  }),
  receipt({
    consecutivo: 16,
    horaIngreso: "2026-11-22T17:00:00.000Z",
    horaSalida: "2026-11-22T17:06:00.000Z",
    minutosCompletos: 6,
    total: 1_350,
    salidaPor: "Operador de prueba",
    anulado: true,
    motivoAnulacion: "Ingreso duplicado por error",
  }),
];

// 03:30 UTC on November 23 is 22:30 on November 22 in Bogotá.
const GENERATED_AT = new Date("2026-11-23T03:30:00.000Z");

// The file without the BOM, one string per line (CRLF).
function linesOf(csv: string): string[] {
  return csv.slice(1).split("\r\n");
}

// The cells of the detail: the line after the header of "Comprobantes".
function detailRows(csv: string): string[] {
  const lines = linesOf(csv);
  return lines.slice(lines.indexOf("Comprobantes") + 2, -1);
}

describe("collection CSV (US-15)", () => {
  it("names the file with the period", () => {
    expect(collectionFileName(RECAUDO)).toBe("recaudo-2026-11-21-a-2026-11-22.csv");
  });

  it("writes the summary and the detail of each receipt, with its entry and its exit, without plates or emails", () => {
    const csv = collectionCsv(RECAUDO, RECEIPTS, GENERATED_AT);

    // The BOM, so Excel reads the accents as UTF-8.
    expect(csv.startsWith("﻿")).toBe(true);
    expect(linesOf(csv)).toEqual([
      "RoloPark: recaudo;Del 21/11/2026 al 22/11/2026",
      "Generado;22/11/2026 22:30 (hora de Bogotá)",
      "",
      "Resumen",
      "Concepto;Vehículos;Valor",
      "Recaudado;3;9600",
      "Anulados (no se suman);1;1350",
      "",
      "Por tipo de vehículo",
      "Tipo;Vehículos;Valor",
      "Carro;2;8250",
      "Moto;1;1350",
      "",
      "Por operador",
      "Operador;Vehículos;Valor",
      "William Manchabajoy;2;8250",
      "Operador de prueba;1;1350",
      "",
      "Por día",
      "Día;Vehículos;Valor",
      "21/11/2026;0;0",
      "22/11/2026;3;9600",
      "",
      "Comprobantes",
      "N.º;Fecha de ingreso;Hora de ingreso;Fecha de salida;Hora de salida;Tipo;Minutos;Total;Salida registrada por;Estado;Motivo de anulación",
      "14;22/11/2026;10:00:00;22/11/2026;10:37:50;Carro;37;8500;William Manchabajoy;Válido;",
      "15;22/11/2026;11:07:00;22/11/2026;11:10:05;Moto;3;0;Operador de prueba;Válido;",
      "16;22/11/2026;12:00:00;22/11/2026;12:06:00;Carro;6;1350;Operador de prueba;Anulado;Ingreso duplicado por error",
      // Every line ends with CRLF, the last one too.
      "",
    ]);
    expect(csv).not.toContain("@");
  });

  it("writes a period of one day as that day, and the headers of an empty detail", () => {
    const oneDay = {
      ...RECAUDO,
      desde: "2026-11-22",
      porOperador: [],
      porDia: [{ fecha: "2026-11-22", ...ZERO }],
    };

    const lines = linesOf(collectionCsv(oneDay, [], GENERATED_AT));

    expect(lines[0]).toBe("RoloPark: recaudo;22/11/2026");
    expect(lines.slice(lines.indexOf("Por operador"), lines.indexOf("Por día"))).toEqual([
      "Por operador",
      "Operador;Vehículos;Valor",
      "",
    ]);
    expect(lines.slice(lines.indexOf("Comprobantes"))).toEqual([
      "Comprobantes",
      "N.º;Fecha de ingreso;Hora de ingreso;Fecha de salida;Hora de salida;Tipo;Minutos;Total;Salida registrada por;Estado;Motivo de anulación",
      "",
    ]);
  });

  it("writes the entry and the exit in Bogotá: 04:59:59 UTC on November 23 is still November 22", () => {
    const csv = collectionCsv(
      RECAUDO,
      [
        receipt({
          horaIngreso: "2026-11-22T04:59:59.000Z",
          horaSalida: "2026-11-23T04:59:59.999Z",
        }),
      ],
      GENERATED_AT,
    );

    expect(detailRows(csv)).toEqual([
      "14;21/11/2026;23:59:59;22/11/2026;23:59:59;Carro;37;8500;William Manchabajoy;Válido;",
    ]);
  });

  // Formula injection (OWASP): a spreadsheet runs a cell that starts with one
  // of these characters. The apostrophe makes it text.
  it.each([
    ["an equals sign", '=HYPERLINK("http://example.com")'],
    ["a plus sign", "+57 300"],
    ["a minus sign", "-2+3"],
    ["an at sign", "@SUM(A1)"],
    ["a tab", "\tTab"],
    ["a carriage return", "\rRetorno"],
  ])("neutralizes a name or a reason that starts with %s", (_case, text) => {
    const csv = collectionCsv(
      { ...RECAUDO, porOperador: [{ ...RECAUDO.porOperador[0], nombre: text }] },
      [receipt({ salidaPor: text, anulado: true, motivoAnulacion: text })],
      GENERATED_AT,
    );

    const lines = linesOf(csv);
    const operatorRow = lines[lines.indexOf("Operador;Vehículos;Valor") + 1];
    const cell = /[";\r\n]/.test(text) ? `"'${text.replaceAll('"', '""')}"` : `'${text}`;
    expect(operatorRow).toBe(`${cell};2;8250`);
    expect(csv).toContain(`;37;8500;${cell};Anulado;${cell}\r\n`);
  });

  it("quotes a cell with a separator, a quote or a line break, and doubles its quotes", () => {
    const csv = collectionCsv(
      RECAUDO,
      [
        receipt({
          salidaPor: 'Ana "La jefa"; turno noche',
          anulado: true,
          motivoAnulacion: "Placa mal escrita\nse corrigió",
        }),
      ],
      GENERATED_AT,
    );

    expect(csv).toContain(
      ';37;8500;"Ana ""La jefa""; turno noche";Anulado;"Placa mal escrita\nse corrigió"\r\n',
    );
  });
});

// BR-20: the bicycles have their own row, and their receipts say Bicicleta, without
// their code, as the plates. Passes from the start, on purpose: the names of the
// types come from VEHICLE_TYPES, which has Bicicleta since the operation screen.
describe("bicycles in the collection CSV (BR-20)", () => {
  it("writes the bicycles in their own row and their receipts as Bicicleta", () => {
    const withBicycle = {
      ...RECAUDO,
      porTipoVehiculo: [
        ...RECAUDO.porTipoVehiculo,
        { tipoVehiculo: "BICICLETA" as const, valor: 350, vehiculos: 1 },
      ],
    };
    const bicycle = receipt({
      consecutivo: 17,
      horaIngreso: "2026-11-22T18:00:00.000Z",
      horaSalida: "2026-11-22T18:37:00.000Z",
      tipoVehiculo: "BICICLETA",
      total: 350,
    });

    const csv = collectionCsv(withBicycle, [bicycle], GENERATED_AT);

    expect(linesOf(csv)).toContain("Bicicleta;1;350");
    expect(detailRows(csv)).toEqual([
      "17;22/11/2026;13:00:00;22/11/2026;13:37:00;Bicicleta;37;350;William Manchabajoy;Válido;",
    ]);
  });
});

import { VEHICLE_TYPES } from "./stay.ts";

// The money in pesos and the vehicles, which are receipts (FR-20).
export type Monto = { valor: number; vehiculos: number };

// The summary as GET /api/recaudo answers it (ADR 0008).
export type Recaudo = {
  desde: string;
  hasta: string;
  total: Monto;
  porTipoVehiculo: (Monto & { tipoVehiculo: keyof typeof VEHICLE_TYPES })[];
  porOperador: (Monto & { id: number; nombre: string; correo: string })[];
  porDia: (Monto & { fecha: string })[];
  anulados: Monto;
};

// A receipt as GET /api/recaudo/comprobantes answers it (ADR 0008): without the
// plate, which accounting does not need (data minimization).
export type ComprobanteRecaudo = {
  consecutivo: number;
  horaIngreso: string;
  horaSalida: string;
  tipoVehiculo: keyof typeof VEHICLE_TYPES;
  minutosCompletos: number;
  total: number;
  salidaPor: string;
  anulado: boolean;
  motivoAnulacion: string | null;
};

// UTF-8 with a BOM, ";" and CRLF: Excel in Spanish (Colombia) opens the file
// with its accents and its columns.
const BOM = "﻿";
const SEPARATOR = ";";
const NEW_LINE = "\r\n";

// The entry and the exit in Bogotá (ADR 0008, decision 5), put together from the parts, as in
// stay.ts, so it does not depend on the ICU version of the browser.
const BOGOTA_TIME = new Intl.DateTimeFormat("es-CO", {
  timeZone: "America/Bogota",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function bogotaParts(time: Date) {
  const parts = Object.fromEntries(
    BOGOTA_TIME.formatToParts(time).map((part) => [part.type, part.value]),
  );
  return {
    day: `${parts.day}/${parts.month}/${parts.year}`,
    time: `${parts.hour}:${parts.minute}:${parts.second}`,
    minutes: `${parts.hour}:${parts.minute}`,
  };
}

// A calendar day, AAAA-MM-DD, as dd/mm/aaaa: no time zone involved.
function formatDay(day: string): string {
  const [year, month, date] = day.split("-");
  return `${date}/${month}/${year}`;
}

// Formula injection (OWASP): a spreadsheet runs a cell that starts with one of
// these characters, so a name or a reason gets a leading apostrophe and stays
// text. A cell with the separator, a quote or a line break goes in quotes,
// with its quotes doubled (RFC 4180). Numbers go as they are, without
// thousands separators, so the spreadsheet adds them up.
function cell(value: string | number): string {
  if (typeof value === "number") return String(value);
  const text = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[";\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function row(...values: (string | number)[]): string {
  return values.map(cell).join(SEPARATOR);
}

// A section: its title, the header and a row per item, then a blank line.
function section(title: string, header: string[], rows: string[]): string[] {
  return [title, row(...header), ...rows, ""];
}

function amounts(label: string, { valor, vehiculos }: Monto): string {
  return row(label, vehiculos, valor);
}

// recaudo-AAAA-MM-DD-a-AAAA-MM-DD.csv
export function collectionFileName({ desde, hasta }: Pick<Recaudo, "desde" | "hasta">): string {
  return `recaudo-${desde}-a-${hasta}.csv`;
}

// US-15: the file the administrator hands to the accountant, with the summary
// and the detail of each receipt of the period, by number, with its entry and
// its exit, so anyone can check the minutes of each charge. Without plates or
// emails (data minimization). Pure function: the time it was generated comes
// from the caller.
export function collectionCsv(
  recaudo: Recaudo,
  comprobantes: ComprobanteRecaudo[],
  generatedAt: Date,
): string {
  const { desde, hasta } = recaudo;
  const period =
    desde === hasta ? formatDay(desde) : `Del ${formatDay(desde)} al ${formatDay(hasta)}`;
  const generated = bogotaParts(generatedAt);
  const lines = [
    row("RoloPark: recaudo", period),
    row("Generado", `${generated.day} ${generated.minutes} (hora de Bogotá)`),
    "",
    ...section(
      "Resumen",
      ["Concepto", "Vehículos", "Valor"],
      [amounts("Recaudado", recaudo.total), amounts("Anulados (no se suman)", recaudo.anulados)],
    ),
    ...section(
      "Por tipo de vehículo",
      ["Tipo", "Vehículos", "Valor"],
      recaudo.porTipoVehiculo.map((item) => amounts(VEHICLE_TYPES[item.tipoVehiculo], item)),
    ),
    ...section(
      "Por operador",
      ["Operador", "Vehículos", "Valor"],
      recaudo.porOperador.map((item) => amounts(item.nombre, item)),
    ),
    ...section(
      "Por día",
      ["Día", "Vehículos", "Valor"],
      recaudo.porDia.map((item) => amounts(formatDay(item.fecha), item)),
    ),
    "Comprobantes",
    row(
      "N.º",
      "Fecha de ingreso",
      "Hora de ingreso",
      "Fecha de salida",
      "Hora de salida",
      "Tipo",
      "Minutos",
      "Total",
      "Salida registrada por",
      "Estado",
      "Motivo de anulación",
    ),
    ...comprobantes.map((item) => {
      const entry = bogotaParts(new Date(item.horaIngreso));
      const exit = bogotaParts(new Date(item.horaSalida));
      return row(
        item.consecutivo,
        entry.day,
        entry.time,
        exit.day,
        exit.time,
        VEHICLE_TYPES[item.tipoVehiculo],
        item.minutosCompletos,
        item.total,
        item.salidaPor,
        item.anulado ? "Anulado" : "Válido",
        item.motivoAnulacion ?? "",
      );
    }),
  ];
  return BOM + lines.map((line) => line + NEW_LINE).join("");
}

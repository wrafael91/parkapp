import {
  formatPesos,
  groupDigits,
  plateClass,
  plateLabel,
  VEHICLE_TYPES,
  type Estadia,
} from "./stay.ts";

// The receipt as POST /api/estadias/{id}/salida answers it, with the BR-14
// fields (ADR 0008). Shared by the exit (Exit.tsx) and the correction of a
// closed stay (History.tsx).
export type Comprobante = {
  consecutivo: number;
  estadiaId: number;
  placa: string;
  tipoVehiculo: Estadia["tipoVehiculo"];
  horaIngreso: string;
  horaSalida: string;
  minutosCompletos: number;
  valorMinuto: number;
  // The cap the stay entered with, or null (BR-11, BR-18).
  topePeriodo: { horas: number; valor: number } | null;
  subtotal: number;
  descuentoTope: number;
  ajusteRedondeo: number;
  total: number;
};

// The receipt shows the date and the seconds, in Bogotá: minutes are charged
// complete, so from 21:22:50 to 21:28:10 is 5 minutes, and without the seconds
// it would look like 6. Put together from the parts, as in stay.ts.
const RECEIPT_TIME = new Intl.DateTimeFormat("es-CO", {
  timeZone: "America/Bogota",
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

function formatReceiptTime(iso: string): string {
  const parts = Object.fromEntries(
    RECEIPT_TIME.formatToParts(new Date(iso)).map((part) => [part.type, part.value]),
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}:${parts.second}`;
}

// The receipt (BR-14, FR-14). The cap and its discount show only when the cap
// lowered the fee (BR-18). When printed, only this section goes on the page
// (styles/receipt.css). The receipt of a corrected closed stay says which one it
// replaces, which is void (BR-17).
export default function Receipt({
  receipt,
  replaces,
  onClose,
}: {
  receipt: Comprobante;
  replaces?: number;
  onClose: () => void;
}) {
  return (
    <section className="card exit receipt">
      <p className="receipt-brand">RoloPark</p>
      <h2>Comprobante N.º {receipt.consecutivo}</h2>
      {replaces !== undefined && (
        <p className="receipt-replaces">Reemplaza al comprobante N.º {replaces}</p>
      )}
      <dl className="receipt-data">
        <dt>{plateLabel(receipt.tipoVehiculo)}</dt>
        <dd>
          <span className={plateClass(receipt.tipoVehiculo)}>{receipt.placa}</span>
        </dd>
        <dt>Tipo</dt>
        <dd>{VEHICLE_TYPES[receipt.tipoVehiculo]}</dd>
        <dt>Ingreso</dt>
        <dd>{formatReceiptTime(receipt.horaIngreso)}</dd>
        <dt>Salida</dt>
        <dd>{formatReceiptTime(receipt.horaSalida)}</dd>
        <dt>Minutos cobrados</dt>
        <dd>{groupDigits(receipt.minutosCompletos)}</dd>
        <dt>Tarifa por minuto</dt>
        <dd>{formatPesos(receipt.valorMinuto)}</dd>
        <dt className="receipt-subtotal">Subtotal</dt>
        <dd className="receipt-subtotal">{formatPesos(receipt.subtotal)}</dd>
        {receipt.topePeriodo !== null && receipt.descuentoTope > 0 && (
          <>
            <dt className="receipt-cap">
              Tope por periodo{" "}
              <span>
                ({formatPesos(receipt.topePeriodo.valor)} cada {receipt.topePeriodo.horas} h)
              </span>
            </dt>
            <dd>−{formatPesos(receipt.descuentoTope)}</dd>
          </>
        )}
        <dt>Ajuste por redondeo</dt>
        <dd>
          {receipt.ajusteRedondeo > 0
            ? `−${formatPesos(receipt.ajusteRedondeo)}`
            : formatPesos(receipt.ajusteRedondeo)}
        </dd>
        <dt className="receipt-total">Total (IVA incluido)</dt>
        <dd className="receipt-total">{formatPesos(receipt.total)}</dd>
      </dl>
      <div className="actions">
        <button type="button" className="button-primary" onClick={() => window.print()}>
          Imprimir
        </button>
        <button type="button" className="button-secondary" onClick={onClose}>
          Cerrar
        </button>
      </div>
    </section>
  );
}

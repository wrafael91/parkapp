import { useEffect, useState, type SubmitEvent } from "react";
import { bogotaToday, formatPesos, groupDigits, VEHICLE_TYPES } from "./stay.ts";

// GET /api/recaudo (ADR 0008), with a relative URL and the default fetch, as in
// App.tsx (docs/modelo-amenazas.md, 7.3).
const COLLECTION_URL = "/api/recaudo";

// The money in pesos and the vehicles, which are receipts (FR-20).
type Monto = { valor: number; vehiculos: number };

// The summary as the API answers it (ADR 0008).
type Recaudo = {
  desde: string;
  hasta: string;
  total: Monto;
  porTipoVehiculo: (Monto & { tipoVehiculo: keyof typeof VEHICLE_TYPES })[];
  porOperador: (Monto & { id: number; nombre: string; correo: string })[];
  porDia: (Monto & { fecha: string })[];
  anulados: Monto;
};

type Period = { desde: string; hasta: string };

type Result =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "rejected"; message: string }
  | { status: "loaded"; recaudo: Recaudo };

const WEEKDAYS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

// A day as AAAA-MM-DD, shown as dd/mm/aaaa. It is a calendar day, not an
// instant, so no time zone is involved.
function formatDay(day: string): string {
  const [year, month, date] = day.split("-");
  return `${date}/${month}/${year}`;
}

// The day of the week of a calendar day, at noon UTC so it is the same day.
function formatWeekday(day: string): string {
  return `${WEEKDAYS[new Date(`${day}T12:00:00.000Z`).getUTCDay()]} ${formatDay(day)}`;
}

function formatPeriod({ desde, hasta }: Period): string {
  return desde === hasta ? formatDay(desde) : `Del ${formatDay(desde)} al ${formatDay(hasta)}`;
}

// BR-12: a voided receipt is not money collected, but it is shown (R18).
function voidedMessage({ valor, vehiculos }: Monto): string {
  if (vehiculos === 0) return "Sin comprobantes anulados en el periodo.";
  const amount = formatPesos(valor);
  return vehiculos === 1
    ? `1 comprobante anulado por ${amount}: no se suma al total.`
    : `${groupDigits(vehiculos)} comprobantes anulados por ${amount}: no se suman al total.`;
}

// The collection summary (US-15): the money and the vehicles of a period of up to
// 31 days in Bogotá, only for administrators (requirements 1.3). The API checks
// the role anyway (A-19). Nothing here exports the summary.
export default function Collection({ onSessionEnded }: { onSessionEnded: () => void }) {
  // Today in Bogotá, whatever the time zone of the computer.
  const [desde, setDesde] = useState(() => bogotaToday(new Date()));
  const [hasta, setHasta] = useState(() => bogotaToday(new Date()));
  const [result, setResult] = useState<Result>({ status: "loading" });

  async function consult(period: Period, signal?: AbortSignal) {
    // Without both days the API answers 400, so it is not asked.
    if (period.desde === "" || period.hasta === "") {
      setResult({ status: "rejected", message: "Elige el día de inicio y el de fin." });
      return;
    }
    setResult({ status: "loading" });
    const query = new URLSearchParams(period);
    // null when the server cannot be reached or the screen closed.
    const response = await fetch(`${COLLECTION_URL}?${query}`, { signal }).catch(() => null);
    if (signal?.aborted) return;
    if (response?.ok) {
      const recaudo: Recaudo = await response.json();
      setResult({ status: "loaded", recaudo });
    } else if (response?.status === 401) {
      onSessionEnded();
    } else if (response?.status === 400) {
      setResult({
        status: "rejected",
        message:
          "Revisa el periodo: el día de fin no puede ser anterior al de inicio, y el periodo puede tener hasta 31 días.",
      });
    } else if (response?.status === 403) {
      setResult({ status: "rejected", message: "Solo un administrador puede ver el recaudo." });
    } else {
      setResult({ status: "failed" });
    }
  }

  useEffect(() => {
    // Today's collection, when the screen appears.
    const controller = new AbortController();
    consult({ desde, hasta }, controller.signal);
    return () => controller.abort();
    // Only once: later queries come from the form.
  }, []);

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    consult({ desde, hasta });
  }

  const recaudo = result.status === "loaded" ? result.recaudo : null;

  return (
    <div className="collection">
      <section className="card">
        <h2>Recaudo</h2>
        <form className="collection-filters" onSubmit={handleSubmit}>
          <label>
            Desde
            <input type="date" value={desde} onChange={(event) => setDesde(event.target.value)} />
          </label>
          <label>
            Hasta
            <input type="date" value={hasta} onChange={(event) => setHasta(event.target.value)} />
          </label>
          <button type="submit" className="button-primary" disabled={result.status === "loading"}>
            Consultar
          </button>
        </form>
        {result.status === "loading" && <p className="muted">Cargando…</p>}
        {result.status === "failed" && (
          <p role="alert" className="alert">
            No se pudo cargar el recaudo.
          </p>
        )}
        {result.status === "rejected" && (
          <p role="alert" className="alert">
            {result.message}
          </p>
        )}
        {recaudo && (
          <>
            <p className="collection-period">{formatPeriod(recaudo)}</p>
            <dl className="collection-total">
              <div>
                <dt>Recaudado</dt>
                <dd>{formatPesos(recaudo.total.valor)}</dd>
              </div>
              <div>
                <dt>Vehículos</dt>
                <dd>{groupDigits(recaudo.total.vehiculos)}</dd>
              </div>
            </dl>
            <p className="muted">{voidedMessage(recaudo.anulados)}</p>
          </>
        )}
      </section>
      {recaudo && (
        <>
          <section className="card">
            <h2>Por tipo de vehículo</h2>
            <div className="table-scroll">
              <table className="stays">
                <thead>
                  <tr>
                    <th>Tipo</th>
                    <th className="column-number">Vehículos</th>
                    <th className="column-number">Recaudado</th>
                  </tr>
                </thead>
                <tbody>
                  {recaudo.porTipoVehiculo.map((row) => (
                    <tr key={row.tipoVehiculo}>
                      <td>{VEHICLE_TYPES[row.tipoVehiculo]}</td>
                      <td className="column-number">{groupDigits(row.vehiculos)}</td>
                      <td className="column-number">{formatPesos(row.valor)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
          <section className="card">
            <h2>Por operador</h2>
            {recaudo.porOperador.length === 0 ? (
              <p className="muted">Nadie registró salidas en el periodo.</p>
            ) : (
              // Who registered each exit, who received the money (FR-20).
              <div className="table-scroll">
                <table className="stays">
                  <thead>
                    <tr>
                      <th>Operador</th>
                      <th>Correo</th>
                      <th className="column-number">Vehículos</th>
                      <th className="column-number">Recaudado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recaudo.porOperador.map((row) => (
                      <tr key={row.id}>
                        <td>{row.nombre}</td>
                        <td>{row.correo}</td>
                        <td className="column-number">{groupDigits(row.vehiculos)}</td>
                        <td className="column-number">{formatPesos(row.valor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
          {/* One day: the table by day would repeat the total. */}
          {recaudo.porDia.length > 1 && (
            <section className="card collection-days">
              <h2>Por día</h2>
              <div className="table-scroll">
                <table className="stays">
                  <thead>
                    <tr>
                      <th>Día</th>
                      <th className="column-number">Vehículos</th>
                      <th className="column-number">Recaudado</th>
                    </tr>
                  </thead>
                  <tbody>
                    {recaudo.porDia.map((row) => (
                      <tr key={row.fecha}>
                        <td>{formatWeekday(row.fecha)}</td>
                        <td className="column-number">{groupDigits(row.vehiculos)}</td>
                        <td className="column-number">{formatPesos(row.valor)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>
          )}
        </>
      )}
    </div>
  );
}

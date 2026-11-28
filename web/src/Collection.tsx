import { useEffect, useState, type SubmitEvent } from "react";
import {
  type ComprobanteRecaudo,
  collectionCsv,
  collectionFileName,
  type Monto,
  type Recaudo,
} from "./collection-csv.ts";
import { bogotaToday, formatPesos, groupDigits, VEHICLE_TYPES } from "./stay.ts";

// GET /api/recaudo and GET /api/recaudo/comprobantes (ADR 0008), with a relative
// URL and the default fetch, as in App.tsx (docs/modelo-amenazas.md, 7.3).
const COLLECTION_URL = "/api/recaudo";

type Period = { desde: string; hasta: string };

type Result =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "rejected"; message: string }
  | { status: "loaded"; recaudo: Recaudo };

type Export = { status: "idle" | "exporting" } | { status: "failed"; message: string };

// The file goes out from the page itself: a Blob and an object URL of the same
// origin, so neither the CSP nor Nginx change. The URL is freed after the click.
function download(fileName: string, text: string) {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.click();
  URL.revokeObjectURL(url);
}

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
// the role anyway (A-19). The export adds the detail of each receipt, without
// plates, for the accountant; RoloPark does not send it (Ley 1581 de 2012).
export default function Collection({ onSessionEnded }: { onSessionEnded: () => void }) {
  // Today in Bogotá, whatever the time zone of the computer.
  const [desde, setDesde] = useState(() => bogotaToday(new Date()));
  const [hasta, setHasta] = useState(() => bogotaToday(new Date()));
  const [result, setResult] = useState<Result>({ status: "loading" });
  const [exported, setExported] = useState<Export>({ status: "idle" });

  async function consult(period: Period, signal?: AbortSignal) {
    // Without both days the API answers 400, so it is not asked.
    if (period.desde === "" || period.hasta === "") {
      setResult({ status: "rejected", message: "Elige el día de inicio y el de fin." });
      return;
    }
    setResult({ status: "loading" });
    setExported({ status: "idle" });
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

  // The period on screen, not the days edited afterwards: the file matches what
  // the administrator sees. The detail is asked for only here.
  async function exportCsv(recaudo: Recaudo) {
    setExported({ status: "exporting" });
    const query = new URLSearchParams({ desde: recaudo.desde, hasta: recaudo.hasta });
    const response = await fetch(`${COLLECTION_URL}/comprobantes?${query}`).catch(() => null);
    if (response?.ok) {
      const { comprobantes }: { comprobantes: ComprobanteRecaudo[] } = await response.json();
      download(collectionFileName(recaudo), collectionCsv(recaudo, comprobantes, new Date()));
      setExported({ status: "idle" });
    } else if (response?.status === 401) {
      onSessionEnded();
    } else if (response?.status === 403) {
      setExported({
        status: "failed",
        message: "Solo un administrador puede exportar el recaudo.",
      });
    } else {
      setExported({ status: "failed", message: "No se pudo exportar el recaudo." });
    }
  }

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
            <button
              type="button"
              className="button-secondary collection-export"
              disabled={exported.status === "exporting"}
              onClick={() => exportCsv(recaudo)}
            >
              {exported.status === "exporting" ? "Exportando…" : "Exportar CSV"}
            </button>
            {exported.status === "failed" && (
              <p role="alert" className="alert">
                {exported.message}
              </p>
            )}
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

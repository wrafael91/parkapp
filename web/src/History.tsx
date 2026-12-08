import { useEffect, useState, type SubmitEvent } from "react";
import Correction, { type ComprobanteCorregido } from "./Correction.tsx";
import ExitCorrection from "./ExitCorrection.tsx";
import Receipt from "./Receipt.tsx";
import {
  bogotaToday,
  formatDateTime,
  formatPesos,
  normalizePlateSearch,
  plateClass,
  STAY_STATES,
  VEHICLE_TYPES,
  type HistoryStay,
} from "./stay.ts";
import VoidStay from "./VoidStay.tsx";

// GET /api/estadias with the history filters (ADR 0008), with a relative URL and
// the default fetch, as in App.tsx (docs/modelo-amenazas.md, 7.3).
const STAYS_URL = "/api/estadias";
// The accounts, only for an administrator (requirements 1.3, decision 5).
const USERS_URL = "/api/usuarios";

type Filters = {
  desde: string;
  hasta: string;
  placa: string;
  tipoVehiculo: string;
  estado: string;
  operador: string;
};

// An account of GET /api/usuarios, as the operator filter uses it.
type Account = { id: number; nombre: string; activa: boolean };

type Accounts =
  { status: "loading" } | { status: "failed" } | { status: "loaded"; accounts: Account[] };

// BR-17: the difference with what was already charged is settled outside the
// system, so the page says which receipt was voided, how much and in which
// direction.
function settlement(receipt: ComprobanteCorregido): string {
  const voided = receipt.comprobanteAnulado;
  const difference = receipt.total - voided.total;
  const settle =
    difference > 0
      ? `Cobra ${formatPesos(difference)} fuera del sistema.`
      : difference < 0
        ? `Devuelve ${formatPesos(-difference)} fuera del sistema.`
        : "El valor no cambió.";
  return `El comprobante N.º ${voided.consecutivo} por ${formatPesos(voided.total)} quedó anulado; el nuevo es por ${formatPesos(receipt.total)}. ${settle}`;
}

function correctionSummary(receipt: ComprobanteCorregido): string {
  return `Estadía corregida: ${receipt.placa}. ${settlement(receipt)}`;
}

// FR-22: the receipt is of the vehicle that left; the other one is inside again.
function exitCorrectionSummary(receipt: ComprobanteCorregido, inside: HistoryStay): string {
  return `Salida corregida: salió ${receipt.placa} y ${inside.placa} vuelve a estar dentro. ${settlement(receipt)}`;
}

type Result =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "rejected"; message: string }
  | { status: "loaded"; stays: HistoryStay[]; hayMas: boolean };

// The history (US-13): the stays that entered in a range of days in Bogotá, part
// of a plate or both, for operators and administrators (requirements 1.3,
// decision 5).
// Nothing here exports a stay. canVoid is true for an administrator, who can also
// void an active or closed stay (FR-15), correct a closed one (FR-21) and correct
// an exit registered to it by mistake (FR-22). canFilterByOperator is true for an
// administrator too, who filters by the account that registered the entry or the
// exit (FR-18); it is a prop of its own because it asks for the accounts.
export default function History({
  onSessionEnded,
  canVoid = false,
  canFilterByOperator = false,
}: {
  onSessionEnded: () => void;
  canVoid?: boolean;
  canFilterByOperator?: boolean;
}) {
  // Today in Bogotá, whatever the time zone of the computer, as both ends of the
  // range of entry days (FR-18).
  const [desde, setDesde] = useState(() => bogotaToday(new Date()));
  const [hasta, setHasta] = useState(() => bogotaToday(new Date()));
  const [placa, setPlaca] = useState("");
  const [tipoVehiculo, setTipoVehiculo] = useState("");
  const [estado, setEstado] = useState("");
  const [operador, setOperador] = useState("");
  const [accounts, setAccounts] = useState<Accounts>({ status: "loading" });
  const [result, setResult] = useState<Result>({ status: "loading" });
  // The stay being voided (FR-15). The panel takes the place of the history,
  // which keeps its filters and its results for when the panel closes.
  const [voiding, setVoiding] = useState<HistoryStay | null>(null);
  // The last void that was made, or why a void or a correction could not be made.
  const [voided, setVoided] = useState<string | null>(null);
  const [gone, setGone] = useState<string | null>(null);
  // The closed stay being corrected (FR-21) or whose exit is being corrected
  // (FR-22) and, once corrected, the new receipt with its summary, which takes
  // the place of the history until it is closed.
  const [correcting, setCorrecting] = useState<HistoryStay | null>(null);
  const [correctingExit, setCorrectingExit] = useState<HistoryStay | null>(null);
  const [corrected, setCorrected] = useState<{
    receipt: ComprobanteCorregido;
    summary: string;
  } | null>(null);
  // The filters of the last search, to ask for it again after a void or a
  // correction found the stay changed, or after a correction.
  const [searched, setSearched] = useState<Filters | null>(null);

  async function search(filters: Filters, signal?: AbortSignal) {
    const plate = normalizePlateSearch(filters.placa);
    // The API answers 400 to these, so it is not asked: both days or neither,
    // in order, and the days or a plate. AAAA-MM-DD compares as text.
    const rejection =
      (filters.desde === "") !== (filters.hasta === "")
        ? "Elige las dos fechas, o «Todos los días» y una placa."
        : filters.desde > filters.hasta
          ? "«Desde» no puede ser posterior a «Hasta»."
          : filters.desde === "" && plate === ""
            ? "Elige las fechas o escribe una placa."
            : null;
    if (rejection !== null) {
      setResult({ status: "rejected", message: rejection });
      return;
    }
    const query = new URLSearchParams();
    setSearched(filters);
    if (filters.desde !== "") {
      query.set("desde", filters.desde);
      query.set("hasta", filters.hasta);
    }
    if (plate !== "") query.set("placa", plate);
    if (filters.tipoVehiculo !== "") query.set("tipoVehiculo", filters.tipoVehiculo);
    if (filters.estado !== "") query.set("estado", filters.estado);
    if (filters.operador !== "") query.set("operador", filters.operador);
    setResult({ status: "loading" });
    // null when the server cannot be reached or the screen closed.
    const response = await fetch(`${STAYS_URL}?${query}`, { signal }).catch(() => null);
    if (signal?.aborted) return;
    if (response?.ok) {
      const body: { estadias: HistoryStay[]; hayMas: boolean } = await response.json();
      setResult({ status: "loaded", stays: body.estadias, hayMas: body.hayMas });
    } else if (response?.status === 401) {
      onSessionEnded();
    } else if (response?.status === 400) {
      setResult({
        status: "rejected",
        message: "Revisa la placa: escribe de 1 a 6 letras o números.",
      });
    } else {
      setResult({ status: "failed" });
    }
  }

  // Every account by name, the deactivated ones too: their stays keep who
  // registered them (requirements 1.3, decision 3).
  async function loadAccounts(signal: AbortSignal) {
    const response = await fetch(USERS_URL, { signal }).catch(() => null);
    if (signal.aborted) return;
    if (response?.ok) {
      const body: { usuarios: Account[] } = await response.json();
      const byName = [...body.usuarios].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
      setAccounts({ status: "loaded", accounts: byName });
    } else if (response?.status === 401) {
      onSessionEnded();
    } else {
      setAccounts({ status: "failed" });
    }
  }

  useEffect(() => {
    // The stays that entered today, when the screen appears, and the accounts
    // for the operator filter.
    const controller = new AbortController();
    search(
      { desde, hasta, placa: "", tipoVehiculo: "", estado: "", operador: "" },
      controller.signal,
    );
    if (canFilterByOperator) loadAccounts(controller.signal);
    return () => controller.abort();
    // Only once: later searches come from the form.
  }, []);

  // The voided stay takes its row, in the same place.
  function replaceStay(stay: HistoryStay) {
    setResult((current) =>
      current.status === "loaded"
        ? { ...current, stays: current.stays.map((row) => (row.id === stay.id ? stay : row)) }
        : current,
    );
  }

  // A range of one day is the usual search, so Hasta follows a Desde that
  // passes it or that comes after "Todos los días".
  function changeDesde(value: string) {
    setDesde(value);
    if (value !== "" && (hasta === "" || hasta < value)) setHasta(value);
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    search({ desde, hasta, placa, tipoVehiculo, estado, operador });
  }

  if (corrected) {
    // The summary is not printed: only the receipt goes on the page (FR-14).
    return (
      <>
        <p role="status" className="saved correction-summary">
          {corrected.summary}
        </p>
        <Receipt
          receipt={corrected.receipt}
          replaces={corrected.receipt.comprobanteAnulado.consecutivo}
          onClose={() => {
            setCorrected(null);
            // The voided stay and its replacement show as they are now.
            if (searched !== null) search(searched);
          }}
        />
      </>
    );
  }

  if (correcting) {
    return (
      <Correction
        stay={correcting}
        onCorrectedClosed={(receipt) => {
          setCorrected({ receipt, summary: correctionSummary(receipt) });
          setCorrecting(null);
        }}
        onGone={(message) => {
          setGone(message);
          setCorrecting(null);
          if (searched !== null) search(searched);
        }}
        onClose={() => setCorrecting(null)}
        onSessionEnded={onSessionEnded}
      />
    );
  }

  if (correctingExit) {
    return (
      <ExitCorrection
        stay={correctingExit}
        onCorrected={(receipt) => {
          setCorrected({ receipt, summary: exitCorrectionSummary(receipt, correctingExit) });
          setCorrectingExit(null);
        }}
        onGone={(message) => {
          setGone(message);
          setCorrectingExit(null);
          if (searched !== null) search(searched);
        }}
        onClose={() => setCorrectingExit(null)}
        onSessionEnded={onSessionEnded}
      />
    );
  }

  if (voiding) {
    return (
      <VoidStay
        stay={voiding}
        onVoided={(stay) => {
          replaceStay(stay);
          const receipt =
            voiding.comprobante === null
              ? ""
              : ` Su comprobante N.º ${voiding.comprobante.consecutivo} también quedó anulado.`;
          setVoided(`Estadía anulada: ${stay.placa}.${receipt}`);
          setVoiding(null);
        }}
        onGone={(message) => {
          setGone(message);
          setVoiding(null);
          if (searched !== null) search(searched);
        }}
        onClose={() => setVoiding(null)}
        onSessionEnded={onSessionEnded}
      />
    );
  }

  return (
    <section className="card">
      <h2>Historial</h2>
      <form className="history-filters" onSubmit={handleSubmit}>
        <fieldset className="history-days">
          <legend>Días de ingreso</legend>
          <label>
            Desde
            <input
              type="date"
              value={desde}
              onChange={(event) => changeDesde(event.target.value)}
            />
          </label>
          <label>
            Hasta
            <input type="date" value={hasta} onChange={(event) => setHasta(event.target.value)} />
          </label>
          <button
            type="button"
            className="button-secondary"
            onClick={() => {
              setDesde("");
              setHasta("");
            }}
          >
            Todos los días
          </button>
        </fieldset>
        <label>
          Tipo de vehículo
          <select value={tipoVehiculo} onChange={(event) => setTipoVehiculo(event.target.value)}>
            <option value="">Todos</option>
            {Object.entries(VEHICLE_TYPES).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Estado
          <select value={estado} onChange={(event) => setEstado(event.target.value)}>
            <option value="">Todos</option>
            {Object.entries(STAY_STATES).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        {canFilterByOperator && (
          <div className="history-operator">
            <label>
              Operador
              <select
                value={operador}
                onChange={(event) => setOperador(event.target.value)}
                disabled={accounts.status !== "loaded"}
              >
                <option value="">Todos</option>
                {accounts.status === "loaded" &&
                  accounts.accounts.map((account) => (
                    <option key={account.id} value={String(account.id)}>
                      {account.activa ? account.nombre : `${account.nombre} (desactivada)`}
                    </option>
                  ))}
              </select>
            </label>
            {accounts.status === "failed" && (
              <p className="muted">No se pudo cargar la lista de operadores.</p>
            )}
          </div>
        )}
        <label className="plate-search">
          Placa o código
          <input
            type="search"
            value={placa}
            onChange={(event) => setPlaca(event.target.value)}
            maxLength={20}
            autoComplete="off"
            autoCapitalize="characters"
          />
        </label>
        <button type="submit" className="button-primary" disabled={result.status === "loading"}>
          Buscar
        </button>
      </form>
      {voided && (
        <p role="status" className="saved">
          {voided}
        </p>
      )}
      {gone && (
        <p role="alert" className="alert">
          {gone}
        </p>
      )}
      {result.status === "loading" && <p className="muted">Cargando…</p>}
      {result.status === "failed" && (
        <p role="alert" className="alert">
          No se pudo cargar el historial.
        </p>
      )}
      {result.status === "rejected" && (
        <p role="alert" className="alert">
          {result.message}
        </p>
      )}
      {result.status === "loaded" && result.stays.length === 0 && (
        <p className="muted">No hay estadías con esos filtros.</p>
      )}
      {result.status === "loaded" && result.hayMas && (
        <p className="muted">
          Se muestran las 500 estadías más recientes. Acorta las fechas o agrega un filtro para ver
          las demás.
        </p>
      )}
      {result.status === "loaded" && result.stays.length > 0 && (
        // On a phone the table scrolls inside its card, not the whole page.
        <div className="table-scroll">
          <table className="stays">
            <thead>
              <tr>
                <th>Placa</th>
                <th>Tipo</th>
                <th>Color</th>
                <th>Marca</th>
                <th>Ingreso</th>
                <th>Salida</th>
                <th>Estado</th>
                <th>Comprobante</th>
                {canVoid && <th className="column-exit">Acciones</th>}
              </tr>
            </thead>
            <tbody>
              {result.stays.map((stay) => (
                <tr key={stay.id}>
                  <td>
                    <span className={plateClass(stay.tipoVehiculo)}>{stay.placa}</span>
                  </td>
                  <td>{VEHICLE_TYPES[stay.tipoVehiculo]}</td>
                  <td>{stay.color}</td>
                  <td>{stay.marca ?? "—"}</td>
                  <td>
                    <time dateTime={stay.horaIngreso}>{formatDateTime(stay.horaIngreso)}</time>
                  </td>
                  <td>
                    {stay.horaSalida === null ? (
                      "—"
                    ) : (
                      <time dateTime={stay.horaSalida}>{formatDateTime(stay.horaSalida)}</time>
                    )}
                  </td>
                  <td>
                    {/* BR-17: only a voided stay has a replacement (RI-19). */}
                    {typeof stay.reemplazadaPor === "number"
                      ? "Anulada (corregida)"
                      : STAY_STATES[stay.estado]}
                  </td>
                  <td>
                    {/* A voided stay keeps its receipt, which is void too (BR-12). */}
                    {stay.comprobante === null
                      ? "—"
                      : stay.estado === "ANULADA"
                        ? `N.º ${stay.comprobante.consecutivo} · Anulado`
                        : `N.º ${stay.comprobante.consecutivo} · ${formatPesos(stay.comprobante.total)}`}
                  </td>
                  {canVoid && (
                    <td className="column-exit">
                      {/* FR-21: an active stay is corrected in "Vehículos dentro". */}
                      {stay.estado === "CERRADA" && (
                        <button
                          type="button"
                          className="button-secondary"
                          aria-label={`Corregir estadía de ${stay.placa}`}
                          onClick={() => {
                            setVoided(null);
                            setGone(null);
                            setCorrecting(stay);
                          }}
                        >
                          Corregir
                        </button>
                      )}
                      {/* FR-22: the exit was registered to this stay by mistake. */}
                      {stay.estado === "CERRADA" && (
                        <button
                          type="button"
                          className="button-secondary"
                          aria-label={`Corregir salida de ${stay.placa}`}
                          onClick={() => {
                            setVoided(null);
                            setGone(null);
                            setCorrectingExit(stay);
                          }}
                        >
                          Corregir salida
                        </button>
                      )}
                      {/* RI-04: a voided stay does not change. */}
                      {stay.estado !== "ANULADA" && (
                        <button
                          type="button"
                          className="button-secondary"
                          aria-label={`Anular estadía de ${stay.placa}`}
                          onClick={() => {
                            setVoided(null);
                            setGone(null);
                            setVoiding(stay);
                          }}
                        >
                          Anular
                        </button>
                      )}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

import { useEffect, useState, type SubmitEvent } from "react";
import type { ComprobanteCorregido } from "./Correction.tsx";
import {
  formatDateTime,
  formatPesos,
  plateClass,
  plateLabel,
  VEHICLE_TYPES,
  type Estadia,
  type HistoryStay,
} from "./stay.ts";

type Inside = { status: "loading" } | { status: "failed" } | { status: "loaded"; stays: Estadia[] };

// The API's error codes that leave the form open, with the page's message.
function exitCorrectionError(codigo: string | undefined): string {
  switch (codigo) {
    // RI-05: the vehicle chosen entered after that exit.
    case "INGRESO_POSTERIOR":
      return "El vehículo elegido entró después de esa salida: no pudo ser el que salió.";
    // RI-02: the vehicle that is inside was registered again.
    case "PLACA_ACTIVA":
      return "La placa del vehículo que sigue dentro ya tiene otra estadía activa. Anula primero ese ingreso repetido.";
    case "ENTRADA_INVALIDA":
      return "Elige el vehículo que salió y escribe el motivo.";
    case "ACCESO_DENEGADO":
      return "Solo un administrador puede corregir una salida.";
    default:
      return "No se pudo guardar la corrección. Intenta de nuevo.";
  }
}

// The API's error codes for stays that are not as the page showed them anymore,
// with the page's message, or null for any other code.
function goneMessage(codigo: string | undefined): string | null {
  switch (codigo) {
    case "ESTADIA_CAMBIADA":
      return "Una de las estadías cambió mientras tanto: puede que ya se haya registrado una salida, anulado o corregido. Revísalas y vuelve a intentarlo.";
    case "NO_ENCONTRADO":
      return "La estadía no existe.";
    default:
      return null;
  }
}

// The correction of an exit registered to the wrong stay (US-10, FR-22): the
// administrator chooses, among the vehicles inside, the one that really left, and
// writes the reason. The API voids this stay with its receipt and replaces it by
// an active one, and closes the chosen one with this exit and a new receipt
// (BR-17). No time is typed (BR-16).
export default function ExitCorrection({
  stay,
  onCorrected,
  onGone,
  onClose,
  onSessionEnded,
}: {
  stay: HistoryStay;
  onCorrected: (receipt: ComprobanteCorregido) => void;
  onGone: (message: string) => void;
  onClose: () => void;
  onSessionEnded: () => void;
}) {
  const [inside, setInside] = useState<Inside>({ status: "loading" });
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    fetch("/api/estadias?estado=ACTIVA", { signal })
      .then(async (response) => {
        if (response.ok) {
          const body: { estadias: Estadia[] } = await response.json();
          setInside({ status: "loaded", stays: body.estadias });
        } else if (response.status === 401) {
          onSessionEnded();
        } else {
          setInside({ status: "failed" });
        }
      })
      .catch(() => {
        if (!signal.aborted) setInside({ status: "failed" });
      });
    return () => controller.abort();
    // Not a dependency: onSessionEnded only sets the session state in App.tsx.
  }, []);

  // RI-05: only a vehicle that entered before this exit could be the one that
  // left. The API checks it anyway. Both times come from the API in UTC.
  const exitTime = stay.horaSalida ?? "";
  const candidates =
    inside.status === "loaded" ? inside.stays.filter((s) => s.horaIngreso <= exitTime) : [];

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    // The buttons stay disabled until the answer arrives. The default fetch,
    // without credentials (docs/modelo-amenazas.md, 7.3).
    setSending(true);
    // null when the server cannot be reached.
    const response = await fetch(`/api/estadias/${stay.id}/correccion-salida`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        estadiaSalida: Number(form.get("estadiaSalida")),
        motivo: form.get("motivo"),
      }),
    }).catch(() => null);
    setSending(false);
    if (response?.ok) {
      onCorrected(await response.json());
      return;
    }
    if (response?.status === 401) {
      onSessionEnded();
      return;
    }
    const body: { error?: { codigo?: string } } | null = response
      ? await response.json().catch(() => null)
      : null;
    const codigo = body?.error?.codigo;
    const gone = goneMessage(codigo);
    if (gone) {
      onGone(gone);
      return;
    }
    // What was chosen stays in the form, so it can be fixed and sent again.
    setError(exitCorrectionError(codigo));
  }

  const cancel = (
    <button type="button" className="button-secondary" disabled={sending} onClick={onClose}>
      Cancelar
    </button>
  );

  return (
    <section className="card exit correction">
      <h2>Corregir salida</h2>
      <p className="muted">
        La salida se registró a esta estadía, pero salió otro vehículo. Esta estadía se anula y otra
        la reemplaza, activa, con la misma hora de ingreso; el vehículo que salió se cierra con esta
        salida y un comprobante nuevo.
      </p>
      <dl className="exit-data">
        <dt>{plateLabel(stay.tipoVehiculo)}</dt>
        <dd>
          <span className={plateClass(stay.tipoVehiculo)}>{stay.placa}</span>
        </dd>
        <dt>Tipo</dt>
        <dd>{VEHICLE_TYPES[stay.tipoVehiculo]}</dd>
        <dt>Ingreso</dt>
        <dd>
          <time dateTime={stay.horaIngreso}>{formatDateTime(stay.horaIngreso)}</time>
        </dd>
        <dt>Salida</dt>
        <dd>
          <time dateTime={exitTime}>{formatDateTime(exitTime)}</time>
        </dd>
      </dl>
      {stay.comprobante && (
        <p className="void-receipt">
          El comprobante N.º {stay.comprobante.consecutivo} por{" "}
          {formatPesos(stay.comprobante.total)} queda anulado, {stay.placa} vuelve a aparecer dentro
          y el vehículo que elijas sale a esta hora con un comprobante nuevo.
        </p>
      )}
      {inside.status === "loading" && <p className="muted">Cargando los vehículos dentro…</p>}
      {inside.status === "failed" && (
        <p role="alert" className="alert">
          No se pudieron cargar los vehículos dentro. Cancela e intenta de nuevo.
        </p>
      )}
      {inside.status === "loaded" && candidates.length === 0 && (
        <p className="muted">
          No hay vehículos dentro que hayan entrado antes de esta salida: ninguno pudo ser el que
          salió.
        </p>
      )}
      {inside.status === "loaded" && candidates.length > 0 ? (
        <form onSubmit={handleSubmit}>
          <label>
            Vehículo que salió
            <select name="estadiaSalida" required defaultValue="">
              <option value="" disabled>
                Elige el vehículo
              </option>
              {candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>
                  {candidate.placa} · {VEHICLE_TYPES[candidate.tipoVehiculo]} · ingreso{" "}
                  {formatDateTime(candidate.horaIngreso)}
                </option>
              ))}
            </select>
          </label>
          <label>
            Motivo
            <input name="motivo" required maxLength={200} autoComplete="off" />
          </label>
          <div className="actions">
            <button type="submit" className="button-primary" disabled={sending}>
              Guardar corrección
            </button>
            {cancel}
          </div>
          {error && (
            <p role="alert" className="alert">
              {error}
            </p>
          )}
        </form>
      ) : (
        <div className="actions">{cancel}</div>
      )}
    </section>
  );
}

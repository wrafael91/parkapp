import { useEffect, useState, type SubmitEvent } from "react";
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

// The correction of an exit registered to the wrong stay (US-10, FR-22): the
// administrator chooses, among the vehicles inside, the one that really left, and
// writes the reason. The API voids this stay with its receipt and replaces it by
// an active one, and closes the chosen one with this exit and a new receipt
// (BR-17). No time is typed (BR-16).
export default function ExitCorrection({
  stay,
  onClose,
  onSessionEnded,
}: {
  stay: HistoryStay;
  onClose: () => void;
  onSessionEnded: () => void;
}) {
  const [inside, setInside] = useState<Inside>({ status: "loading" });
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
    await fetch(`/api/estadias/${stay.id}/correccion-salida`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        estadiaSalida: Number(form.get("estadiaSalida")),
        motivo: form.get("motivo"),
      }),
    }).catch(() => null);
    setSending(false);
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
        </form>
      ) : (
        <div className="actions">{cancel}</div>
      )}
    </section>
  );
}

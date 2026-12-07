import { useState } from "react";
import Receipt, { type Comprobante } from "./Receipt.tsx";
import {
  formatEntryTime,
  goneMessage,
  plateClass,
  plateLabel,
  VEHICLE_TYPES,
  type Estadia,
} from "./stay.ts";

// The exit of one stay (US-08, US-09): first the entry data, to check that it
// matches the vehicle that leaves (BR-04), and then the receipt (BR-14).
export default function Exit({
  stay,
  onExited,
  onGone,
  onClose,
  onSessionEnded,
}: {
  stay: Estadia;
  onExited: () => void;
  onGone: (message: string) => void;
  onClose: () => void;
  onSessionEnded: () => void;
}) {
  const [receipt, setReceipt] = useState<Comprobante | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  async function confirmExit() {
    // No body: the server sets the exit time and the user, and calculates the
    // fee (BR-16, BR-11). The default fetch, without credentials (7.3). The
    // buttons stay disabled until the answer arrives.
    setSending(true);
    // null when the server cannot be reached.
    const response = await fetch(`/api/estadias/${stay.id}/salida`, { method: "POST" }).catch(
      () => null,
    );
    setSending(false);
    if (response?.ok) {
      setReceipt(await response.json());
      onExited();
      return;
    }
    if (response?.status === 401) {
      onSessionEnded();
      return;
    }
    const body: { error?: { codigo?: string } } | null = response
      ? await response.json().catch(() => null)
      : null;
    const gone = goneMessage(body?.error?.codigo);
    if (gone) {
      onGone(gone);
      return;
    }
    // The stay is still inside, so the exit can be tried again. If the first
    // one did go through, the second answers 409.
    setError("No se pudo registrar la salida. Intenta de nuevo.");
  }

  if (receipt) return <Receipt receipt={receipt} onClose={onClose} />;

  return (
    <section className="card exit">
      <h2>Verificar salida</h2>
      <p className="muted">Revisa que los datos del ingreso coincidan con el vehículo que sale.</p>
      <dl className="exit-data">
        <dt>{plateLabel(stay.tipoVehiculo)}</dt>
        <dd>
          <span className={`${plateClass(stay.tipoVehiculo)} plate-large`}>{stay.placa}</span>
        </dd>
        <dt>Tipo</dt>
        <dd>{VEHICLE_TYPES[stay.tipoVehiculo]}</dd>
        <dt>Color</dt>
        <dd>{stay.color}</dd>
        <dt>Marca</dt>
        <dd>{stay.marca ?? "—"}</dd>
        <dt>Ingreso</dt>
        <dd>
          <time dateTime={stay.horaIngreso}>{formatEntryTime(stay.horaIngreso)}</time>
        </dd>
      </dl>
      <div className="actions">
        <button type="button" className="button-primary" disabled={sending} onClick={confirmExit}>
          Confirmar salida
        </button>
        <button type="button" className="button-secondary" disabled={sending} onClick={onClose}>
          Cancelar
        </button>
      </div>
      {error && (
        <p role="alert" className="alert">
          {error}
        </p>
      )}
    </section>
  );
}

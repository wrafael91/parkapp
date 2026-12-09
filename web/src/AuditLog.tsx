import { useEffect, useState, type SubmitEvent } from "react";
import { bogotaToday, formatDateTime } from "./stay.ts";

// GET /api/bitacora (ADR 0008), with a relative URL and the default fetch, as in
// App.tsx (docs/modelo-amenazas.md, 7.3).
const LOG_URL = "/api/bitacora";
// The accounts, only for an administrator too (requirements 1.2).
const USERS_URL = "/api/usuarios";

// The 18 actions as the database stores them, with their names in Spanish, in
// the order of the catalog (docs/modelo-datos.md, 4.1).
const ACTIONS = {
  INICIO_SESION_EXITOSO: "Inicio de sesión",
  INICIO_SESION_FALLIDO: "Inicio de sesión fallido",
  ACCESO_DENEGADO: "Acceso denegado",
  INGRESO_REGISTRADO: "Ingreso",
  INGRESO_RECHAZADO_PLACA_ACTIVA: "Ingreso rechazado (placa activa)",
  INGRESO_RECHAZADO_SIN_CUPO: "Ingreso rechazado (sin cupo)",
  SALIDA_REGISTRADA: "Salida",
  ESTADIA_ANULADA: "Estadía anulada",
  ESTADIA_CORREGIDA: "Estadía corregida",
  TARIFA_CAMBIADA: "Tarifa cambiada",
  PERIODO_GRACIA_CAMBIADO: "Periodo de gracia cambiado",
  TOPE_PERIODO_CAMBIADO: "Tope por periodo cambiado",
  CUPO_CAMBIADO: "Cupos cambiados",
  CUENTA_CREADA: "Cuenta creada",
  CUENTA_DESACTIVADA: "Cuenta desactivada",
  CUENTA_REACTIVADA: "Cuenta reactivada",
  CONTRASENA_RESTABLECIDA: "Contraseña restablecida",
  CONTRASENA_CAMBIADA: "Contraseña cambiada",
};

// The tables an event can be about (docs/modelo-datos.md, 4.1), in words, for
// the events without a plate, a code or an account name.
const RECORD_KINDS = {
  estadia: "Estadía",
  usuario: "Cuenta",
  sesion: "Sesión",
  tarifa: "Tarifa",
  periodo_gracia: "Periodo de gracia",
  tope_periodo: "Tope por periodo",
  cupo: "Cupos",
};

// Why a sign-in failed (NFR-03), as the detail of INICIO_SESION_FALLIDO says it.
const SIGN_IN_FAILURES = {
  CREDENCIALES_INVALIDAS: "Contraseña incorrecta",
  CUENTA_DESACTIVADA: "Cuenta desactivada",
  CUENTA_BLOQUEADA: "Cuenta bloqueada",
  CUENTA_INEXISTENTE: "Cuenta inexistente",
};

// An event as the API answers it. The id is text, since it is a BIGINT; usuario
// is the account that acted, or null; referencia is the plate or the code of a
// stay or the name of an account; detalle goes as stored (RI-14).
type Evento = {
  id: string;
  accion: keyof typeof ACTIONS;
  ocurridoEn: string;
  usuario: { id: number; nombre: string } | null;
  ip: string | null;
  entidad: keyof typeof RECORD_KINDS | null;
  entidadId: number | null;
  referencia: string | null;
  detalle: Record<string, string | number | null> | null;
};

type Filters = { desde: string; hasta: string; accion: string; usuario: string };

// An account of GET /api/usuarios, as the user filter uses it.
type Account = { id: number; nombre: string; activa: boolean };

type Accounts =
  { status: "loading" } | { status: "failed" } | { status: "loaded"; accounts: Account[] };

type Result =
  | { status: "loading" }
  | { status: "failed" }
  | { status: "rejected"; message: string }
  | { status: "loaded"; events: Evento[]; hayMas: boolean };

// Who acted: the account, or "Sistema" for a script, with neither a user nor an
// IP (RI-18); with an IP but no user, nobody was signed in, as in a failed
// sign-in.
function actor(event: Evento): string {
  if (event.usuario !== null) return event.usuario.nombre;
  return event.ip === null ? "Sistema" : "—";
}

// What the event is about: the plate or the code, the name of the account, or
// the kind of record. A denied access is about no record.
function about(event: Evento): string {
  if (event.referencia !== null) return event.referencia;
  return event.entidad === null ? "—" : RECORD_KINDS[event.entidad];
}

// The detail in words: why a sign-in failed and what a denied access asked for;
// any other detail as "key: value", with "—" for an empty value.
function detail(event: Evento): string {
  const detalle = event.detalle;
  if (detalle === null) return "—";
  if (event.accion === "INICIO_SESION_FALLIDO") {
    return SIGN_IN_FAILURES[detalle.motivo as keyof typeof SIGN_IN_FAILURES];
  }
  if (event.accion === "ACCESO_DENEGADO") return `${detalle.metodo} ${detalle.ruta}`;
  return Object.entries(detalle)
    .map(([key, value]) => `${key}: ${value ?? "—"}`)
    .join(" · ");
}

// The audit log (US-14, FR-19), only for an administrator (requirements 1.2):
// the events of a range of days in Bogotá, of one action or all and of the
// account that acted or all, the 500 most recent. It only reads
// (NFR-12); the API checks the role anyway (A-19).
export default function AuditLog({ onSessionEnded }: { onSessionEnded: () => void }) {
  // Today in Bogotá, whatever the time zone of the computer, as both ends of the
  // range (FR-19).
  const [desde, setDesde] = useState(() => bogotaToday(new Date()));
  const [hasta, setHasta] = useState(() => bogotaToday(new Date()));
  const [accion, setAccion] = useState("");
  const [usuario, setUsuario] = useState("");
  const [accounts, setAccounts] = useState<Accounts>({ status: "loading" });
  const [result, setResult] = useState<Result>({ status: "loading" });

  async function search(filters: Filters, signal?: AbortSignal) {
    // The API answers 400 to these, so it is not asked: both days, in order.
    // AAAA-MM-DD compares as text.
    const rejection =
      filters.desde === "" || filters.hasta === ""
        ? "Elige las dos fechas."
        : filters.desde > filters.hasta
          ? "«Desde» no puede ser posterior a «Hasta»."
          : null;
    if (rejection !== null) {
      setResult({ status: "rejected", message: rejection });
      return;
    }
    const query = new URLSearchParams({ desde: filters.desde, hasta: filters.hasta });
    if (filters.accion !== "") query.set("accion", filters.accion);
    if (filters.usuario !== "") query.set("usuario", filters.usuario);
    setResult({ status: "loading" });
    // null when the server cannot be reached or the screen closed.
    const response = await fetch(`${LOG_URL}?${query}`, { signal }).catch(() => null);
    if (signal?.aborted) return;
    if (response?.ok) {
      const body: { eventos: Evento[]; hayMas: boolean } = await response.json();
      setResult({ status: "loaded", events: body.eventos, hayMas: body.hayMas });
    } else if (response?.status === 401) {
      onSessionEnded();
    } else {
      setResult({ status: "failed" });
    }
  }

  // Every account by name, the deactivated ones too: their events keep who acted
  // (requirements 1.3, decision 3).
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
    // Today's events, when the screen appears, and the accounts for the user
    // filter.
    const controller = new AbortController();
    search({ desde, hasta, accion: "", usuario: "" }, controller.signal);
    loadAccounts(controller.signal);
    return () => controller.abort();
    // Only once: later searches come from the form.
  }, []);

  // A range of one day is the usual search, so Hasta follows a Desde that passes
  // it, as in History.
  function changeDesde(value: string) {
    setDesde(value);
    if (value !== "" && (hasta === "" || hasta < value)) setHasta(value);
  }

  function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    search({ desde, hasta, accion, usuario });
  }

  return (
    <section className="card">
      <h2>Bitácora</h2>
      <form className="audit-filters" onSubmit={handleSubmit}>
        <label>
          Desde
          <input type="date" value={desde} onChange={(event) => changeDesde(event.target.value)} />
        </label>
        <label>
          Hasta
          <input type="date" value={hasta} onChange={(event) => setHasta(event.target.value)} />
        </label>
        <label>
          Acción
          <select value={accion} onChange={(event) => setAccion(event.target.value)}>
            <option value="">Todas</option>
            {Object.entries(ACTIONS).map(([value, name]) => (
              <option key={value} value={value}>
                {name}
              </option>
            ))}
          </select>
        </label>
        <div className="audit-user">
          <label>
            Usuario
            <select
              value={usuario}
              onChange={(event) => setUsuario(event.target.value)}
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
            <p className="muted">No se pudo cargar la lista de usuarios.</p>
          )}
        </div>
        <button type="submit" className="button-primary" disabled={result.status === "loading"}>
          Buscar
        </button>
      </form>
      {result.status === "loading" && <p className="muted">Cargando…</p>}
      {result.status === "failed" && (
        <p role="alert" className="alert">
          No se pudo cargar la bitácora.
        </p>
      )}
      {result.status === "rejected" && (
        <p role="alert" className="alert">
          {result.message}
        </p>
      )}
      {result.status === "loaded" && result.events.length === 0 && (
        <p className="muted">No hay eventos con esos filtros.</p>
      )}
      {result.status === "loaded" && result.hayMas && (
        <p className="muted">
          Se muestran los 500 eventos más recientes. Acorta las fechas o elige una acción o un
          usuario para ver los demás.
        </p>
      )}
      {result.status === "loaded" && result.events.length > 0 && (
        // On a phone the table scrolls inside its card, not the whole page.
        <div className="table-scroll">
          <table className="stays audit-log">
            <thead>
              <tr>
                <th>Fecha y hora</th>
                <th>Usuario</th>
                <th>Acción</th>
                <th>Sobre</th>
                <th>Detalle</th>
                <th>IP</th>
              </tr>
            </thead>
            <tbody>
              {result.events.map((event) => (
                <tr key={event.id}>
                  <td>
                    <time dateTime={event.ocurridoEn}>{formatDateTime(event.ocurridoEn)}</time>
                  </td>
                  <td>{actor(event)}</td>
                  <td>{ACTIONS[event.accion]}</td>
                  <td>{about(event)}</td>
                  <td>{detail(event)}</td>
                  <td>{event.ip ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}

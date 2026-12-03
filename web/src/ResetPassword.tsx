import { useState, type SubmitEvent } from "react";

// An account as the API answers it (ADR 0008), without its password.
type Usuario = {
  id: number;
  nombre: string;
  correo: string;
  rol: "ADMINISTRADOR" | "OPERADOR";
  activa: boolean;
  creadaEn: string;
};

// US-04: the administrator resets the password of an operator who forgot it.
// The operator's sessions end, and the temporary password must change before
// anything else (RI-16). The server checks every rule.
export default function ResetPassword({
  user,
  onReset,
  onClose,
  onSessionEnded,
}: {
  user: Usuario;
  onReset: (user: Usuario) => void;
  onClose: () => void;
  onSessionEnded: () => void;
}) {
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  async function handleSubmit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setSending(true);
    // The default fetch, without credentials (docs/modelo-amenazas.md, 7.3);
    // null when the server cannot be reached.
    const response = await fetch(`/api/usuarios/${user.id}/contrasena`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contrasena: form.get("contrasena") }),
    }).catch(() => null);
    setSending(false);
    if (response?.ok) {
      onReset(await response.json());
      return;
    }
    if (response?.status === 401) {
      onSessionEnded();
      return;
    }
    // The password stays in the form, so it can be fixed and sent again.
    const body = response === null ? null : await response.json().catch(() => null);
    setError(resetError(response?.status, body?.error?.codigo));
  }

  return (
    <section className="card exit correction">
      <h2>Restablecer contraseña</h2>
      <p className="muted">
        Sus sesiones abiertas se cerrarán, y deberá cambiar la contraseña temporal al entrar.
        Entrégasela en persona.
      </p>
      <dl className="exit-data">
        <dt>Nombre</dt>
        <dd>{user.nombre}</dd>
        <dt>Correo</dt>
        <dd>{user.correo}</dd>
        <dt>Estado</dt>
        <dd>{user.activa ? "Activa" : "Inactiva"}</dd>
      </dl>
      <form onSubmit={handleSubmit}>
        <label>
          Contraseña temporal
          <input
            name="contrasena"
            type={showPassword ? "text" : "password"}
            maxLength={64}
            autoComplete="new-password"
            required
          />
        </label>
        <label className="checkbox">
          <input
            type="checkbox"
            checked={showPassword}
            onChange={(event) => setShowPassword(event.target.checked)}
          />
          Mostrar contraseña
        </label>
        <p className="muted">De 15 a 64 caracteres.</p>
        <div className="actions">
          <button type="submit" className="button-primary" disabled={sending}>
            Restablecer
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
      </form>
    </section>
  );
}

// The page reads the API's status or error code (ADR 0008, decision 6) and
// writes its own message.
function resetError(status: number | undefined, codigo: string | undefined): string {
  // NFR-02: also for a password equal to the operator's email.
  if (codigo === "CONTRASENA_COMUN") {
    return "Esa contraseña es muy común o aparece en filtraciones. Elige otra.";
  }
  switch (status) {
    case 400:
      return "La contraseña temporal debe tener de 15 a 64 caracteres.";
    case 403:
      return "Solo un administrador puede restablecer contraseñas.";
    case 404:
      return "La cuenta ya no existe.";
    case 409:
      return "Solo se restablece la contraseña de cuentas de operador.";
    default:
      return "No se pudo restablecer la contraseña. Intenta de nuevo.";
  }
}

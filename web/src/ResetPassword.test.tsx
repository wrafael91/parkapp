import { render, screen } from "@testing-library/react";
import userEvent, { type UserEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import ResetPassword from "./ResetPassword.tsx";
import { jsonResponse, stubFetch } from "./test-helpers.ts";

// An operator account as the API answers it (ADR 0008).
const OPERATOR = {
  id: 7,
  nombre: "Operadora de prueba",
  correo: "operadora@example.com",
  rol: "OPERADOR" as const,
  activa: true,
  creadaEn: "2026-11-17T01:30:00.000Z",
};
const TEMPORARY = "una contraseña temporal para la operadora";

function apiError(codigo: string) {
  return { error: { codigo, mensaje: "Un mensaje de la API que la página no muestra." } };
}

function renderPanel(user = OPERATOR) {
  const onReset = vi.fn();
  const onClose = vi.fn();
  const onSessionEnded = vi.fn();
  render(
    <ResetPassword
      user={user}
      onReset={onReset}
      onClose={onClose}
      onSessionEnded={onSessionEnded}
    />,
  );
  return { onReset, onClose, onSessionEnded };
}

function field(): HTMLInputElement {
  return screen.getByLabelText("Contraseña temporal");
}

async function submit(user: UserEvent) {
  await user.type(field(), TEMPORARY);
  await user.click(screen.getByRole("button", { name: "Restablecer" }));
}

describe("ResetPassword (US-04)", () => {
  it("shows the account and asks for a temporary password", () => {
    renderPanel({ ...OPERATOR, activa: false });
    screen.getByRole("heading", { name: "Restablecer contraseña" });
    screen.getByText("Operadora de prueba");
    screen.getByText("operadora@example.com");
    screen.getByText("Inactiva");
    screen.getByText(
      "Sus sesiones abiertas se cerrarán, y deberá cambiar la contraseña temporal al entrar. Entrégasela en persona.",
    );
    expect(field().type).toBe("password");
    expect(field().required).toBe(true);
    expect(field().maxLength).toBe(64);
    expect(field().autocomplete).toBe("new-password");
  });

  it("shows the password only while Mostrar contraseña is checked", async () => {
    const user = userEvent.setup();
    renderPanel();
    await user.click(screen.getByLabelText("Mostrar contraseña"));
    expect(field().type).toBe("text");
    await user.click(screen.getByLabelText("Mostrar contraseña"));
    expect(field().type).toBe("password");
  });

  it("sends the temporary password and hands back the account as the API answers it", async () => {
    // Deactivated by another administrator meanwhile: the list shows the truth.
    const answered = { ...OPERATOR, activa: false };
    const fetchMock = stubFetch(jsonResponse(200, answered));
    const user = userEvent.setup();
    const { onReset } = renderPanel();

    await submit(user);

    await vi.waitFor(() => expect(onReset).toHaveBeenCalledWith(answered));
    // A relative URL and the default fetch (docs/modelo-amenazas.md, 7.3).
    expect(fetchMock).toHaveBeenCalledWith("/api/usuarios/7/contrasena", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ contrasena: TEMPORARY }),
    });
  });

  it("waits for the answer with both buttons disabled", async () => {
    let answer: (response: Response) => void = () => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(() => new Promise<Response>((resolve) => (answer = resolve))),
    );
    const user = userEvent.setup();
    const { onReset } = renderPanel();

    await submit(user);

    const reset = screen.getByRole("button", { name: "Restablecer" });
    const cancel = screen.getByRole("button", { name: "Cancelar" });
    expect([reset.hasAttribute("disabled"), cancel.hasAttribute("disabled")]).toEqual([true, true]);
    answer(jsonResponse(200, OPERATOR));
    await vi.waitFor(() => expect(onReset).toHaveBeenCalled());
  });

  it("closes without sending anything", async () => {
    const fetchMock = stubFetch();
    const user = userEvent.setup();
    const { onClose } = renderPanel();

    await user.click(screen.getByRole("button", { name: "Cancelar" }));

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    [
      "a short or long password",
      jsonResponse(400, apiError("ENTRADA_INVALIDA")),
      "La contraseña temporal debe tener de 15 a 64 caracteres.",
    ],
    [
      "a common or breached password",
      jsonResponse(400, apiError("CONTRASENA_COMUN")),
      "Esa contraseña es muy común o aparece en filtraciones. Elige otra.",
    ],
    [
      "an operator session",
      jsonResponse(403, apiError("ACCESO_DENEGADO")),
      "Solo un administrador puede restablecer contraseñas.",
    ],
    [
      "an account that no longer exists",
      jsonResponse(404, apiError("NO_ENCONTRADO")),
      "La cuenta ya no existe.",
    ],
    [
      "an administrator account",
      jsonResponse(409, apiError("CUENTA_NO_OPERADOR")),
      "Solo se restablece la contraseña de cuentas de operador.",
    ],
    [
      "a server error",
      jsonResponse(500, apiError("ERROR_INTERNO")),
      "No se pudo restablecer la contraseña. Intenta de nuevo.",
    ],
    [
      "a server that cannot be reached",
      new TypeError("Failed to fetch"),
      "No se pudo restablecer la contraseña. Intenta de nuevo.",
    ],
  ])("explains %s and keeps the password", async (_case, answer, message) => {
    stubFetch(answer);
    const user = userEvent.setup();
    const { onReset } = renderPanel();

    await submit(user);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(message);
    expect(field().value).toBe(TEMPORARY);
    expect(onReset).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Restablecer" }).hasAttribute("disabled")).toBe(
      false,
    );
  });

  it("goes back to sign in when the session ended", async () => {
    stubFetch(jsonResponse(401, apiError("NO_AUTENTICADO")));
    const user = userEvent.setup();
    const { onReset, onSessionEnded } = renderPanel();

    await submit(user);

    await vi.waitFor(() => expect(onSessionEnded).toHaveBeenCalledTimes(1));
    expect(onReset).not.toHaveBeenCalled();
  });
});

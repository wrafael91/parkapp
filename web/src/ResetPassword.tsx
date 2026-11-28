// An account as the API answers it (ADR 0008), without its password.
type Usuario = {
  id: number;
  nombre: string;
  correo: string;
  rol: "ADMINISTRADOR" | "OPERADOR";
  activa: boolean;
  creadaEn: string;
};

export default function ResetPassword(_props: {
  user: Usuario;
  onReset: (user: Usuario) => void;
  onClose: () => void;
  onSessionEnded: () => void;
}) {
  return null;
}

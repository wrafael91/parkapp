import type { Prisma } from "../../generated/prisma/client.js";
import { checkNewPassword } from "./password.js";
import { applyPasswordReset } from "./password-reset.js";

// Receives the transaction it runs in, like the session service.
type Db = Prisma.TransactionClient;

interface ResetAdministratorPasswordInput {
  email: string;
  password: string;
  now: Date;
}

export type ResetAdministratorPasswordResult =
  | { ok: true; userId: number }
  | { ok: false; reason: "passwordLength" | "commonPassword" | "notFound" | "notAdministrator" };

// The recovery script resets an administrator's password when nobody can sign
// in as one: an operator's password is reset from the app (FR-05). Whoever runs
// the script proved who they are by signing in to AWS with MFA to open Session
// Manager (requisitos 1.3).
export async function resetAdministratorPassword(
  db: Db,
  input: ResetAdministratorPasswordInput,
): Promise<ResetAdministratorPasswordResult> {
  // NFR-02: from 15 to 64 characters, not common or breached, not the email.
  const problem = checkNewPassword(input.password, input.email);
  if (problem !== null) {
    return { ok: false, reason: problem };
  }
  // RI-15: emails are stored and looked up in lowercase, without spaces.
  const email = input.email.trim().toLowerCase();
  const user = await db.user.findUnique({ where: { email } });
  if (user === null) {
    return { ok: false, reason: "notFound" };
  }
  // An administrator resets an operator's password from the app (FR-05,
  // US-04), with his user and IP in the audit log.
  if (user.role !== "ADMINISTRATOR") {
    return { ok: false, reason: "notAdministrator" };
  }
  // The system resets it, not a person signed in to the app, so the event has
  // no user and no IP (RI-18).
  await applyPasswordReset(db, {
    userId: user.id,
    password: input.password,
    now: input.now,
    resetBy: null,
  });
  return { ok: true, userId: user.id };
}

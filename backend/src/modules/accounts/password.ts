import { hash, verify } from "@node-rs/argon2";
import { COMMON_PASSWORDS } from "./common-passwords.js";

// NFR-01: Argon2id with the OWASP minimum parameters (19 MiB, 2 iterations,
// 1 thread). Argon2id is the library default; the tests check the hash prefix.
// The library's Algorithm enum is not passed because it does not exist at
// runtime (it is a const enum). 19 MiB per hash suits a server with 1 GB.
const HASH_OPTIONS = { memoryCost: 19_456, timeCost: 2, parallelism: 1 };

// NFR-02: from 15 to 64 characters, without composition rules.
const MIN_LENGTH = 15;
const MAX_LENGTH = 64;

// NFR-02: passwords tied to this system or common in Spanish, which the list
// from SecLists (mostly in English) does not have. In lowercase, and only of 15
// to 64 characters: shorter or longer ones are already rejected by their length.
const CONTEXT_PASSWORDS = [
  "roloparkrolopark",
  "rolopark1234567",
  "rolopark12345678",
  "rolopark123456789",
  "www.rolopark.com",
  "parkapp12345678",
  "parkapp123456789",
  "parqueadero2026",
  "parqueadero12345",
  "parqueadero123456",
  "parqueadero123456789",
  "parqueaderobogota",
  "contraseña12345",
  "contraseña123456",
  "contraseña123456789",
  "contrasena12345",
  "contrasena123456",
  "contrasena123456789",
  "contraseñasegura",
  "contrasenasegura",
  "micontraseñasegura",
  "micontrasenasegura",
  "contraseñatemporal",
  "contrasenatemporal",
  "contraseñainicial",
  "contrasenainicial",
  "contraseñarolopark",
  "contrasenarolopark",
];

const REJECTED_PASSWORDS = new Set([...COMMON_PASSWORDS, ...CONTEXT_PASSWORDS]);

export function hashPassword(password: string): Promise<string> {
  return hash(password, HASH_OPTIONS);
}

export function verifyPassword(passwordHash: string, password: string): Promise<boolean> {
  return verify(passwordHash, password);
}

// Counts characters (Unicode code points), not bytes or UTF-16 units.
export function isAcceptableLength(password: string): boolean {
  const length = [...password].length;
  return length >= MIN_LENGTH && length <= MAX_LENGTH;
}

export type NewPasswordProblem = "passwordLength" | "commonPassword";

// NFR-02: the rules for every new password (creating an account, a reset, a
// change), or null if it is accepted. The password is compared whole, without
// capitals and keeping its spaces, with the list of common and breached
// passwords and with the account's email. Passwords already stored are not
// checked again: only their hash is kept.
export function checkNewPassword(password: string, email: string): NewPasswordProblem | null {
  if (!isAcceptableLength(password)) return "passwordLength";
  const lowercase = password.toLowerCase();
  if (REJECTED_PASSWORDS.has(lowercase) || lowercase === email.trim().toLowerCase()) {
    return "commonPassword";
  }
  return null;
}

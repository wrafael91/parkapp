import { describe, expect, it } from "vitest";
import { COMMON_PASSWORDS } from "./common-passwords.js";
import { checkNewPassword, hashPassword, isAcceptableLength, verifyPassword } from "./password.js";

const PASSWORD = "una frase de paso bastante larga";

describe("hashPassword and verifyPassword (NFR-01)", () => {
  it("hashes with Argon2id and the OWASP minimum parameters", async () => {
    const hash = await hashPassword(PASSWORD);

    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(hash).not.toContain(PASSWORD);
  });

  it("uses a different salt for each hash", async () => {
    expect(await hashPassword(PASSWORD)).not.toBe(await hashPassword(PASSWORD));
  });

  it("verifies the right password and rejects a wrong one", async () => {
    const hash = await hashPassword(PASSWORD);

    expect(await verifyPassword(hash, PASSWORD)).toBe(true);
    expect(await verifyPassword(hash, `${PASSWORD}!`)).toBe(false);
  });
});

describe("isAcceptableLength (NFR-02)", () => {
  it.each([
    [14, false],
    [15, true],
    [64, true],
    [65, false],
  ])("a password of %i characters is acceptable: %s", (length, expected) => {
    expect(isAcceptableLength("a".repeat(length))).toBe(expected);
  });

  it("counts characters, not bytes or UTF-16 units", () => {
    // "ñ" takes 2 bytes, and "🚗" takes 2 UTF-16 units (4 bytes).
    expect(isAcceptableLength("ñ".repeat(40))).toBe(true);
    expect(isAcceptableLength("🚗".repeat(8))).toBe(false);
    expect(isAcceptableLength("🚗".repeat(33))).toBe(true);
  });
});

describe("the list of common and breached passwords (NFR-02)", () => {
  it("has the 10,898 passwords of 15 to 64 characters of the source", () => {
    expect(COMMON_PASSWORDS).toHaveLength(10_898);
    for (const password of COMMON_PASSWORDS) {
      expect([...password].length).toBeGreaterThanOrEqual(15);
      expect([...password].length).toBeLessThanOrEqual(64);
    }
  });

  it("is in lowercase and without duplicates", () => {
    expect(COMMON_PASSWORDS.every((password) => password === password.toLowerCase())).toBe(true);
    expect(new Set(COMMON_PASSWORDS).size).toBe(COMMON_PASSWORDS.length);
  });
});

describe("checkNewPassword (NFR-02)", () => {
  const EMAIL = "operador.prueba@rolopark.com";

  // "ñ" is not in the list, which comes from an ASCII source.
  it.each([
    [14, "passwordLength"],
    [15, null],
    [64, null],
    [65, "passwordLength"],
  ])("answers a password of %i characters with %s", (length, expected) => {
    expect(checkNewPassword("ñ".repeat(length), EMAIL)).toBe(expected);
  });

  it("counts characters, not bytes or UTF-16 units", () => {
    expect(checkNewPassword("🚗".repeat(8), EMAIL)).toBe("passwordLength");
    expect(checkNewPassword("🚗".repeat(33), EMAIL)).toBeNull();
  });

  it("accepts a long passphrase", () => {
    expect(checkNewPassword(PASSWORD, EMAIL)).toBeNull();
  });

  it("rejects every password of the list", () => {
    const accepted = COMMON_PASSWORDS.filter(
      (password) => checkNewPassword(password, EMAIL) === null,
    );

    expect(accepted).toEqual([]);
  });

  it("rejects a password of the list whatever its capitals", () => {
    expect(checkNewPassword("1qaz2wsx3edc4rfv", EMAIL)).toBe("commonPassword");
    expect(checkNewPassword("1QAZ2wsx3EDC4rfv", EMAIL)).toBe("commonPassword");
    expect(checkNewPassword("VACANCY009-SAFARI", EMAIL)).toBe("commonPassword");
  });

  it("compares the whole password: spaces count, and a longer one that contains it is accepted", () => {
    expect(checkNewPassword(" 1qaz2wsx3edc4rfv", EMAIL)).toBeNull();
    expect(checkNewPassword("1qaz2wsx3edc4rfv ", EMAIL)).toBeNull();
    expect(checkNewPassword("mi clave 1qaz2wsx3edc4rfv de siempre", EMAIL)).toBeNull();
  });

  it.each(["roloparkrolopark", "Parqueadero2026", "contraseñatemporal", "ContrasenaTemporal"])(
    "rejects %s, a password tied to this system or common in Spanish",
    (password) => {
      expect(checkNewPassword(password, EMAIL)).toBe("commonPassword");
    },
  );

  it("rejects the account's email, whatever its capitals and the spaces around the email", () => {
    expect(checkNewPassword(EMAIL, EMAIL)).toBe("commonPassword");
    expect(checkNewPassword("Operador.Prueba@RoloPark.com", EMAIL)).toBe("commonPassword");
    expect(checkNewPassword(EMAIL, "  Operador.Prueba@RoloPark.com ")).toBe("commonPassword");
  });

  it("accepts another account's email and a password that only contains the email", () => {
    expect(checkNewPassword("otra.persona@rolopark.com", EMAIL)).toBeNull();
    expect(checkNewPassword(`${EMAIL} 2026`, EMAIL)).toBeNull();
  });

  it("answers the length first, for a short password that is also common", () => {
    expect(checkNewPassword("password", "password")).toBe("passwordLength");
  });
});

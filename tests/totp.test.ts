import { describe, it, expect } from "vitest";
import crypto from "node:crypto";
import { base32Decode, base32Encode, totpCode, verifyTotp, generateTotpSecret } from "../src/auth/totp.js";

/** TOTP (RFC 6238) + base32 — la MFA de l'UI Coach. */
describe("TOTP (RFC 6238) + base32", () => {
  // Secret des vecteurs RFC : l'ASCII « 12345678901234567890 » (annexe B).
  const SECRET = base32Encode(Buffer.from("12345678901234567890", "ascii"));

  it("base32 : vecteurs officiels (réf. CPython)", () => {
    expect(base32Decode("MY")).toEqual(Buffer.from([0x66]));
    expect(base32Decode("MZXQ")).toEqual(Buffer.from([0x66, 0x6f]));
    expect(base32Decode("MZXW6")).toEqual(Buffer.from("foo", "ascii"));
    expect(base32Decode("MZXW6YQ")).toEqual(Buffer.from("foob", "ascii"));
    expect(base32Decode("MZXW6YTB")).toEqual(Buffer.from("fooba", "ascii"));
    expect(base32Decode("MZXW6YTBPI")).toEqual(Buffer.from("foobaz", "ascii"));
    // Insensible à la casse, aux espaces et aux `=` de bourrage.
    expect(base32Decode("m z x w 6 y t b p i")).toEqual(Buffer.from("foobaz", "ascii"));
    expect(base32Decode("MZXW6YTBPI======")).toEqual(Buffer.from("foobaz", "ascii"));
  });

  it("base32 : round-trip aléatoire (encode → decode)", () => {
    for (let i = 0; i < 30; i++) {
      const bytes = crypto.randomBytes(1 + (i % 20));
      const enc = base32Encode(bytes);
      expect(base32Decode(enc)).toEqual(bytes);
      expect(enc).toMatch(/^[A-Z2-7]+$/);
    }
  });

  it("base32 : refuse l'alphabet invalide / vide", () => {
    expect(() => base32Decode("")).toThrow();
    expect(() => base32Decode("0189")).toThrow();
  });

  it("TOTP : vecteurs officiels RFC 6238 (annexe B, SHA1, X=30s)", () => {
    expect(totpCode(SECRET, new Date(59_000), { digits: 8 })).toBe("94287082");
    expect(totpCode(SECRET, new Date(1_111_111_109_000), { digits: 8 })).toBe("07081804");
    expect(totpCode(SECRET, new Date(1_111_111_111_000), { digits: 8 })).toBe("14050471");
    // 6 chiffres par défaut = même troncature modulo 10^6.
    expect(totpCode(SECRET, new Date(59_000))).toBe("287082");
  });

  it("verifyTotp : fenêtre ±1 pas (pas +2 / -2 refusés)", () => {
    const secret = generateTotpSecret();
    const now = new Date(3_615_000); // t = 3615 s : milieu du pas 120 (3600–3630).
    const mid = totpCode(secret, now);
    const prev = totpCode(secret, new Date(3_585_000)); // pas 119
    const prev2 = totpCode(secret, new Date(3_555_000)); // pas 118
    const next = totpCode(secret, new Date(3_645_000)); // pas 121
    const next2 = totpCode(secret, new Date(3_675_000)); // pas 122
    expect(verifyTotp(secret, mid, now)).toBe(true);
    expect(verifyTotp(secret, prev, now)).toBe(true);
    expect(verifyTotp(secret, next, now)).toBe(true);
    expect(verifyTotp(secret, prev2, now)).toBe(false);
    expect(verifyTotp(secret, next2, now)).toBe(false);
  });

  it("verifyTotp : formats de saisie (longueur, non-chiffres, espaces)", () => {
    const secret = generateTotpSecret();
    const now = new Date(3_615_000);
    const code = totpCode(secret, now);
    expect(verifyTotp(secret, code, now)).toBe(true);
    expect(verifyTotp(secret, "12345", now)).toBe(false); // 5 chiffres
    expect(verifyTotp(secret, "1234567", now)).toBe(false); // 7 chiffres
    expect(verifyTotp(secret, "abc", now)).toBe(false);
    // Espaces tolérés (code tapé « 123 456 »).
    expect(verifyTotp(secret, code.slice(0, 3) + " " + code.slice(3), now)).toBe(true);
  });

  it("generateTotpSecret : 32 caractères base32, 20 octets", () => {
    const s = generateTotpSecret();
    expect(s).toMatch(/^[A-Z2-7]{32}$/);
    expect(base32Decode(s).length).toBe(20);
    // Un secret généré est utilisable dans la boucle de validation.
    const now = new Date(3_615_000);
    expect(verifyTotp(s, totpCode(s, now), now)).toBe(true);
  });
});

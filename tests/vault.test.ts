import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { encryptJson, decryptJson, encryptCredentials, decryptCredentials, deriveKey } from "../src/crypto/vault.js";

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

describe("coffre-fort AES-256-GCM", () => {
  const key = deriveKey(KEY);

  it("chiffre/déchiffre un JSON avec IV aléatoire (pas de plaintext en clair)", () => {
    const plain = JSON.stringify({ api_key: "secret-123", base_url: "https://x" });
    const a = encryptJson(plain, key);
    const b = encryptJson(plain, key);
    expect(a).not.toContain("secret-123");
    expect(a).not.toEqual(b); // IV aléatoire
    expect(decryptJson(a, key)).toEqual(plain);
  });

  it("refuse un ciphertext inconnu", () => {
    expect(() => decryptJson("pas-un-ciphertext", key)).toThrow();
  });

  it("refuse une clé erronée (auth tag GCM)", () => {
    const plain = JSON.stringify({ token: "x" });
    const cipher = encryptJson(plain, key);
    const wrong = deriveKey("0000000000000000000000000000000000000000000000000000000000000000");
    expect(() => decryptJson(cipher, wrong)).toThrow();
  });

  it("credentials : roundtrip + chiffrement aléatoire (IV) mais déchiffrable", () => {
    const creds = { b: "2", a: "1" };
    const c1 = encryptCredentials(creds, KEY);
    const c2 = encryptCredentials({ a: "1", b: "2" }, KEY);
    // IV aléatoire : le ciphertext varie, mais le plaintext (trié) est identique après déchiffrement.
    expect(c1).not.toEqual(c2);
    const out1 = decryptCredentials(c1, KEY);
    const out2 = decryptCredentials(c2, KEY);
    expect(out1).toEqual(creds);
    expect(out1).toEqual(out2);
  });
});

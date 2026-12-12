import crypto from "node:crypto";

/**
 * TOTP (RFC 6238) — MFA de l'UI Coach.
 *
 * Implémentation maison, sans dépendance : secret base32, HMAC-SHA1,
 * période 30 s, 6 chiffres, fenêtre de tolérance ±1 pas (dérive d'horloge).
 *
 * Vecteurs de test : annexe B de la RFC 6238 (secret = l'ASCII
 * « 12345678901234567890 ») — cf `tests/totp.test.ts`.
 */

const B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** Décode un secret base32 (insensible à la casse, `=` et espaces tolérés). */
export function base32Decode(input: string): Buffer {
  const clean = input.replace(/[\s=]/g, "").toUpperCase();
  if (clean.length === 0 || !/^[A-Z2-7]+$/.test(clean)) {
    throw new Error("Secret TOTP invalide : base32 attendu (A–Z, 2–7).");
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const c of clean) {
    value = (value << 5) | B32_ALPHABET.indexOf(c);
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((value >>> bits) & 0xff);
      value &= (1 << bits) - 1;
    }
  }
  return Buffer.from(out);
}

/** Encode des octets en base32 (sans `=`), pour `generateTotpSecret` et les tests. */
export function base32Encode(bytes: Buffer): string {
  let out = "";
  let bits = 0;
  let value = 0;
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += B32_ALPHABET[(value >>> bits) & 0x1f];
      value &= (1 << bits) - 1;
    }
  }
  // Groupe final : les bits restants en HAUT du groupe, zéro-bourrés à droite
  // (ex. « f » = 0x66 → 01100|0110 → « MY », pas « M »).
  if (bits > 0) out += B32_ALPHABET[value << (5 - bits)];
  return out;
}

function totpAt(secret: Buffer, counter: number, digits: number): string {
  // Counter sur 8 octets, big-endian (RFC 4226).
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", secret).update(buf).digest();
  // Troncature dynamique : l'octet DERNIER du digest donne le décalage.
  const off = (h[h.length - 1] ?? 0) & 0x0f;
  const b1 = (h[off] ?? 0) & 0x7f;
  const b2 = h[off + 1] ?? 0;
  const b3 = h[off + 2] ?? 0;
  const b4 = h[off + 3] ?? 0;
  const bin = (b1 << 24) | (b2 << 16) | (b3 << 8) | b4;
  return String(bin % 10 ** digits).padStart(digits, "0");
}

function timingSafeEq(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/** Code TOTP à l'instant donné (utilisé par les tests, pas par la validation). */
export function totpCode(secret: string, at: Date, opts?: { digits?: 6 | 8 }): string {
  const counter = Math.floor(at.getTime() / 1000 / 30);
  return totpAt(base32Decode(secret), counter, opts?.digits ?? 6);
}

/**
 * Vérifie un code saisi (6 chiffres) avec une fenêtre ±1 pas autour de
 * `now` (latence de frappe / légère dérive d'horloge).
 */
export function verifyTotp(secret: string, code: string, now: Date = new Date()): boolean {
  const clean = code.replace(/\D/g, "");
  if (clean.length !== 6) return false;
  const counter = Math.floor(now.getTime() / 1000 / 30);
  for (const w of [-1, 0, 1]) {
    if (timingSafeEq(totpAt(base32Decode(secret), counter + w, 6), clean)) return true;
  }
  return false;
}

/**
 * Génère un secret TOTP aléatoire (20 octets → 32 caractères base32).
 *
 * Multi-coach : le secret est généré À LA CRÉATION du coach (API admin) ou
 * au (ré)enrôlement auto-service (« Ma sécurité »), chiffré (vault) dans
 * `coaches.totp_secret` et retourné UNE SEULE FOIS — plus de variable env.
 * Compatible avec n'importe quel gestionnaire d'identifiants
 * (OTPAuth, 1Password…).
 */
export function generateTotpSecret(): string {
  return base32Encode(crypto.randomBytes(20));
}

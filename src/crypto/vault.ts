import crypto from "node:crypto";

/**
 * Coffre-fort : chiffrement AES-256-GCM des identifiants/tokens plateformes.
 *
 * La clé de chiffrement (32 octets) est dérivée par SHA-256 de `HALEX_MASTER_KEY`
 * afin de pouvoir fournir la clé sous n'importe quel encodage (hex/base64)
 * tout en garantissant une clé de 256 bits.
 *
 * Format de ciphertext stocké : `v1:<base64(iv[12] | authTag[16] | ciphertext)>`
 */

const PREFIX = "v1:";

export function deriveKey(masterKey: string): Buffer {
  return crypto.createHash("sha256").update(masterKey).digest();
}

export function encryptJson(plain: string, key: Buffer): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const enc = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + Buffer.concat([iv, tag, enc]).toString("base64");
}

export function decryptJson(cipherText: string, key: Buffer): string {
  if (!cipherText.startsWith(PREFIX)) {
    throw new Error("Ciphertext inconnu (préfixe v1: manquant).");
  }
  const raw = Buffer.from(cipherText.slice(PREFIX.length), "base64");
  if (raw.length < 28) throw new Error("Ciphertext tronqué.");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const data = raw.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const out = Buffer.concat([decipher.update(data), decipher.final()]);
  return out.toString("utf8");
}

/** Chiffre un objet d'identifiants (jamais réaffiché en clair dans l'UI). */
export function encryptCredentials(creds: Record<string, string>, masterKey: string): string {
  const key = deriveKey(masterKey);
  // Tri déterministe des clés : même credentials => même JSON.
  const plain = JSON.stringify(
    Object.fromEntries(
      Object.entries(creds)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => [k, v] as const),
    ),
  );
  return encryptJson(plain, key);
}

/** Déchiffre un ciphertext d'identifiants. */
export function decryptCredentials<T = Record<string, string>>(cipherText: string, masterKey: string): T {
  const plain = decryptJson(cipherText, deriveKey(masterKey));
  return JSON.parse(plain) as T;
}

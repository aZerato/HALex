import crypto from "node:crypto";

/**
 * Hachage de mot de passe — scrypt (node:crypto natif, zéro dépendance).
 *
 * Chaque coach a son propre SALT aléatoire (16 octets) : même mot de passe
 * pour deux coachs ⇒ deux hachages différents (pas de rainbow table).
 * Le format stocké est `saltHex:hashHex` — un seul champ, pas de colonnes
 * séparées à double-maintenir.
 *
 * scrypt est coûteux par design (coût mémoire) : il protège contre le
 * force-brute GPU. `cost`/`blockSize`/`parallelization` sont les valeurs par
 * défaut de Node (16384 / 8 / 1) — adaptées à une app auto-hébergée à
 * faible volumétrie (quelques coachs, pas des millions d'utilisateurs).
 */

const KEYLEN = 64; // 512 bits de dérivé

export interface PasswordRecord {
  salt: string; // hex
  hash: string; // hex
}

/**
 * Hache un mot de passe avec un SEL aléatoire. Retourne le couple
 * { salt, hash } à persister.
 */
export function hashPassword(password: string): PasswordRecord {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, KEYLEN);
  return { salt: salt.toString("hex"), hash: hash.toString("hex") };
}

/**
 * Vérifie un mot de passe en temps CONSTANT (pas de distinction « inconnu » /
 * « faux » au-delà du 401 unique du login — cf. app.ts). Le `stored` est au
 * format `saltHex:hashHex`. Retourne `false` (pas d'exception) si le format
 * est inattendu.
 */
export function verifyPassword(password: string, stored: string): boolean {
  const sep = stored.indexOf(":");
  if (sep <= 0) return false;
  const saltHex = stored.slice(0, sep);
  const hashHex = stored.slice(sep + 1);
  let expected: Buffer;
  try {
    expected = crypto.scryptSync(password, Buffer.from(saltHex, "hex"), KEYLEN);
  } catch {
    return false;
  }
  const actual = Buffer.from(hashHex, "hex");
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

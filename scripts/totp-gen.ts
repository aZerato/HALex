import { generateTotpSecret } from "../src/auth/totp.js";

/**
 * Génère un secret TOTP base32 (20 octets → 32 caractères) pour
 * `HALEX_UI_TOTP_SECRET` (MFA de l'UI Coach).
 *
 *   npm run totp:gen
 *
 * Le secret retourné est compatible avec n'importe quel gestionnaire
 * d'identifiants (Google Authenticator, 1Password, Aegis…) ; le URI
 * `otpauth://` à saisir en saisie manuelle :
 *   otpauth://totp/HALex?secret=<SECRET>&digits=6&period=30&algorithm=SHA1
 */
const secret = generateTotpSecret();
console.log(secret);
console.log(`HALEX_UI_TOTP_SECRET=${secret}`);

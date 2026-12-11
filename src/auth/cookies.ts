/**
 * Cookies — Fastify 5 n'a plus de helpers cookies (`req.cookies` /
 * `reply.setCookie` retirés) : lecture/écriture manuelles, minimales.
 */

export const SESSION_COOKIE = "halex_session";
export const SESSION_TTL_S = 12 * 3600;

/** Parse l'en-tête `cookie` de la requête (clé → valeur, premier gaine). */
export function parseCookieHeader(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name.length > 0) out[name] = part.slice(eq + 1).trim();
  }
  return out;
}

/**
 * Valeur `set-cookie` de la session (HttpOnly, SameSite=Lax).
 * `secure` = le cookie ne sera renvoyé que sur HTTPS : `true` UNIQUEMENT
 * quand la requête arrive derrière le proxy TLS (Caddy,
 * `X-Forwarded-Proto: https`) — sinon un navigateur HTTP pur (dev LAN)
 * stockerait un cookie qu'il ne pourrait jamais renvoyer.
 */
export function sessionCookieHeader(token: string, secure: boolean): string {
  return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax;${secure ? " Secure" : ""}; Max-Age=${SESSION_TTL_S}`;
}

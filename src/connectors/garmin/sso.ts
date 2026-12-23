/**
 * SSO mobile Garmin — le MODE SSO (lecture + écriture) : le compte tenu est
 * celui du login, rattaché à la fiche `ATH-XXX` (1 mode par athlète).
 *
 * Flux NON-OFFICIEL (porté de `python-garminconnect` 0.3.x) :
 *  1. page de sign-in `GET <ssoBase>/mobile/sso/en_US/sign-in?clientId=
 *     GCM_IOS_DARK&service=…` → pose les cookies de session SSO (`SESSION`,
 *     `__cf_bm`, …). SANS ces cookies, le login ci-dessous est répondu
 *     429/bloqué (Cloudflare).
 *  2. attente ANTI-WAF (2–5 s, 0 en tests) : un GET→POST en rafale est flagué
 *     bot-like.
 *  3. credentials `POST <ssoBase>/mobile/api/login?clientId=…&locale=en-US&
 *     service=…` — AVEC les cookies de l'étape 1 + `Referer`/`Origin` —
 *     corps JSON `{username, password, rememberMe:true, captchaToken:""}`
 *     → `responseStatus.type` :
 *       - `SUCCESSFUL` → `serviceTicketId` ;
 *       - `MFA_REQUIRED` → 2FA (code e-mail/SMS) — refus lisible ici (le flux
 *         de code 2FA n'est PAS implémenté : le compte doit avoir la 2FA
 *         désactivée, ou la fournir hors HALex) ;
 *       - `INVALID_USERNAME_PASSWORD` → identifiants invalides ;
 *       - `CAPTCHA_REQUIRED` → bot-detection (pas de quoi fournir le captcha
 *         ici) ;
 *       - 429/427 → rate-limit / 403 → challenge Cloudflare.
 *  4. échange DI : `POST <diTokenUrl>` (`diauth.garmin.com/di-oauth2-service/
 *     oauth/token`) — `Authorization: Basic base64("<client_id>:")`, corps
 *     form `{client_id, service_ticket, grant_type, service_url}`. Chaque
 *     `DI_CLIENT_ID` est essayé à tour jusqu'au `access_token`/
 *     `refresh_token` accepté.
 *  5. données/écritures : `Authorization: Bearer <access_token>` (porté par
 *     `connector.ts`).
 *
 * **Session EN MÉMOIRE** : les tokens ne sont JAMAIS persistés à disque
 * (secret changeant, révocable) — le login a lieu à la CRÉATION (vérification
 * d'office) ; ensuite l'e-mail + le mot de passe sont **JETÉS** et seule la
 * `refresh_token` DI persiste (chiffrée, re-chiffrée à la rotation) : la
 * session tient du rafraîchissement silencieux du DI — pas de re-login,
 * survit aux redémarrages (identique au mode lien temporaire).
 *
 * ⚠️ Non-officiel, FRAGILE : Cloudflare (challenge 200/HTML), 2FA,
 * rate-limit (429/427), endpoints non documentés, aucun SLA. Les échecs
 * remontent en message lisible (jamais de secret, jamais de PII).
 */

export interface SsoTokens {
  accessToken: string;
  refreshToken: string;
  /** Échéance du `access_token` (epoch ms). */
  expiresAt: number;
  /** Le `DI_CLIENT_ID` accepté par le serveur (rotation à l'échange). */
  clientId: string;
}

/**
 * Endpoints du flux SSO — injectables (tests émulés 127.0.0.1). En
 * production, `DEFAULT_SSO_ENDPOINTS` (les URLs de référence Garmin).
 */
export interface SsoEndpoints {
  /** Base du SSO mobile (page sign-in + login). */
  ssoBase: string;
  /** URL de l'échange DI (token). */
  diTokenUrl: string;
  /** Délai anti-WAF (ms) entre sign-in et login — 0 en tests. */
  loginDelayMs?: number;
}

export const DEFAULT_SSO_ENDPOINTS: SsoEndpoints = {
  ssoBase: "https://sso.garmin.com",
  diTokenUrl: "https://diauth.garmin.com/di-oauth2-service/oauth/token",
};

/**
 * Endpoints SSO à partir de la `base_url` d'une connexion : vide = les URLs
 * de référence Garmin (production) ; sinon (émulation/tests) sous CETTE base
 * + délai anti-WAF nul.
 */
export function endpointsForBaseUrl(base: string): SsoEndpoints {
  const root = (base ?? "").trim().replace(/\/+$/, "");
  if (!root) return DEFAULT_SSO_ENDPOINTS;
  return { ssoBase: root, diTokenUrl: `${root}/di-oauth2-service/oauth/token`, loginDelayMs: 0 };
}

/** Constantes de l'app mobile iOS (le flux de référence). */
const IOS_SSO_CLIENT_ID = "GCM_IOS_DARK";
const IOS_SERVICE_URL = "https://mobile.integration.garmin.com/gcm/ios";
const IOS_LOGIN_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) " +
  "AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/**
 * Client ids DI — essayés À TOUR (le 1er peut être refusé par le serveur ;
 * c'est le comportement de référence, pas un bug).
 */
const DI_CLIENT_IDS = [
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI",
  "GARMIN_CONNECT_MOBILE_IOS_DI",
] as const;
const DI_GRANT_TYPE =
  "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket";

/** Identité de l'API native (échange DI + données). */
const NATIVE_API_UA = "GCM-Android-5.23";
const NATIVE_X_GARMIN_UA =
  "com.garmin.android.apps.connectmobile/5.23; ; Google/sdk_gphone64_arm64/google; " +
  "Android/33; Dalvik/2.1.0";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Jar de cookies EN MÉMOIRE : `fetch` (undici) ne préserve PAS les cookies
 * entre les requêtes — la référence s'appuie sur une session qui, elle,
 * les porte. La page sign-in les pose ; le login POST doit les renvoyer.
 */
class CookieJar {
  private store = new Map<string, string>();
  absorb(res: Response): void {
    const h = res.headers as unknown as { getSetCookie?: () => string[] };
    const raw: string[] = typeof h.getSetCookie === "function" ? h.getSetCookie() : [];
    if (raw.length === 0) {
      const single = res.headers.get("set-cookie");
      if (single) raw.push(single);
    }
    for (const c of raw) {
      const first = c.split(";")[0] ?? "";
      const at = first.indexOf("=");
      if (at > 0) this.store.set(first.slice(0, at), first.slice(at + 1));
    }
  }
  header(): string {
    return [...this.store.entries()].map(([n, v]) => `${n}=${v}`).join("; ");
  }
}

/**
 * Parse JSON défensif : une réponse HTML (challenge Cloudflare) lève une
 * `SyntaxError` nue — convertie en erreur lisible (statut + étape, pas de
 * fuite de secret).
 */
async function parseJson<T>(res: Response, what: string): Promise<T> {
  const text = await res.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(
      `Garmin : ${what} — réponse non-JSON (HTTP ${res.status}, challenge Cloudflare / CAPTCHA ?) — le flux SSO n'a pas pu aboutir.`,
    );
  }
}

/**
 * Headers de l'API native (échange DI + TOUTES les requêtes connectapi —
 * lectures ET écritures : la référence envoie cette identité sur le tier
 * `api=True`, pas seulement sur l'échange de token).
 */
export function nativeHeaders(): Record<string, string> {
  return {
    "User-Agent": NATIVE_API_UA,
    "X-Garmin-User-Agent": NATIVE_X_GARMIN_UA,
    "X-Garmin-Paired-App-Version": "10861",
    "X-Garmin-Client-Platform": "Android",
    "X-App-Ver": "10861",
    "X-Lang": "en",
    "X-GCExperience": "GC5",
    "Accept-Language": "en-US,en;q=0.9",
  };
}

/** `Authorization: Basic base64("<client_id>:")` (pas de secret). */
function basicAuth(clientId: string): string {
  return "Basic " + Buffer.from(clientId + ":").toString("base64");
}

/**
 * `exp` du token DI (payload JWT, NON vérifié — comme la référence). Absent/
 * illisible → undefined (l'appelant pose une échéance par défaut).
 */
function jwtExp(token: string): number | undefined {
  const parts = token.split(".");
  const payloadSeg = parts[1];
  if (!payloadSeg) return undefined;
  try {
    let b64 = payloadSeg.replace(/-/g, "+").replace(/_/g, "/");
    const pad = b64.length % 4;
    if (pad) b64 += "=".repeat(4 - pad);
    const payload = JSON.parse(Buffer.from(b64, "base64").toString("utf8")) as Record<string, unknown>;
    const exp = payload.exp;
    if (typeof exp === "number" && Number.isFinite(exp)) return Math.floor(exp * 1000);
  } catch {
    /* pas de payload lisible → undefined */
  }
  return undefined;
}

interface LoginResult {
  ticket?: string;
  mfaRequired?: boolean;
  mfaMethod?: string;
}

/**
 * Login mobile (SSO) → `serviceTicketId` (ou `MFA_REQUIRED`).
 * Charge d'abord la page sign-in (pose les cookies), attend (anti-WAF),
 * puis poste les credentials AVEC les cookies + `Referer`/`Origin`.
 */
async function mobileLogin(email: string, password: string, ep: SsoEndpoints): Promise<LoginResult> {
  const jar = new CookieJar();
  const params = new URLSearchParams({ clientId: IOS_SSO_CLIENT_ID, locale: "en-US", service: IOS_SERVICE_URL });

  // 1) Page sign-in — pose les cookies de session (INDISPENSABLE : un POST
  //    sans eux est répondu 429/bloqué par Cloudflare).
  const signinUrl =
    `${ep.ssoBase}/mobile/sso/en_US/sign-in` +
    `?clientId=${encodeURIComponent(IOS_SSO_CLIENT_ID)}&service=${encodeURIComponent(IOS_SERVICE_URL)}`;
  const seed = await fetch(signinUrl, {
    headers: {
      "User-Agent": IOS_LOGIN_UA,
      Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      "Accept-Language": "en-US,en;q=0.9",
    },
  });
  jar.absorb(seed);
  if (seed.status === 429 || seed.status === 427) {
    throw new Error(
      `Garmin : SSO bloqué (HTTP ${seed.status}) — rate-limit / bot-detection Cloudflare. Réessayez plus tard.`,
    );
  }
  if (seed.status === 403) {
    throw new Error("Garmin : SSO bloqué (HTTP 403) — challenge Cloudflare (bot). Flux non officiel, sans SLA.");
  }

  // 2) Attente anti-WAF (GET→POST en rafale = flagué bot-like).
  const delayMs = ep.loginDelayMs ?? Math.floor(2000 + Math.random() * 3000);
  if (delayMs > 0) await sleep(delayMs);

  // 3) Credentials — AVEC les cookies de l'étape 1 + `Referer`/`Origin`.
  const loginRes = await fetch(`${ep.ssoBase}/mobile/api/login?${params.toString()}`, {
    method: "POST",
    headers: {
      "User-Agent": IOS_LOGIN_UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      "Content-Type": "application/json",
      Origin: ep.ssoBase,
      Referer: signinUrl,
      Cookie: jar.header(),
    },
    body: JSON.stringify({ username: email, password, rememberMe: true, captchaToken: "" }),
  });
  jar.absorb(loginRes);

  if (loginRes.status === 429 || loginRes.status === 427) {
    throw new Error(
      `Garmin : login SSO bloqué (HTTP ${loginRes.status}) — rate-limit / bot-detection Cloudflare. Réessayez plus tard.`,
    );
  }
  if (loginRes.status === 403) {
    throw new Error(
      "Garmin : login SSO bloqué (HTTP 403) — challenge Cloudflare (bot). Flux non officiel, sans SLA.",
    );
  }

  const body = (await parseJson<Record<string, unknown>>(loginRes, "login SSO")) as Record<string, unknown>;
  const status = (body.responseStatus ?? {}) as { type?: string; message?: string };
  const type = status.type ?? "UNKNOWN";
  if (type === "MFA_REQUIRED") {
    const info = (body.customerMfaInfo ?? {}) as { mfaLastMethodUsed?: string };
    return { mfaRequired: true, mfaMethod: info.mfaLastMethodUsed ?? "email" };
  }
  if (type === "INVALID_USERNAME_PASSWORD") {
    throw new Error("Garmin : e-mail ou mot de passe Garmin invalide.");
  }
  if (type === "CAPTCHA_REQUIRED") {
    throw new Error(
      "Garmin : CAPTCHA requis (bot-detection) — le flux SSO non-officiel est bloqué ; pas de moyen de fournir le captcha ici.",
    );
  }
  if (type !== "SUCCESSFUL") {
    // Diagnostics : statut HTTP + les CLÉS du corps (pas les valeurs — pas
    // de fuite de PII/secret). Si le shape a changé, on voit le serveur
    // répondre `{…}` d'une autre forme.
    const keys = Object.keys(body).join(", ") || "vide";
    throw new Error(
      `Garmin : login SSO refusé (type=${type}, HTTP ${loginRes.status}, corps {${keys}})${status.message ? ` — ${status.message}` : ""} — identifiants invalides, compte bloqué, ou endpoint/shape en amont.`,
    );
  }
  const ticket = body.serviceTicketId;
  if (typeof ticket !== "string" || !ticket) throw new Error("Garmin : login SSO sans serviceTicketId.");
  return { ticket };
}

/**
 * `POST {diTokenUrl}` (échange service_ticket OU refresh) — mêmes headers
 * natifs + `Authorization: Basic`. `null` si ce `client_id` est refusé /
 * réponse non exploitable (l'appelant tente le suivant ou lève).
 */
async function diTokenPost(
  ep: SsoEndpoints,
  clientId: string,
  form: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  const params = new URLSearchParams(form);
  const res = await fetch(ep.diTokenUrl, {
    method: "POST",
    headers: {
      ...nativeHeaders(),
      Authorization: basicAuth(clientId),
      Accept: "application/json,text/html;q=0.9,*/*;q=0.8",
      "Content-Type": "application/x-www-form-urlencoded",
      "Cache-Control": "no-cache",
    },
    body: params.toString(),
  });
  if (res.status === 429 || res.status === 427) {
    throw new Error(
      `Garmin : échange DI bloqué (HTTP ${res.status}) — rate-limit / bot-detection. Réessayez plus tard.`,
    );
  }
  if (!res.ok) return null;
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return null; // non-JSON.
  }
}

/**
 * Échange DI : `serviceTicketId` → `access_token`/`refresh_token`.
 * Chaque `DI_CLIENT_ID` est essayé à tour (le 1er peut être refusé).
 */
async function exchangeTicket(ticket: string, ep: SsoEndpoints): Promise<SsoTokens> {
  let lastStatus = 0;
  for (const clientId of DI_CLIENT_IDS) {
    const data = await diTokenPost(ep, clientId, {
      client_id: clientId,
      service_ticket: ticket,
      grant_type: DI_GRANT_TYPE,
      service_url: IOS_SERVICE_URL,
    });
    if (!data) {
      lastStatus = 400;
      continue; // ce client id est refusé → on tente le suivant.
    }
    const accessToken = data.access_token;
    if (typeof accessToken !== "string" || !accessToken) continue;
    const refreshToken = typeof data.refresh_token === "string" ? data.refresh_token : "";
    return { accessToken, refreshToken, expiresAt: jwtExp(accessToken) ?? Date.now() + 7200_000, clientId };
  }
  throw new Error(
    `Garmin : échange DI sans access_token (HTTP ${lastStatus}) — le ticket n'a pas pu être échangé (flux non officiel, sans SLA).`,
  );
}

/**
 * RAFRAÎCHISSEMENT SILENCIEUX du DI (`grant_type=refresh_token`) — le chemin
 * de la référence : le `refresh_token` obtenu à l'échange est rejoué sur le
 * MÊME endpoint DI (mêmes headers + Basic) **sans login, sans username, sans
 * mot de passe**. C'est ce qui rend tenable le mode « sans mot de passe » ET
 * le mode SSO e-mail+mdp APRÈS le 1er login : plus aucune credential de compte
 * n'est nécessaire — expiration du `access_token`, 401, redémarrage HALex.
 *
 * ROTATION : le serveur peut renvoyer un NOUVEAU `refresh_token` (l'ancien est
 * alors MORT — cf. la référence : `data.get("refresh_token", old)`).
 * L'appelant DOIT persister la nouvelle valeur (re-chiffrement de la ligne).
 */
export async function refreshDiToken(ep: SsoEndpoints, clientId: string, refreshToken: string): Promise<SsoTokens> {
  const data = await diTokenPost(ep, clientId, {
    grant_type: "refresh_token",
    client_id: clientId,
    refresh_token: refreshToken,
  });
  if (!data) {
    throw new Error(
      "Garmin : rafraîchissement silencieux refusé — la session a expiré ou a été révoquée ; re-créez la connexion (e-mail + mot de passe OU lien temporaire).",
    );
  }
  const accessToken = data.access_token;
  if (typeof accessToken !== "string" || !accessToken) {
    throw new Error(
      "Garmin : rafraîchissement silencieux sans access_token — session expirée/révoquée ; re-créez la connexion (e-mail + mot de passe OU lien temporaire).",
    );
  }
  const rotated = typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : refreshToken;
  return { accessToken, refreshToken: rotated, expiresAt: jwtExp(accessToken) ?? Date.now() + 7200_000, clientId };
}

/**
 * Ouverture de session SSO d'office (le « lien temporaire ») : login mobile +
 * échange DI — la passe UNIQUE de vérification, identique à celle du mode
 * e-mail + mot de passe. Retourne les tokens : l'`access_token` prouve le
 * login, le `refresh_token` est la SEULE credential conservée ensuite —
 * le mdp et l'e-mail sont jetés par l'appelant (ne sont JAMAIS persistés).
 */
export async function openSsoSession(email: string, password: string, ep: SsoEndpoints): Promise<SsoTokens> {
  const r = await mobileLogin(email, password, ep);
  if (r.mfaRequired) {
    throw new Error(
      `Garmin : 2FA (${r.mfaMethod ?? "code"}) requise pour ce compte — le flux de code 2FA n'est pas supporté (désactivez la 2FA du compte pour HALex).`,
    );
  }
  return exchangeTicket(r.ticket!, ep);
}

/**
 * Session SSO en MÉMOIRE : les tokens ne sont JAMAIS persistés à disque — la
 * ligne de connexion ne tient QUE la `refresh_token` DI (chiffrée), jetés
 * l'e-mail + le mot de passe après le 1er login abouti (l'app persiste
 * `currentTokens()` puis re-chiffre la ligne — identique au mode lien
 * temporaire). `getToken()` renvoie un `access_token` valide (re-login si
 * expiré) ; un seul login par compte par processus ; après un 401 métier,
 * `invalidate()` puis re-login (le chemin de re-vérification d'une connexion
 * qui porte encore `username`/`password`).
 */
export class GarminSsoSession {
  private tokens: SsoTokens | undefined;
  private mfaRequired: { mfaMethod?: string } | undefined;

  /**
   * Tokens courants (après un login abouti) — lecture seule : l'app en
   * persiste la `refresh_token` puis jette l'e-mail + le mot de passe.
   */
  currentTokens(): SsoTokens | undefined {
    return this.tokens;
  }

  constructor(
    private readonly email: string,
    private readonly password: string,
    private readonly ep: SsoEndpoints = DEFAULT_SSO_ENDPOINTS,
  ) {}

  async getToken(): Promise<string> {
    if (this.tokens && this.tokens.expiresAt > Date.now() + 60_000) {
      return this.tokens.accessToken;
    }
    if (this.mfaRequired) {
      throw new Error(
        `Garmin : 2FA (${this.mfaRequired.mfaMethod ?? "code"}) requise pour ce compte — le flux de code 2FA n'est pas supporté (désactivez la 2FA du compte pour HALex).`,
      );
    }
    const r = await mobileLogin(this.email, this.password, this.ep);
    if (r.mfaRequired) {
      this.mfaRequired = { mfaMethod: r.mfaMethod };
      throw new Error(
        `Garmin : 2FA (${r.mfaMethod ?? "code"}) requise pour ce compte — le flux de code 2FA n'est pas supporté (désactivez la 2FA du compte pour HALex).`,
      );
    }
    this.tokens = await exchangeTicket(r.ticket!, this.ep);
    return this.tokens.accessToken;
  }

  /** Invalide la session (après un 401) — le prochain `getToken()` re-login. */
  invalidate(): void {
    this.tokens = undefined;
  }
}

/**
 * Session QuickCoach — le cycle de vie du `autologin_token`.
 *
 * **Auth = capture unique (le « lien temporaire » Garmin).** Le login
 * QuickCoach est un **flux DDP** (pas un REST) — le **vrai** corps wire
 * (bundle v705, page de login `AuthContext`) :
 *  1. le coach presse « Envoyer le code » → HALex :
 *     - `accounts.check.email({email})` → `user._id` (recherche ANONYME —
 *       l'app l'appelle sur la page de login avant l'envoi) ;
 *     - `twoFactor.getAuthenticationCode([{id}, hash])` (feu et oubli —
 *       l'app n'attend pas le résultat) ;
 *     - `sendLogInCode({userId, email})` → le code à usage unique est
 *       **envoyé par e-mail** (pas de TOTP applicatif, **pas de mot de
 *       passe** — la page de login est e-mail + code) ;
 *  2. le coach colle le code (arrivé par e-mail) et Enregistre ;
 *  3. HALex : `accounts.check.email({email})` (recherche) puis
 *     `twoFactor.verifyCodeAndLogin({user:{id}, password: hash(""), code})`
 *     (le `password` = le **hash de la chaîne VIDE** — la constante de la
 *     page de login) → le login aboutit (la session DDP est
 *     **authentifiée**) ;
 *  4. HALex lit le **`autologin_token`** via `twoFactor.getAutologinToken`
 *     (**aucun arg** — le `result` EST le token ; le `Set-Cookie` n'existe
 *     PAS sur le transport WebSocket — l'app le lit du `result` et le
 *     stocke en `localStorage`), le chiffre (AES-256-GCM) et le persiste ;
 *     l'e-mail + le code sont **JETÉS** (plus aucun secret de compte au
 *     repos).
 *
 * **Resume (pas de re-login) :** `twoFactor.loginByAutoLoginToken(token)` —
 * une **méthode de LOGIN** Meteor (`callLoginMethod` dans le bundle) : c'est
 * cet appel, **sur la session**, qui l'authentifie (l'app :
 * `recoverAutologinToken` → `callLoginMethod` au rechargement). Le cookie
 * `autologin_token` est ce que l'app **persiste** et c'est l'auth du
 * **REST ampt** — il n'authentifie **pas** la session DDP (prouvé live :
 * session cookie mais sans resume = anonyme, named query refusée « This
 * request isn't allowed. »). La session tient du `autologin_token` : pas de
 * re-login, **survit aux redémarrages**.
 *
 * **⚠️ Plus fragile que Garmin :** le `autologin_token` n'a **pas de
 * rafraîchissement** (il est invalidé au logout / si le compte le révoque
 * — plus faible que le `refresh_token` DI de Garmin qui rafraîchit
 * silencieusement). À l'expiration/révocation : **re-capture** (re-créer la
 * connexion), pas de repli. Les échecs remontent en message lisible (jamais
 * de secret, jamais de PII).
 */

import { createHash } from "node:crypto";

import { DdpClient, DEFAULT_QUICKCOACH_ENDPOINTS } from "./ddp.js";

/**
 * Le **hash de mot de passe** du wire Meteor 3 (`Accounts._hashPassword`) :
 * `{ digest, algorithm }` — le **SHA-256 hex** (jamais le mot de passe brut
 * sur le wire). La page de login QuickCoach n'a **pas de champ mot de
 * passe** : elle appelle `getAuthCode({id}, "")` et `verifyCodeAndLogin`
 * avec le **hash de la chaîne VIDE** — `hashedPassword("")` est donc la
 * constante du flux e-mail + code.
 */
export function hashedPassword(password: string): { digest: string; algorithm: string } {
  return {
    digest: createHash("sha256").update(password, "utf8").digest("hex"),
    algorithm: "sha-256",
  };
}

/**
 * **Recherche de l'`id` du user** par e-mail — DDP `accounts.check.email`
 * (anonyme, avant login — la page de login de l'app l'appelle avant
 * d'envoyer le code). Le `result` est de forme
 * `{ error, isEmailAvailable, user }` : `user._id` est l'`id` que
 * `sendLogInCode` / `verifyCodeAndLogin` exigent.
 */
async function lookupUserId(client: DdpClient, email: string): Promise<string> {
  const r = (await client.checkEmail(email.toLowerCase())) as
    | { error?: string | null; isEmailAvailable?: boolean; user?: { _id?: string } | null };
  const id = r?.user?._id;
  if (!id) {
    throw new Error(
      "QuickCoach : e-mail inconnu (aucun compte QuickCoach associé) — vérifiez l'orthographe de l'e-mail du compte QuickCoach.",
    );
  }
  return id;
}

/**
 * Forme des credentials persistés d'une connexion QuickCoach.
 * `autologin_token` : la SEULE credential conservée (chiffrée AES-256-GCM).
 * `base_url` : l'URL d'émulation (vide = l'URL de référence de production).
 */
export interface QuickCoachCreds {
  autologin_token?: string;
  base_url?: string;
}

/**
 * Endpoints QuickCoach — injectables (tests émulés 127.0.0.1). En production,
 * `DEFAULT_QUICKCOACH_ENDPOINTS` (les URLs de référence : `app.` pour le DDP,
 * `api.` pour le REST ampt).
 */
export interface QuickCoachEndpoints {
  /** Base SockJS (plan de données DDP). */
  sockjsBase: string;
  /** Base du REST « ampt » (les écritures : plans, templates). */
  amptBase: string;
  /**
   * Segment `service` SockJS : `""` = **pas de segment** (l'URL est
   * `/sockjs/<sid>/websocket`), sinon le segment (ex. `104` — le segment
   * vivant du HAR de l'app réelle, transport **WebSocket**). Le segment
   * **tourne** avec les déploiements de l'app : en production le client
   * essaie la chaîne `PRODUCTION_SERVICES` (`ddp.ts`) dans l'ordre ; un
   * segment **injecté** (non vide — tests émulés) est essayé seul.
   */
  service: string;
  /** `Origin` des requêtes. */
  origin: string;
}

export const DEFAULT_QUICKCOACH_SESSION_ENDPOINTS: QuickCoachEndpoints = {
  ...DEFAULT_QUICKCOACH_ENDPOINTS,
  amptBase: "https://api.quickcoach.fit",
};

/**
 * Endpoints à partir de la `base_url` d'une connexion : vide = les URLs de
 * référence QuickCoach (production) ; sinon (émulation/tests) sous CETTE base
 * (le même hôte pour le SockJS ET l'ampt — le serveur émulé).
 */
export function endpointsForBaseUrl(base: string): QuickCoachEndpoints {
  const root = (base ?? "").trim().replace(/\/+$/, "");
  if (!root) return DEFAULT_QUICKCOACH_SESSION_ENDPOINTS;
  return {
    sockjsBase: `${root}/sockjs`,
    amptBase: root,
    service: "",
    origin: root,
  };
}

/**
 * **ENVOI DU CODE** (le 1er pas — l'action explicite du coach, le bouton
 * « Envoyer le code » de la saisie QuickCoach) : ouvre une session DDP
 * anonyme et **rejoue exactement le flux de l'app réelle** (bundle v705) :
 *  1. `accounts.check.email({email})` → `user._id` (recherche anonyme) ;
 *  2. `twoFactor.getAuthenticationCode([{id}, hash("")])` — **feu et oubli**
 *     (l'app n'attend pas son résultat : si elle échoue, on continue — le
 *     vrai déclencheur de l'e-mail est l'étape 3) ;
 *  3. `sendLogInCode({userId, email})` → le code à usage unique arrive dans
 *     la **boîte mail** du compte QuickCoach.
 * Rien n'est persisté (l'e-mail transite, le code non plus).
 */
export async function sendLoginCodeSession(email: string, ep: QuickCoachEndpoints): Promise<void> {
  const client = new DdpClient({ sockjsBase: ep.sockjsBase, service: ep.service, origin: ep.origin }, "");
  await client.connect();
  const id = await lookupUserId(client, email);
  // Comme l'app : le « getAuthCode » est feu et oubli — son échec n'empêche
  // PAS l'envoi (le vrai déclencheur de l'e-mail est le `sendLogInCode`).
  try {
    await client.getAuthenticationCode(id, hashedPassword(""));
  } catch {
    // Échec toléré (feu et oubli).
  }
  await client.sendLoginCode(id, email.toLowerCase());
}

/**
 * **CAPTURE** du `autologin_token` (le 2e pas, côté serveur) : le code a
 * déjà été envoyé (« Envoyer le code » → `sendLoginCodeSession`) ; HALex
 * fait `verifyAndLogin` (la session DDP est **authentifiée**), puis lit le
 * **`autologin_token`** via `twoFactor.getAutologinToken` — **aucun arg**,
 * le `result` EST le token (le `Set-Cookie` n'existe PAS sur le transport
 * WebSocket). L'e-mail + le code ne sont JAMAIS persistés (mémoire
 * uniquement) — plus de double e-mail : la capture ne ré-envoie pas le
 * code.
 *
 * Le login QuickCoach est **e-mail + code** — il n'y a **pas de mot de
 * passe** (le code à usage unique, envoyé par e-mail, EST l'authentification).
 */
export async function captureSession(
  email: string,
  code: string,
  ep: QuickCoachEndpoints,
): Promise<string> {
  const client = new DdpClient({ sockjsBase: ep.sockjsBase, service: ep.service, origin: ep.origin }, "");
  await client.connect();
  // Le corps wire exact de l'app (page de login `AuthContext`, bundle v705) :
  // l'`id` du user (recherche anonyme `accounts.check.email`), le
  // `password` = **hash de la chaîne vide** (la page de login n'a pas de
  // champ mot de passe), le `code` à usage unique.
  const id = await lookupUserId(client, email);
  await client.verifyAndLogin({ user: { id }, password: hashedPassword(""), code });
  // La session DDP est authentifiée depuis le login : le `result` de
  // `getAutologinToken` (aucun arg) EST le token (l'app : `onLogin` →
  // `storeAutologinToken` — stocké en `localStorage`, PAS un `Set-Cookie`).
  const raw = await client.getAutologinToken();
  const token =
    typeof raw === "string"
      ? raw
      : raw && typeof raw === "object"
        ? String((raw as Record<string, unknown>).token ?? (raw as Record<string, unknown>).autologin_token ?? "")
        : "";
  if (!token) {
    // Diagnostics : le login a abouti (pas de trame `error`) mais pas de
    // token capturé — le format du `result` a peut-être changé (à valider
    // en direct). Jamais de secret dans le message.
    throw new Error(
      `QuickCoach : le login a abouti mais le « autologin_token » n'a pas été capturé — le résultat de « twoFactor.getAutologinToken » est inattendu (à valider en direct).`,
    );
  }
  return token;
}

/**
 * **RESUME** (prouve que le `autologin_token` est vivant — pas de re-login) :
 * ouvre une session DDP **AVEC le cookie**, `connect` puis
 * `twoFactor.loginByAutoLoginToken(token)` — un **méthode de LOGIN Meteor**
 * (le bundle : `callLoginMethod`), qui est ce qui **authentifie la session
 * DDP** (l'app : `recoverAutologinToken` → `callLoginMethod` au rechargement).
 * Le cookie `autologin_token` est ce que l'app **persiste** (localStorage /
 * cookie) et c'est l'auth du **REST ampt** — il n'authentifie PAS la session
 * DDP (prouvé live : une session qui porte le cookie mais n'a PAS fait le
 * resume est ANONYME — la named query est refusée « This request isn't
 * allowed. » = le check de sécurité du namedQuery).
 *
 * **Renvoie aussi le `coachId`** : le `result` du resume est
 * `{ id, token, tokenExpires }` — l'`id` est l'`_id` du user (le compte du
 * COACH). C'est le filtre de la 1re étape du flux `getCoachClients` de
 * l'app (`named_query_getCoachClientsIds` — `filters: { _id: coachId }`).
 * À l'échec : la session a expiré / été révoquée — message lisible, pas de
 * repli (re-capture).
 */
export async function resumeSessionClient(
  token: string,
  ep: QuickCoachEndpoints,
): Promise<{ client: DdpClient; coachId: string }> {
  const client = new DdpClient(
    { sockjsBase: ep.sockjsBase, service: ep.service, origin: ep.origin },
    token,
  );
  await client.connect();
  // Le `result` de `twoFactor.loginByAutoLoginToken` = `{ id, token,
  // tokenExpires }` : l'`id` est l'`_id` du user (le compte du COACH) — le
  // filtre de `named_query_getCoachClientsIds` (le flux 2 étapes de l'app,
  // cf. `fetchClients`). Le bundle le prouve : `makeClientLoggedIn(r.id,
  // r.token, r.tokenExpires)` → `connection.setUserId(r.id)`.
  const raw = (await client.resume(token)) as { id?: string } | null | undefined;
  const coachId = raw && typeof raw === "object" ? String((raw as { id?: string }).id ?? "") : "";
  return { client, coachId };
}

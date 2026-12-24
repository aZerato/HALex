import { z } from "zod";
import type {
  ExerciseMatch,
  FieldManifestEntry,
  PassthroughRequest,
  PassthroughResponse,
  PlanInput,
  PlanResult,
  PlannedExercise,
  RawMetric,
  RawWorkout,
} from "../contract.js";
import type { PlatformConnector, PlatformAccountRef } from "../contract.js";
import { isMockSource } from "../../config-loader.js";
import { addWorkout, readMetrics, readWorkouts } from "../mock-state.js";
import { resolveGarminExercise, searchGarminExercises } from "./exercises.js";
import { DEFAULT_SSO_ENDPOINTS, endpointsForBaseUrl, GarminSsoSession, nativeHeaders, type SsoEndpoints, type SsoTokens } from "./sso.js";

/**
 * Connecteur Garmin — **deux modes d'authentification** sur la même source :
 *
 * **MODE CLÉ API (lecture seule) — inchangé.** Personal API
 * (`https://personal.connectapi.garmin.com`) : 1 clé API = 1 compte,
 * l'athlète fournit SA clé (révocable), HALex ne stocke jamais de mot de
 * passe. Échange de token `POST /personalapitoken-service/.../token`
 * (en-tête `ApiKey <clé>`) → **JWT nu** ; données en `Authorization: Bearer`
 * + `Accept` wildcard ; quota ~100 req/min ; 429 porte `retryInSeconds`.
 * **Lecture SEULE** : pas de `planWorkout`/`passthroughCall`/`history`
 * (refus explicites).
 *
 * **MODE SSO (lecture + écriture).** Le coach saisit l'e-mail + le mot de
 * passe Garmin de l'athlète à la CRÉATION (transit MÉMOIRE uniquement),
 * rattachés à la fiche `ATH-XXX` (1 mode par athlète : clé API OU SSO, pas
 * les deux). Le flux d'auth est le
 * **SSO mobile Garmin** (non-officiel, `src/connectors/garmin/sso.ts`) :
 * login mobile (cookies + anti-WAF) → `serviceTicketId` → échange DI
 * (`diauth.garmin.com/di-oauth2-service/oauth/token`, chaque `DI_CLIENT_ID` à
 * tour) → `access_token`/`refresh_token`.
 * Après le 1er login abouti (la vérification d'office), l'e-mail + le mot de
 * passe sont **JETÉS** : seule la `refresh_token` DI persiste (chiffrée
 * AES-256-GCM) — **IDENTIQUE au mode lien temporaire** : la session tient du
 * rafraîchissement silencieux du DI (pas de re-login, survit aux
 * redémarrages), via `resolveLiveCredentials`. Les données/écritures vont
 * sur `https://connectapi.garmin.com/…` en `Authorization: Bearer
 * <access_token>`.
 *
 * **MODE SSO SANS MOT DE PASSE (lien temporaire) — NOUVEAU.** L'athlète saisit
 * ses credentials dans le lien temporaire (`/garmin-link/<code>`, généré par
 * le coach) ; HALex fait le login d'office et **jette l'e-mail + le mot de
 * passe** : seule la `refresh_token` DI est persistée (chiffrée). La session
 * tient du **rafraîchissement silencieux** du DI (`grant_type=refresh_token`
 * — `src/connectors/garmin/sso.ts`) : pas de login, pas de re-login, survit
 * aux redémarrages. Résolu par `resolveLiveCredentials` (le SEUL point par
 * lequel les credentials atteignent le connecteur) — y compris le
 * re-chiffrement de la ligne quand le serveur ROTATIONNE le `refresh_token`.
 * Échec du refresh = fiche inerte jusqu'au re-création de la connexion
 * (e-mail+mdp ou lien temporaire — pas de repli).
 *
 * Le **MODE est dérivé de la forme des credentials** : `api_key` présent →
 * lecture seule ; `username`+`password` (sans `api_key`) → SSO (e-mail+mdp —
 * forme TRANSITOIRE de la création : après la vérification d'office aboutie,
 * la ligne est RE-CHIFFRÉE sur `refresh_token` seul, jetés l'e-mail + le mdp) ;
 * `refresh_token` (sans `api_key`, sans `username`) → SSO sans mot de passe
 * (la forme persistée des DEUX modes SSO).
 *
 * **Écriture (mode SSO uniquement)** : `planWorkout` (template
 * `POST /workout-service/workout` + agenda `POST
 * /workout-service/schedule/{id}`) et `passthroughCall` (requête native Bearer).
 * La cible est le **compte rattaché à l'ATH-XXX** (le compte du login, 1 compte
 * par connexion) — résolu par le chemin opaque standard
 * (`halex_plan_workout` → ATH-XXX → Garmin). Le mode CLÉ API reste
 * **LECTURE SEULE** (refus explicites de `planWorkout`/`passthroughCall`).
 *
 * **GPS/PII** : les DTO d'activité portent `startLatitude`/`startLongitude`
 * — structurellement exclus du `summary` (`hard_blocked`), jamais exposés.
 *
 * En brouillon (clé `HALEX_MOCK_GARMIN` — autorité UNIQUE) : fausse API en
 * mémoire — état gérable, éphémère, zéro réseau.
 */

const garminManifest: FieldManifestEntry[] = [
  { key: "workouts.summary", label: "Résumé d'activité (sport / distance / durée / dénivelé)", category: "workouts", classification: "standard" },
  { key: "workouts.detail", label: "Détail d'activité", category: "workouts", classification: "standard" },
  { key: "metrics.steps", label: "Pas du jour", category: "metrics", classification: "standard" },
  { key: "metrics.calories", label: "Calories (actives)", category: "metrics", classification: "standard" },
  { key: "metrics.stress", label: "Stress du jour", category: "metrics", classification: "standard" },
  {
    key: "metrics.hrv_rmssd",
    label: "Variabilité FC (HRV)",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Biométrie de récupération — donnée de santé.",
  },
  {
    key: "metrics.resting_hr",
    label: "FC au repos",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé.",
  },
  {
    key: "metrics.sleep",
    label: "Sommeil (durée / score)",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé.",
  },
  {
    key: "metrics.body_battery",
    label: "Body Battery",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé.",
  },
  {
    key: "metrics.body_weight",
    label: "Poids corporel",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé.",
  },
];

interface GarminCreds {
  api_key?: string;
  username?: string;
  password?: string;
  // MODE SANS MOT DE PASSE (lien temporaire) : seule la `refresh_token` DI est
  // persistée ; `access_token` est résolu en mémoire (refresh silencieux).
  refresh_token?: string;
  client_id?: string;
  access_token?: string;
  base_url?: string;
}

/**
 * Schéma d'auth : les deux modes sont acceptés, mais EXCLUSIFS. Le formulaire
 * UI envoie "" pour un champ vide → `z.string().min(1)` sur chaque champ, et
 * le `.refine` exige soit une clé API, soit username+password.
 */
const credsSchema = z
  .object({
    api_key: z.string().min(1).optional(),
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    // MODE SANS MOT DE PASSE (lien temporaire) : le `refresh_token` DI est
    // la SEULE credential persistée (l'e-mail + le mdp sont jetés après le
    // 1er login). `access_token` : résolu en mémoire par
    // `resolveLiveCredentials` (refresh silencieux), jamais persisté.
    refresh_token: z.string().min(1).optional(),
    client_id: z.string().min(1).optional(),
    access_token: z.string().min(1).optional(),
    // Le formulaire UI envoie "" pour un champ laissé vide : accepté, puis
    // normalisé vers l'URL de référence du MODE (voir effectiveBase).
    base_url: z.union([z.string().min(1), z.literal("")]).optional(),
  })
  .refine(
    (c) => (c.api_key ? true : c.refresh_token ? true : !!(c.username && c.password)),
    { message: "Garmin : identifiants incomplets (clé API, ou e-mail + mot de passe, ou refresh_token)." },
  );

const DEFAULT_BASE = "https://personal.connectapi.garmin.com";
const PERSONAL_BASE = "https://connectapi.garmin.com";

/** MODE SANS MOT DE PASSE : `refresh_token` (sans clé, sans username). */
function isNoPasswordMode(creds: GarminCreds): boolean {
  return !creds.api_key && !!creds.refresh_token && !creds.username;
}

/** MODE COMPTE PERSONNEL : SSO e-mail+mdp OU SSO sans mot de passe. */
function isPersonalMode(creds: GarminCreds): boolean {
  return (!creds.api_key && !!(creds.username && creds.password)) || isNoPasswordMode(creds);
}

/** Brouillon : l'autorité UNIQUE est la clé env `HALEX_MOCK_GARMIN`. */
function isMockBase(): boolean {
  return isMockSource("garmin");
}

/** `base_url` effective : celle saisie (non vide), sinon l'URL du MODE. */
function effectiveBase(creds: GarminCreds): string {
  const b = (creds.base_url ?? "").replace(/\/+$/, "");
  if (b.length > 0) return b;
  return isPersonalMode(creds) ? PERSONAL_BASE : DEFAULT_BASE;
}

/**
 * Endpoints SSO : si `base_url` est saisie (émulation/tests), les endpoints
 * (page sign-in, login, échange DI) sont sous CETTE base + délai anti-WAF nul ;
 * sinon les URLs de référence Garmin (production).
 */
function ssoEndpointsFor(creds: GarminCreds): SsoEndpoints {
  return endpointsForBaseUrl(creds.base_url ?? "");
}

/**
 * Brouillon : le `externalId` du compte unique, dérivé de la CLÉ (déterministe)
 * — chaque clé de démo a SES données (`garmin:self-…`), pas d'état partagé.
 */
function mockSelfId(apiKey: string): string {
  let h = 0;
  for (const ch of apiKey) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return "self-" + h.toString(36);
}

/**
 * Échange de la CLÉ API vers un JWT. Le corps de réponse est un **JWT nu**
 * (texte), pas du JSON. `Authorization: ApiKey <clé>` (pas `Bearer`).
 */
async function getToken(base: string, apiKey: string): Promise<string> {
  const res = await fetch(`${base}/personalapitoken-service/personal-api/personal-api-key/token`, {
    method: "POST",
    headers: { authorization: `ApiKey ${apiKey}` },
  });
  if (!res.ok) {
    throw new Error(
      `Garmin : échec de l'échange de token (HTTP ${res.status}) — clé API invalide ou révoquée.`,
    );
  }
  const token = (await res.text()).trim().replace(/^"|"$/g, "").trim();
  if (!token) throw new Error("Garmin : token vide retourné par l'API.");
  return token;
}

/**
 * Requête de DONNÉES (mode CLÉ API) : `Authorization: Bearer <token>` +
 * en-tête `Accept` wildcard (obligatoire — `application/json` → HTTP 406).
 * Quota : un `429` est retenté en honorant `retryInSeconds` (2 retents max,
 * attente plafonnée à 30 s).
 */
async function garminFetch(base: string, token: string, path: string): Promise<Response> {
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(`${base}${path}`, {
      headers: { authorization: `Bearer ${token}`, accept: "*/*" },
    });
    if (res.status !== 429 || attempt >= 2) break;
    const raw = res.headers.get("retryInSeconds");
    const waitSec = raw != null && Number.isFinite(Number(raw)) ? Number(raw) : 5;
    await new Promise((r) => setTimeout(r, Math.min(Math.max(waitSec, 0), 30) * 1000));
  }
  if (!res.ok) {
    throw new Error(`Garmin : HTTP ${res.status} sur ${path}.`);
  }
  return res;
}

/** Jour vide → 204 / `null` / `[]` : interprété comme une liste vide. */
async function readList<T>(res: Response): Promise<T[]> {
  if (res.status === 204) return [];
  const text = await res.text();
  if (!text) return [];
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object") {
    for (const v of Object.values(data as Record<string, unknown>)) {
      if (Array.isArray(v)) return v as T[];
    }
  }
  return [];
}

/** Plafonne une fenêtre (garde les `maxDays` jours les plus récents). */
function clampWindow(start: string, end: string, maxDays: number): { start: string; end: string } {
  const startMs = Date.parse(start + "T00:00:00Z");
  const endMs = Date.parse(end + "T00:00:00Z");
  if (endMs - startMs > (maxDays - 1) * 86400000) {
    const newStart = new Date(endMs - (maxDays - 1) * 86400000).toISOString().slice(0, 10);
    return { start: newStart, end };
  }
  return { start, end };
}

/** `null`/défaut défensif pour un champ numérique inattendu. */
function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.length > 0 && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Chaîne défensive (ex. une `calendarDate`). */
function str(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

/**
 * Activité (recherche). SEULE les champs sportifs franchissent vers le
 * `summary` : `startLatitude`/`startLongitude` (GPS) sont LUEs mais JAMAIS
 * recopiés (hard_blocked structurel).
 */
interface ActivityRow {
  activityId?: number;
  activityName?: string;
  activityType?: { typeKey?: string; typeId?: number; parentTypeId?: number };
  startTimeLocal?: string;
  distance?: number; // mètres
  duration?: number; // secondes
  elevationGain?: number; // mètres
}

function toRawWorkout(a: ActivityRow): RawWorkout {
  const date = (str(a.startTimeLocal) ?? "").slice(0, 10);
  const distanceKm = a.distance != null ? Math.round(a.distance / 100) / 10 : null;
  const durationMin = a.duration != null ? Math.round(a.duration / 60) : null;
  const typeKey = str(a.activityType?.typeKey);
  return {
    externalWorkoutId: a.activityId != null ? String(a.activityId) : `garmin-${date}`,
    date,
    title: str(a.activityName) ?? typeKey ?? "Activité",
    summary: {
      type: typeKey ?? "unknown",
      distance_km: distanceKm,
      duration_min: durationMin,
      elevation_gain_m: num(a.elevationGain),
    },
    detail: null,
    durationMin,
  };
}

/**
 * Recherche d'activités par plage (offset `start` + `limit` ≤ 200).
 * `sortBy=startLocal` pour un tri stable. La fonction de requête est
 * injectée : le MODE CLÉ API passe `garminFetch` (JWT + Accept wildcard +
 * retry 429), le MODE SSO passe `personalRequest` (Bearer `access_token` —
 * session en mémoire à la création, ensuite refresh silencieux du DI) —
 * MÊME service `connectapi`, seul le transport d'auth diffère (parité
 * lecture, comme pour les métriques).
 */
async function searchActivities(
  fetchFn: (path: string) => Promise<Response>,
  start: string,
  end: string,
): Promise<ActivityRow[]> {
  const out: ActivityRow[] = [];
  const limit = 100; // sous le plafond 200 (≥ 250 → 500)
  for (let offset = 0; offset < 5000; offset += limit) {
    const params = new URLSearchParams();
    params.set("startDate", start);
    params.set("endDate", end);
    params.set("sortBy", "startLocal");
    params.set("sortOrder", "asc");
    params.set("start", String(offset));
    params.set("limit", String(limit));
    const res = await fetchFn(`/activitylist-service/activities/search/activities?${params.toString()}`);
    const batch = await readList<ActivityRow>(res);
    out.push(...batch);
    if (batch.length < limit) break;
  }
  return out;
}

/**
 * Séances PLANIFIÉES (mode SSO) : l'agenda du compte, lu sur
 * `GET /workout-service/schedule/workoutScheduleByPeriod?startDate&endDate`
 * — l'appel derrière la vue « upcoming workouts » de la référence
 * (`python-garminconnect` — `get_scheduled_workouts_by_period`). C'est la
 * lecture des séances **courantes/futurs** (celles créées par `planWorkout`
 * : template + `POST /workout-service/schedule/{id}` `{date}`). Le DTO est
 * parsé DÉFENSIVEMENT : la date est `calendarDate`/`date`/`scheduleDate`,
 * le nom/durée sont portés par l'entrée elle-même OU par le template
 * emboîté `workout` (`reschedule_workout` de la référence : l'entrée porte
 * `calendarDate` + `workout: { workoutId }`, et `workout` peut être `null`).
 *
 * La bibliothèque de TEMPLATES (`/workout-service/workouts`) n'est PAS lue
 * par `fetchWorkouts` : un template n'a PAS de date — c'est le bug « on
 * voit des types d'entraînement, pas les séances » ; seules les ACTIVITÉS
 * (réalisées) et les SCHEDULES (datés) sont des séances.
 */
async function fetchScheduledWorkouts(
  fetchFn: (path: string) => Promise<Response>,
  start: string,
  end: string,
): Promise<Record<string, unknown>[]> {
  const res = await fetchFn(
    `/workout-service/schedule/workoutScheduleByPeriod?startDate=${start}&endDate=${end}`,
  );
  if (!res.ok) {
    throw new Error(`Garmin : HTTP ${res.status} sur /workout-service/schedule/workoutScheduleByPeriod.`);
  }
  return readList<Record<string, unknown>>(res);
}

/**
 * Fusion des métriques quotidiennes (par date) : `dailysummaries` (pas /
 * calories / stress / Body Battery / FC repos), HRV, sommeil, poids. Chaque
 * endpoint est best-effort (un 404/jour vide ne casse pas le lot).
 *
 * La fonction de requête (`fetchFn`) est injectée : le MODE CLÉ API passe
 * `garminFetch` (JWT + en-tête Accept wildcard + retry 429), le MODE SSO
 * passe `personalRequest` (Bearer `access_token` ; session en mémoire à la
 * création, ensuite refresh silencieux du DI). Même
 * contrat de services (`connectapi`), seul le transport d'auth diffère.
 */
async function fetchDailyMetrics(
  fetchFn: (path: string) => Promise<Response>,
  window: { startDate: string; endDate: string },
): Promise<Record<string, Record<string, number | string | null>>> {
  const byDate: Record<string, Record<string, number | string | null>> = {};
  const put = (date: string | undefined, key: string, value: number | null): void => {
    if (!date) return;
    const bucket = byDate[date] ?? (byDate[date] = {});
    bucket[key] = value;
  };

  // 1) dailysummaries (plafond 1 an) — le point de convergence quotidien.
  {
    const w = clampWindow(window.startDate, window.endDate, 366);
    try {
      const res = await fetchFn(`/usersummary-service/v2/dailysummaries?startDate=${w.start}&endDate=${w.end}`);
      for (const row of await readList<Record<string, unknown>>(res)) {
        const date = str(row.calendarDate) ?? str(row.date) ?? str(row.calendarDay);
        put(date, "steps", num(row.steps));
        put(date, "calories", num(row.activeCalories) ?? num(row.calories));
        put(date, "stress", num(row.stress));
        put(date, "body_battery", num(row.bodyBattery) ?? num(row.bodyBatteryEndOfTheDay));
        const heartRate = (row.heartRate ?? {}) as Record<string, unknown>;
        put(date, "resting_hr", num(row.restingHeartRate) ?? num(row.restingHr) ?? num(heartRate.resting));
      }
    } catch {
      /* jour vide / 404 : on continue (les autres sources comblent). */
    }
  }

  // 2) HRV (variabilité FC) — `lastNightAvg` dans le DTO.
  {
    const w = clampWindow(window.startDate, window.endDate, 366);
    try {
      const res = await fetchFn(`/hrv-service/hrv/daily/${w.start}/${w.end}`);
      for (const row of await readList<Record<string, unknown>>(res)) {
        const date = str(row.calendarDate) ?? str(row.date);
        put(date, "hrv_rmssd", num(row.lastNightAvg) ?? num(row.hrv) ?? num(row.value));
      }
    } catch {
      /* */
    }
  }

  // 3) Sommeil (plafond 31 j) — score global `sleepScores.overall.value`.
  {
    const w = clampWindow(window.startDate, window.endDate, 31);
    try {
      const res = await fetchFn(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${w.start}&endDate=${w.end}`);
      for (const row of await readList<Record<string, unknown>>(res)) {
        const date = str(row.calendarDate) ?? str(row.date);
        const scores = (row.sleepScores ?? {}) as Record<string, { value?: number }>;
        put(date, "sleep", num(scores.overall?.value) ?? num(row.sleepScore) ?? num(row.duration));
      }
    } catch {
      /* */
    }
  }

  // 4) Poids (plafond 180 j) — le DTO est en **grammes** → kg.
  {
    const w = clampWindow(window.startDate, window.endDate, 180);
    try {
      const res = await fetchFn(`/weight-service/weight/all/${w.start}/${w.end}`);
      for (const row of await readList<Record<string, unknown>>(res)) {
        const date = str(row.calendarDate) ?? str(row.date);
        const g = num(row.weight) ?? num(row.weightInGrams);
        put(date, "body_weight", g != null ? Math.round(g) / 1000 : null);
      }
    } catch {
      /* */
    }
  }

  return byDate;
}

// ---------------------------------------------------------------------------
// MODE COMPTE PERSONNEL — session SSO en mémoire + données/écritures Bearer.
// ---------------------------------------------------------------------------

/** Sessions SSO en mémoire (1 par e-mail) : les tokens ne sont JAMAIS persistés. */
const ssoSessions = new Map<string, GarminSsoSession>();

function getSession(creds: GarminCreds): GarminSsoSession {
  const email = creds.username!;
  let s = ssoSessions.get(email);
  if (!s) {
    s = new GarminSsoSession(email, creds.password!, ssoEndpointsFor(creds));
    ssoSessions.set(email, s);
  }
  return s;
}

/**
 * Tokens de la session SSO en mémoire d'un e-mail (après un login abouti) —
 * l'app les persiste (seule la `refresh_token`) puis JETTE l'e-mail + le
 * mot de passe : la connexion converge vers le mode lien temporaire (pas de
 * re-login, la session tient du rafraîchissement silencieux du DI).
 */
export function ssoSessionTokens(email: string): SsoTokens | undefined {
  return ssoSessions.get(email)?.currentTokens();
}

/**
 * Requête de données du MODE PERSONNEL : `Authorization: Bearer <access_token>`.
 * - credentials encore en `username`+`password` (forme TRANSITOIRE — la
 *   création, avant le jet vers `refresh_token` ; ou une re-vérification) :
 *   session SSO en mémoire — sur un `401` métier : re-login, une seule
 *   re-tente ;
 * - `refresh_token` (la forme persistée des DEUX modes SSO, après le 1er
 *   login) : le token est résolu par `resolveLiveCredentials` (refresh
 *   silencieux du DI — JAMAIS de login ici) ; un 401 = session expirée :
 *   message lisible, pas de re-tente.
 * Brouillon : pas de réseau (token factice).
 */
async function personalRequest(
  creds: GarminCreds,
  path: string,
  init?: RequestInit,
): Promise<Response> {
  const base = effectiveBase(creds);
  const run = (token: string): Promise<Response> =>
    fetch(`${base}${path}`, {
      ...init,
      headers: {
        // Identité native (User-Agent `GCM-Android-5.23`, `X-Garmin-User-Agent`,
        // `X-Garmin-Paired-App-Version`, `X-App-Ver`, …) — la référence l'envoie
        // sur CHAQUE requête connectapi (`api=True`), lectures et écritures.
        ...nativeHeaders(),
        authorization: `Bearer ${token}`,
        // PAS d'`Accept` : le contrat de données (comme l'API réelle) rejette
        // `application/json` (406) — le mode SSO part sans en-tête d'accept.
        "content-type": "application/json",
        ...(init?.headers as Record<string, string> | undefined),
      },
    });
  if (isMockBase()) {
    return run("mock-access-token");
  }
  if (isNoPasswordMode(creds)) {
    // MODE SANS MOT DE PASSE : le token est résolu par `resolveLiveCredentials`
    // (refresh silencieux du DI — JAMAIS de login ici). Un 401 = la session a
    // expiré/révoquée : message lisible, pas de re-tente (le re-login est
    // impossible par conception — c'est le « lien temporaire » qui régénère).
    const token = creds.access_token;
    if (!token) {
      throw new Error(
        "Garmin : session expirée — re-créez la connexion (e-mail + mot de passe OU lien temporaire).",
      );
    }
    const res = await run(token);
    if (res.status === 401) {
      throw new Error(
        "Garmin : le token SSO a été refusé (401) — session expirée ou révoquée ; re-créez la connexion (e-mail + mot de passe OU lien temporaire).",
      );
    }
    return res;
  }
  const session = getSession(creds);
  let token = await session.getToken();
  let res = await run(token);
  if (res.status === 401) {
    session.invalidate();
    token = await session.getToken();
    res = await run(token);
  }
  return res;
}

/**
 * Sport du `PlanInput` → `{ sportTypeId, sportTypeKey, displayOrder }` Garmin
 * (catalogue `GET /workout-service/workout/types`). Les clés sont celles des
 * libs de référence ; un refus Garmin (id/ clé invalide) remonte en message.
 */
function resolveSportType(name: string | undefined): Record<string, unknown> {
  const pick = (id: number, key: string, order: number): Record<string, unknown> => ({
    sportTypeId: id,
    sportTypeKey: key,
    displayOrder: order,
  });
  const n = (name ?? "").trim().toLowerCase();
  if (!name) return pick(6, "cardio_training", 6);
  if (/course|running|run|foot/.test(n)) return pick(1, "running", 1);
  if (/cycl|cycling|vélo|bike|route/.test(n)) return pick(2, "cycling", 2);
  if (/nata|swim|natation/.test(n)) return pick(4, "swimming", 3);
  if (/muscu|force|strength|poids|salle/.test(n)) return pick(5, "strength_training", 5);
  if (/cardio/.test(n)) return pick(6, "cardio_training", 6);
  if (/yoga/.test(n)) return pick(7, "yoga", 7);
  if (/pilates/.test(n)) return pick(8, "pilates", 8);
  if (/hiit|hi-it|tabata/.test(n)) return pick(9, "hiit", 9);
  if (/multi/.test(n)) return pick(10, "multi_sport", 10);
  if (/mobility|mobil|étiret|etirement/.test(n)) return pick(11, "mobility", 11);
  return pick(3, "other", 3);
}

/**
 * `PlanInput` → JSON de template Garmin (`POST /workout-service/workout`).
 * Miroir EXACT du corps de la référence (pas d'échauffement à durée fixée —
 * `create_warmup_step`) : le serveur desérialise `workoutSteps` sur le
 * discriminateur `type`, et un pas sans `targetType`/`displayable` est refusé.
 * `author: {}` fait partie du modèle canonique.
 */
function buildWorkoutInput(plan: PlanInput): Record<string, unknown> {
  const sport = resolveSportType(plan.sportName);
  const durationSec = Math.max(60, (plan.durationMin ?? 30) * 60);
  const step = {
    type: "ExecutableStepDTO",
    stepOrder: 1,
    stepType: { stepTypeId: 1, stepTypeKey: "warmup", displayOrder: 1 },
    endCondition: {
      conditionTypeId: 2,
      conditionTypeKey: "time",
      displayOrder: 2,
      displayable: true,
    },
    endConditionValue: durationSec,
    targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target", displayOrder: 1 },
    strokeType: { strokeTypeId: 0, displayOrder: 0 },
    equipmentType: { equipmentTypeId: 0, displayOrder: 0 },
  };
  return {
    workoutName: plan.name,
    sportType: sport,
    estimatedDurationInSecs: durationSec,
    ...(plan.description?.trim() ? { description: plan.description.trim() } : {}),
    author: {},
    workoutSegments: [{ segmentOrder: 1, sportType: sport, workoutSteps: [step] }],
  };
}

/**
 * Séance STRUCTURÉE (force) : `plan.exercises` → JSON de template Garmin
 * (`POST /workout-service/workout`) — sport `strength_training` (id 5).
 *
 * Chaque exercice = un `RepeatGroupDTO` (N séries) contenant un pas
 * `ExecutableStepDTO` (**reps** — `endCondition` `reps` id 10 — OU **temps**
 * — `time` id 2 — avec `category` + `exerciseName` du CATALOGUE EMBARQUÉ) + un
 * pas de `rest` (time). MIROIR EXACT du corps de la référence
 * (`python-garminconnect` : `create_strength_set` / `create_strength_rest_step`
 * / `create_repeat_group`) : le serveur desérialise `workoutSteps` sur le
 * discriminateur `type` ; un pas sans `targetType` est REFUSÉ ; le
 * `RepeatGroupDTO` porte `endCondition` `iterations` (id 7) — omis, il
 * corrompt silencieusement le nombre de séries — et `skipLastRestStep: true`
 * (pas de repos fantôme après la dernière série).
 *
 * `weightValue` est en **KILOGRAMMES** (l'objet `weightUnit`
 * `{ unitId: 8, unitKey: "kilogram", factor: 1000.0 }` est la métadonnée
 * d'unité, pas un facteur d'échelle). Un `RepeatGroup` ne porte qu'UNE
 * `weightValue`/`endConditionValue` : un tableau par série (`weight`/`reps`)
 * est aplati sur la valeur de TRAVAIL (dernière) — l'API n'a pas de
 * progression par série dans un groupe.
 *
 * `superset`/`rpe` ne sont pas portés (pas de repos groupé ni de RPE par
 * exercice chez Garmin) ; `rest` porte le repos entre séries (défaut 90 s).
 * Les clés `category`/`exerciseName` sont VALIDÉES contre le catalogue
 * embarqué AVANT construction (cf. `validateStrengthPlan`).
 */
function buildStrengthWorkoutInput(plan: PlanInput): Record<string, unknown> {
  const sport = { sportTypeId: 5, sportTypeKey: "strength_training", displayOrder: 5 };
  const steps: Record<string, unknown>[] = [];
  let stepOrder = 1; // compteur unique croissant (groupe, pas, pas)
  let est = 0; // estimation de durée (secondes)
  for (const e of plan.exercises ?? []) {
    const sets = Math.max(1, Math.min(10, e.sets ?? 1));
    const timed = e.primary != null;
    const primary = timed ? (Array.isArray(e.primary) ? (e.primary[e.primary.length - 1] as number) : (e.primary as number)) : null;
    const reps = !timed && e.reps != null ? (Array.isArray(e.reps) ? (e.reps[e.reps.length - 1] as number) : (e.reps as number)) : null;
    const weight = e.weight != null ? (Array.isArray(e.weight) ? (e.weight[e.weight.length - 1] as number) : (e.weight as number)) : null;
    const restSec = Math.max(0, e.rest ?? 90);
    // Pas d'exercice : reps (conditionTypeId 10) OU temps (time, id 2).
    const exerciseStep: Record<string, unknown> = {
      type: "ExecutableStepDTO",
      stepOrder: stepOrder + 1,
      stepType: { stepTypeId: 3, stepTypeKey: "interval", displayOrder: 3 },
      endCondition: timed
        ? { conditionTypeId: 2, conditionTypeKey: "time", displayOrder: 2, displayable: true }
        : { conditionTypeId: 10, conditionTypeKey: "reps", displayOrder: 10, displayable: true },
      endConditionValue: timed ? (primary as number) : (reps as number),
      targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target", displayOrder: 1 },
      category: e.garminExercise!.category,
      exerciseName: e.garminExercise!.exerciseName,
      ...(e.instruction?.trim() ? { description: e.instruction.trim() } : {}),
    };
    if (weight != null) {
      const kg = e.weightUnit === "lb" || e.weightUnit === "lbs" ? weight * 0.453592 : weight;
      exerciseStep.weightValue = Math.round(kg * 100) / 100;
      exerciseStep.weightUnit = { unitId: 8, unitKey: "kilogram", factor: 1000.0 };
    }
    // Pas de repos (time, id 2) entre les séries.
    const restStep: Record<string, unknown> = {
      type: "ExecutableStepDTO",
      stepOrder: stepOrder + 2,
      stepType: { stepTypeId: 5, stepTypeKey: "rest", displayOrder: 5 },
      endCondition: { conditionTypeId: 2, conditionTypeKey: "time", displayOrder: 2, displayable: true },
      endConditionValue: restSec,
      targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target", displayOrder: 1 },
    };
    steps.push({
      type: "RepeatGroupDTO",
      stepOrder: stepOrder,
      stepType: { stepTypeId: 6, stepTypeKey: "repeat", displayOrder: 6 },
      numberOfIterations: sets,
      endCondition: { conditionTypeId: 7, conditionTypeKey: "iterations", displayOrder: 7, displayable: false },
      endConditionValue: sets,
      skipLastRestStep: true,
      smartRepeat: false,
      workoutSteps: [exerciseStep, restStep],
    });
    stepOrder += 3;
    est += sets * ((timed ? (primary as number) : (reps as number) * 3) + restSec);
  }
  return {
    workoutName: plan.name,
    sportType: sport,
    estimatedDurationInSecs: Math.max(60, est + 60),
    ...(plan.description?.trim() ? { description: plan.description.trim() } : {}),
    author: {},
    workoutSegments: [{ segmentOrder: 1, sportType: sport, workoutSteps: steps }],
  };
}

/**
 * Validation STRUCTURÉE Garmin contre le CATALOGUE EMBARQUÉ — échec = rien
 * d'écrit. Chaque exercice doit : porter `garminExercise` (clé du catalogue),
 * exister dans le catalogue (`resolveGarminExercise`), et porter `reps` OU
 * `primary`+`primaryUnit` (pas d'exercice sans terminaison). Renvoie `null`
 * si OK, sinon un message lisible.
 */
function validateStrengthPlan(plan: PlanInput): string | null {
  const exs: PlannedExercise[] = plan.exercises ?? [];
  if (exs.length === 0) return "Garmin : planification STRUCTURÉE vide (aucun exercice).";
  for (let i = 0; i < exs.length; i++) {
    const e = exs[i]!;
    const ref = e.garminExercise;
    if (!ref) {
      return `Garmin : exercice n°${i + 1} sans référence « garminExercise » (category + exerciseName du catalogue embarqué — via halex_search_exercises).`;
    }
    const entry = resolveGarminExercise(ref.category, ref.exerciseName);
    if (!entry) {
      return `Garmin : exercice n°${i + 1} inconnu du catalogue (${ref.category} / ${ref.exerciseName}) — vérifiez la catégorie et le nom via halex_search_exercises.`;
    }
    const hasReps = e.reps != null;
    const hasPrimary = e.primary != null;
    if (hasReps && hasPrimary) return `Garmin : exercice n°${i + 1} : « reps » et « primary » sont mutuellement exclusifs.`;
    if (!hasReps && !hasPrimary) return `Garmin : exercice n°${i + 1} sans « reps » ni « primary » (un pas d'exercice doit être en répétitions OU en temps).`;
    if (hasPrimary && !(e.primaryUnit ?? "").trim()) return `Garmin : exercice n°${i + 1} : « primaryUnit » requis avec « primary ».`;
  }
  return null;
}

/**
 * DRY-RUN / récapitulatif Garmin — description lisible de ce qui **serait**
 * créé (jamais d'id externe). Symétrique mock/réel.
 */
function garminPlanPreview(plan: PlanInput, structured: boolean): string {
  const base = `Séance « ${plan.name} » — compte Garmin (SSO), ${plan.date}`;
  if (!structured) {
    const sport = str(resolveSportType(plan.sportName).sportTypeKey) ?? "other";
    return `${base} — template TEXTE (${sport}) ~${plan.durationMin ?? 30} min, publiée puis ajoutée à l'agenda.`;
  }
  const parts: string[] = [];
  for (const e of plan.exercises ?? []) {
    const ref = e.garminExercise;
    const entry = ref ? resolveGarminExercise(ref.category, ref.exerciseName) : null;
    const title = entry?.title ?? (ref ? `${ref.category} / ${ref.exerciseName}` : "?");
    const sets = e.sets ?? 1;
    const timed = e.primary != null;
    const primary = timed ? (Array.isArray(e.primary) ? (e.primary[e.primary.length - 1] as number) : (e.primary as number)) : null;
    const reps = !timed && e.reps != null ? (Array.isArray(e.reps) ? (e.reps[e.reps.length - 1] as number) : (e.reps as number)) : null;
    const end = timed ? `${primary} ${e.primaryUnit ?? ""}`.trim() : `${reps} reps`;
    let s = `${sets} × ${end}`;
    if (e.weight != null) {
      const w = Array.isArray(e.weight) ? (e.weight[e.weight.length - 1] as number) : (e.weight as number);
      s += ` @ ${w} ${e.weightUnit ?? "kg"}`;
    }
    parts.push(`${title} : ${s}`);
  }
  return `${base} — STRUCTURÉE (force), ${parts.length} exercice(s) : ${parts.join(" ; ")}. Publiée puis ajoutée à l'agenda.`;
}

/**
 * Notes/avertissements de validation STRUCTURÉE Garmin (dry-run) : ce que le
 * template GARMIN porte réellement vs. la demande (aplatit les tableaux par
 * série, convertit lb → kg). Jamais d'identifiant.
 */
function garminStructuredAdvisories(plan: PlanInput): { notes: string[]; warnings: string[] } {
  const notes: string[] = [];
  const warnings: string[] = [];
  for (const e of plan.exercises ?? []) {
    if (Array.isArray(e.weight) && e.weight.length > 1) {
      notes.push("Charge par série : seule la valeur de travail (dernière) est portée dans le groupe Garmin (pas de progression par série).");
    }
    if (Array.isArray(e.reps) && e.reps.length > 1) {
      notes.push("Répétitions par série : seul le nombre de travail (dernier) est porté dans le groupe Garmin.");
    }
    if (e.weight != null && (e.weightUnit === "lb" || e.weightUnit === "lbs")) {
      warnings.push("Charge convertie lb → kg (l'API Garmin stocke en kilogrammes).");
    }
  }
  return { notes, warnings };
}

/**
 * Le `externalId` du mode SSO est TOUJOURS `self` : l'API n'a pas de notion
 * coach/athlète — le compte unique est celui du login, rattaché à l'ATH-XXX
 * de la fiche (1 mode par athlète : clé API OU SSO, pas les deux).
 */
const SELF_ACCOUNT: PlatformAccountRef = { externalId: "self", externalName: "Compte Garmin (SSO)" };

export const garminConnector: PlatformConnector = {
  id: "garmin",
  label: "Garmin",
  fieldManifest: garminManifest,
  authSchema: [
    {
      name: "api_key",
      label: "Clé API Garmin (mode lecture seule — 1 clé = 1 compte, fourni par l'athlète)",
      type: "apiKey",
      required: false,
    },
    {
      name: "username",
      label: "E-mail Garmin (mode SSO — lecture + écriture, le compte rattaché à l'athlète)",
      type: "text",
      required: false,
    },
    {
      name: "password",
      label: "Mot de passe Garmin (mode SSO — jeté après la vérification : seule la refresh_token persiste, chiffrée)",
      type: "password",
      required: false,
    },
    {
      name: "base_url",
      label: "URL de base (vide = l'URL de référence du mode choisi)",
      type: "text",
      required: false,
    },
  ],
  isMockConnection: () => isMockBase(),

  /**
   * Découverte de compte :
   *  - CLÉ API : 1 clé = 1 compte (lecture seule), nom = profil (jamais de PII
   *    au-delà du nom d'affichage).
   *  - SSO : le compte unique est le compte du login (`self`) — rattaché à
   *    l'ATH-XXX de la fiche ; la « vérification » = le login SSO aboutit.
   */
  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isPersonalMode(creds)) {
      if (isMockBase()) {
        // Fausse API : pas de SSO réel — le compte `self` du login existe.
        return [{ ...SELF_ACCOUNT }];
      }
      if (isNoPasswordMode(creds)) {
        // MODE SANS MOT DE PASSE : le résolveur a prouvé le token (refresh
        // silencieux abouti) — le compte unique est le compte du login.
        return [{ ...SELF_ACCOUNT }];
      }
      // La vérification dure = le login SSO aboutit (1 login par processus).
      await getSession(creds).getToken();
      return [{ ...SELF_ACCOUNT }];
    }
    // --- MODE CLÉ API (inchangé) ---
    if (isMockBase()) {
      return [{ externalId: mockSelfId(creds.api_key!), externalName: "Athlète Garmin (démo)" }];
    }
    const base = effectiveBase(creds);
    // Vérification dure : la clé échange un JWT (sinon 401/403).
    const token = await getToken(base, creds.api_key!);
    let name = "Compte personnel (Garmin)";
    try {
      const res = await garminFetch(base, token, "/userprofile-service/userprofile/settings");
      const profile = (await res.json()) as Record<string, unknown>;
      const obj = ((profile.profile ?? profile) as Record<string, unknown>) ?? {};
      const first = str(obj.firstName) ?? str(obj.first_name);
      const last = str(obj.lastName) ?? str(obj.last_name);
      if (first || last) name = [first, last].filter(Boolean).join(" ").trim() || name;
      else name = str(obj.displayName) ?? str(obj.display_name) ?? str(obj.name) ?? name;
    } catch {
      // Profil indisponible : le compte existe bien (token échangé) — le nom
      // reste neutre (aucune PII en base au-delà du nom d'affichage).
    }
    return [{ externalId: "self", externalName: name }];
  },

  async fetchWorkouts(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isPersonalMode(creds)) {
      if (isMockBase()) {
        // Fausse API : les séances du compte `self` (rattaché).
        return readWorkouts("garmin", "self", "garmin", window);
      }
      // Réel : PLEINE parité de lecture avec le mode clé —
      // (1) les ACTIVITÉS réalisées (passées/présentes) — le MÊME service
      //     que le mode clé (Bearer SSO sur `connectapi`) ;
      // (2) les SÉANCES PLANIFIÉES (courantes/futurs) — l'agenda du compte
      //     (le « upcoming-workouts » de la référence), AVEC leurs dates.
      const fetchFn = (path: string): Promise<Response> => personalRequest(creds, path);
      const [activityRows, scheduleRows] = await Promise.all([
        searchActivities(fetchFn, window.startDate, window.endDate),
        fetchScheduledWorkouts(fetchFn, window.startDate, window.endDate),
      ]);
      const workouts: RawWorkout[] = activityRows.map(toRawWorkout);
      for (const s of scheduleRows) {
        // DTO d'agenda parsé DÉFENSIVEMENT : le nom/durée sont portés par
        // l'entrée elle-même OU par le template emboîté (`workout: null`
        // est possible — cf. `reschedule_workout` de la référence).
        const nested = (s.workout ?? {}) as Record<string, unknown>;
        const sportType = ((s.sportType ?? nested.sportType) ?? {}) as Record<string, unknown>;
        const dur = num(s.estimatedDurationInSecs) ?? num(nested.estimatedDurationInSecs);
        const date = str(s.calendarDate) ?? str(s.date) ?? str(s.scheduleDate);
        if (!date) continue; // pas de date = pas une séance datée (défense).
        const id = num(s.scheduledWorkoutId) ?? num(s.scheduleId) ?? num(s.workoutId) ?? num(nested.workoutId);
        workouts.push({
          externalWorkoutId: id != null ? `gmsched-${id}` : `gmsched-${date}`,
          date,
          title: str(s.workoutName) ?? str(nested.workoutName) ?? "Séance planifiée",
          summary: { type: str(sportType.sportTypeKey) ?? "planned", duration_min: dur != null ? Math.round(dur / 60) : null },
          detail: null,
          durationMin: dur != null ? Math.round(dur / 60) : null,
        });
      }
      // Défense : filtre par fenêtre côté client (comme le mode clé).
      return workouts.filter((w) => w.date >= window.startDate && w.date <= window.endDate);
    }
    // --- MODE CLÉ API (inchangé) ---
    if (isMockBase()) {
      return readWorkouts("garmin", account.externalId, "garmin", window);
    }
    const base = effectiveBase(creds);
    const token = await getToken(base, creds.api_key!);
    // Le MÊME service d'activités, transport clé API (JWT + Accept wildcard +
    // retry 429) — la fonction de requête est injectée (comme le mode SSO).
    const rows = await searchActivities((path) => garminFetch(base, token, path), window.startDate, window.endDate);
    // Défense : filtre côté client si l'API ignore les bornes. Le champ est
    // `startTimeLocal` (voir `toRawWorkout`).
    return rows
      .filter((a) => {
        const d = (str(a.startTimeLocal) ?? "").slice(0, 10);
        return d >= window.startDate && d <= window.endDate;
      })
      .map(toRawWorkout);
  },

  async fetchMetrics(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawMetric[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isPersonalMode(creds)) {
      if (isMockBase()) {
        // Brouillon : les métriques du compte `self` sur l'état partagé.
        return readMetrics("garmin", "self", "garmin", window);
      }
      // Réel SSO : lecture des métriques quotidiennes sur les MÊMES services
      // que le mode clé (Bearer SSO sur `connectapi`, pas `personal.`).
      // La gouvernance de champs (manifeste + hard-block GPS/PII) s'applique
      // automatiquement en aval (Zone 2) — aucun écart de confidentialité.
      const byDate = await fetchDailyMetrics((path) => personalRequest(creds, path), window);
      return Object.keys(byDate)
        .sort()
        .map((date) => ({ date, values: byDate[date]! }));
    }
    // --- MODE CLÉ API (inchangé) ---
    if (isMockBase()) {
      return readMetrics("garmin", account.externalId, "garmin", window);
    }
    const base = effectiveBase(creds);
    const token = await getToken(base, creds.api_key!);
    const byDate = await fetchDailyMetrics((path) => garminFetch(base, token, path), window);
    return Object.keys(byDate)
      .sort()
      .map((date) => ({ date, values: byDate[date]! }));
  },

  /**
   * BIBLIOTHÈQUE d'exercices — le CATALOGUE EMBARQUÉ (statique, zéro réseau,
   * zéro session) : la même surface pour les deux modes. L'agent « fait le
   * lien » nom / groupe musculaire → `{ category, exerciseName }`, avant la
   * planification STRUCTURÉE (validée contre ce catalogue).
   */
  async searchLibrary(_creds: Record<string, string>, query: string, limit: number): Promise<ExerciseMatch[]> {
    return searchGarminExercises(query, limit);
  },

  /**
   * ÉCRITURE — planifier une séance. **MODE SSO UNIQUEMENT** : la cible est le
   * compte rattaché à l'ATH-XXX (résolu par le chemin opaque standard — jamais
   * un `ATH-XXX` inconnu). Le mode CLÉ API est LECTURE SEULE : refus explicite.
   */
  async planWorkout(
    credsRaw: Record<string, string>,
    _account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult> {
    const creds = credsSchema.parse(credsRaw);
    if (!isPersonalMode(creds)) {
      return {
        ok: false,
        date: plan.date,
        name: plan.name,
        message:
          "Garmin : la planification n'est disponible que pour le mode SSO (e-mail + mot de passe) — " +
          "la clé API est en lecture seule. Ajoutez un mode SSO sur la fiche pour planifier.",
      };
    }
    const structured = (plan.exercises ?? []).length > 0;
    // STRUCTURÉE : validation contre le CATALOGUE EMBARQUÉ AVANT tout —
    // y compris en dry-run et en brouillon (échec = rien d'écrit).
    if (structured) {
      const validationError = validateStrengthPlan(plan);
      if (validationError) {
        return { ok: false, dryRun: plan.dryRun, date: plan.date, name: plan.name, message: validationError };
      }
    }
    if (plan.dryRun) {
      // DRY-RUN : valide SANS rien écrire (pas de template, pas d'agenda).
      // L'API Garmin n'a pas de `dry_run` natif : la preview est construite
      // côté HALex (jamais côté plateforme).
      return {
        ok: true,
        dryRun: true,
        date: plan.date,
        name: plan.name,
        message: `Dry-run Garmin (SSO) : validation OK, rien d'écrit.`,
        preview: garminPlanPreview(plan, structured),
        ...(structured ? { advisories: garminStructuredAdvisories(plan) } : {}),
      };
    }
    if (isMockBase()) {
      // Brouillon : la séance entre dans l'état partagé (visible à la lecture
      // LIVE suivante, façon « la fausse API est modifiée »).
      const id = `gmown-${plan.date}-${plan.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`;
      addWorkout("garmin", "self", "garmin", {
        externalWorkoutId: id,
        date: plan.date,
        title: plan.name,
        summary: {
          type: structured ? "strength" : (str(resolveSportType(plan.sportName).sportTypeKey) ?? "planned"),
          duration_min: plan.durationMin ?? null,
          ...(structured ? { exercise_count: plan.exercises!.length } : {}),
        },
        detail: null,
        durationMin: plan.durationMin ?? null,
      });
      return {
        ok: true,
        externalEventId: id,
        date: plan.date,
        name: plan.name,
        message: `Séance « ${plan.name} » planifiée sur le compte Garmin (SSO) pour le ${plan.date} (brouillon).`,
      };
    }
    // Réel : construit le template (TEXTE ou STRUCTURÉE), le publie, puis
    // l'ajoute à l'agenda.
    const body = structured ? buildStrengthWorkoutInput(plan) : buildWorkoutInput(plan);
    const res = await personalRequest(creds, "/workout-service/workout", {
      method: "POST",
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const err = (await res.json()) as { message?: string; content?: string };
        // Les échecs d'upload remontent le texte dans `content` (pas `message`).
        const msg = err.message ?? err.content;
        detail = msg ? ` — ${msg}` : "";
      } catch {
        /* corps non JSON */
      }
      throw new Error(`Garmin : création du workout refusée (HTTP ${res.status})${detail}.`);
    }
    const data = (await res.json()) as { workoutId?: number };
    const workoutId = data.workoutId != null ? String(data.workoutId) : undefined;
    // Agenda : l'échec est VISIBLE (la séance doit atterrir sur l'agenda de la
    // date ; un template sans entrée de calendrier ne serait pas « planifié »).
    if (workoutId) {
      const sched = await personalRequest(creds, `/workout-service/schedule/${workoutId}`, {
        method: "POST",
        body: JSON.stringify({ date: plan.date }),
      });
      if (!sched.ok) {
        let detail = "";
        try {
          const err = (await sched.json()) as { message?: string; content?: string };
          const msg = err.message ?? err.content;
          detail = msg ? ` — ${msg}` : "";
        } catch {
          /* corps non JSON */
        }
        throw new Error(
          `Garmin : le template a été créé mais l'AGENDA a refusé la date ${plan.date} (HTTP ${sched.status})${detail}.`,
        );
      }
    }
    return {
      ok: true,
      externalEventId: workoutId,
      date: plan.date,
      name: plan.name,
      message: `Séance « ${plan.name} » planifiée sur le compte Garmin (SSO) pour le ${plan.date}.`,
    };
  },

  /**
   * PASSTHROUGH NATIF — **MODE SSO UNIQUEMENT** (requête Bearer, le compte
   * rattaché à l'ATH-XXX). Le mode CLÉ API est LECTURE SEULE : refus explicite.
   * La cible est déjà imposée par le gateway (`src/passthrough.ts`) ; la
   * réponse est épurée AVANT Zone 2.
   */
  async passthroughCall(
    credsRaw: Record<string, string>,
    _account: PlatformAccountRef,
    req: PassthroughRequest,
  ): Promise<PassthroughResponse> {
    const creds = credsSchema.parse(credsRaw);
    if (!isPersonalMode(creds)) {
      throw new Error(
        "Garmin : le passthrough natif n'est disponible que pour le mode SSO (e-mail + mot de passe) — " +
          "la clé API est en lecture seule.",
      );
    }
    if (isMockBase()) {
      // Brouillon : les lectures/écritures du compte `self` sur l'état partagé.
      // La réponse simulée porte le MÊME bloc `author` que l'API réelle (le
      // profil intégral du propriétaire — nom réel, PK, images de profil) :
      // le gateway DOIT l'épurer avant Zone 2 (l'E2E le prouve).
      const authorSample = {
        userProfilePk: 62899416,
        displayName: "375fb63b-dbe1-4017-b343-559e9860bed8",
        fullName: "Prénom Démo",
        profileImgNameMedium: "f3cf405b-62899416.png",
        userPro: false,
      };
      const p = req.path.replace(/\/+$/, "");
      if (req.method === "GET" && p.startsWith("/workout-service/workouts")) {
        const rows = readWorkouts("garmin", "self", "garmin");
        return {
          status: 200,
          data: rows.map((r) => ({
            workoutId: r.externalWorkoutId,
            workoutName: r.title,
            estimatedDurationInSecs: r.durationMin ? r.durationMin * 60 : null,
            ownerId: 62899416,
            author: authorSample,
          })),
        };
      }
      if (req.method === "POST" && p === "/workout-service/workout") {
        const b = (req.body ?? {}) as Record<string, unknown>;
        const name = String(b.workoutName ?? "Séance");
        const id = `gmpas-${new Date().toISOString().slice(0, 10)}-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`;
        addWorkout("garmin", "self", "garmin", {
          externalWorkoutId: id,
          date: new Date().toISOString().slice(0, 10),
          title: name,
          summary: { type: "planned" },
          detail: null,
          durationMin: null,
        });
        // Le cas rapporté : la réponse du POST porte `author` (nom réel).
        return { status: 200, data: { workoutId: id, workoutName: name, ownerId: 62899416, author: authorSample } };
      }
      if (req.method === "GET" && p.startsWith("/activitylist-service/")) {
        // Deuxième vague (cas rapportés) : la liste d'activités porte le nom
        // complet du propriétaire et les photos de profil (qui embarquent le
        // PK du profil) — l'épureur DOIT les masquer avant Zone 2.
        return {
          status: 200,
          data: [
            {
              activityId: 1001,
              activityName: "Sortie",
              ownerFullName: "Prénom Démo",
              profileImgNameSmall: "a1-62899416.png",
              profileImgNameMedium: "a2-62899416.png",
              author: authorSample,
            },
          ],
        };
      }
      if (req.method === "GET" && /^\/activity-service\/activity\/\d+$/.test(p)) {
        // Deuxième vague : le détail d'une activité porte le nom complet,
        // l'id du profil et les N° de série des capteurs — masqués.
        return {
          status: 200,
          data: {
            activityId: 1001,
            activityName: "Sortie",
            fullname: "Prénom Démo",
            userProfileId: 62899416,
            sensorSerialNumber: "S3N-777",
            author: authorSample,
          },
        };
      }
      // `socialProfile`, `user-settings`, enregistrement des dispositifs :
      // le brouillon renvoie un échantillon générique — l'épureur BLOQUE la
      // réponse ENTIÈRE (endpoint 100 % PII), quel que soit le contenu.
      return { status: 200, data: { ok: true, mock: true, sample: { activity: { startLatitude: 45.18, startLongitude: 5.72, author: authorSample } } } };
    }
    // Réel : la requête traverse l'API connect en Bearer (toutes les
    // fonctionnalités du compte rattaché sont atteignables).
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(req.params ?? {})) params.set(k, v);
    const qs = params.toString();
    const path = `${req.path}${qs ? `?${qs}` : ""}`;
    const init: RequestInit =
      req.body !== undefined
        ? { method: req.method, body: JSON.stringify(req.body) }
        : req.method === "GET"
          ? {}
          : { method: req.method };
    const res = await personalRequest(creds, path, init);
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text; // corps non JSON : renvoyé en l'état (épuré ensuite).
      }
    }
    return { status: res.status, data };
  },
};

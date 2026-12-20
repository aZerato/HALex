import { z } from "zod";
import type {
  FieldManifestEntry,
  PlatformAccountRef,
  PlatformConnector,
  RawMetric,
  RawWorkout,
} from "../contract.js";
import { isMockSource } from "../../config-loader.js";
import { readMetrics, readWorkouts } from "../mock-state.js";

/**
 * Connecteur Garmin — **Personal API** (`https://personal.connectapi.garmin.com`).
 *
 * **Mode « suivi » (implémenté) — CLÉ API par athlète, LECTURE SEULE.**
 * Chaque athlète client fournit SA clé API (partage de suivi) ; HALex ne
 * stocke JAMAIS le e-mail/mot de passe Garmin, uniquement la clé (révocable),
 * chiffrée au repos par le vault. **1 clé = 1 compte** : pas d'énumération de
 * comptes (contrairement à Nolio), le compte unique est le PROPRE de la clé,
 * lié automatiquement à un `ATH-XXX`.
 *
 * Contrat d'auth (vérifié) :
 *  - échange de token : `POST /personalapitoken-service/personal-api/personal-
 *    api-key/token` avec en-tête `Authorization: ApiKey <clé>` → le corps est
 *    un **JWT nu** (texte, pas du JSON), valide ~24 h, **pas de refresh token**.
 *  - appels de données : `Authorization: Bearer <token>` + en-tête `Accept`
 *    wildcard (le `application/json` → HTTP 406).
 *  - quota ~100 req/min ; `429` porte `retryInSeconds` (honorer + retent).
 *  - jour vide → 204 / `null` / `[]`.
 *
 * **Plafonds de plage** (catégorie officielle) : `steps`/`stress` ≤ 28 j,
 * `hydration`/`sleep`/`bodyBattery` ≤ 31 j, `weight` ≤ 180 j,
 * `dailysummaries` ≤ 1 an (366 j), recherche d'activités `limit` ≤ 200
 * (≥ 250 → 500). On plafonne les fenêtres par endpoint.
 *
 * **Lecture SEULE** : l'API Personal est 100 % GET — le connecteur n'implémente
 * ni `planWorkout` ni `passthroughCall` ni `history` (refus explicites en
 * Zone 2). **GPS/PII** : les DTO d'activité portent `startLatitude`/
 * `startLongitude` — ils sont structurellement exclus du `summary`
 * (`hard_blocked`), jamais exposés.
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
  api_key: string;
  base_url?: string;
}

const credsSchema = z.object({
  api_key: z.string().min(1),
  // Le formulaire UI envoie "" pour un champ laissé vide : accepté, puis
  // normalisé vers l'URL de référence (voir effectiveBase).
  base_url: z.union([z.string().min(1), z.literal("")]).optional(),
});

const DEFAULT_BASE = "https://personal.connectapi.garmin.com";

/** `base_url` effective : celle saisie (non vide), sinon l'URL de référence. */
function effectiveBase(creds: GarminCreds): string {
  const b = (creds.base_url ?? "").replace(/\/+$/, "");
  return b.length > 0 ? b : DEFAULT_BASE;
}

/** Brouillon : l'autorité UNIQUE est la clé env `HALEX_MOCK_GARMIN`. */
function isMockBase(): boolean {
  return isMockSource("garmin");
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
 * Requête de DONNÉES : `Authorization: Bearer <token>` + en-tête `Accept`
 * wildcard (obligatoire — `application/json` → HTTP 406). Quota : un `429`
 * est retenté en honorant `retryInSeconds` (2 retents max, attente plafonnée
 * à 30 s).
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
  // Le DTO réel porte `startTimeLocal` (string « YYYY-MM-DD HH:MM:SS », temps
  // local encodé comme s'il était UTC) et `activityType` = OBJET `{ typeKey }`
  // (pas une chaîne). `startLocal` n'existe que comme nom de *paramètre* de
  // tri (le défaut Garmin) — pas comme champ de réponse.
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
 * `sortBy=startLocal` pour un tri stable.
 */
async function searchActivities(base: string, token: string, start: string, end: string): Promise<ActivityRow[]> {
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
    const res = await garminFetch(base, token, `/activitylist-service/activities/search/activities?${params.toString()}`);
    const batch = await readList<ActivityRow>(res);
    out.push(...batch);
    if (batch.length < limit) break;
  }
  return out;
}

/**
 * Fusion des métriques quotidiennes (par date) : `dailysummaries` (pas /
 * calories / stress / Body Battery / FC repos), HRV, sommeil, poids. Chaque
 * endpoint est best-effort (un 404/jour vide ne casse pas le lot).
 */
async function fetchDailyMetrics(
  base: string,
  token: string,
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
      const res = await garminFetch(base, token, `/usersummary-service/v2/dailysummaries?startDate=${w.start}&endDate=${w.end}`);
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
      const res = await garminFetch(base, token, `/hrv-service/hrv/daily/${w.start}/${w.end}`);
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
      const res = await garminFetch(base, token, `/sleep-service/sleep/dailySleepSummariesByDate?startDate=${w.start}&endDate=${w.end}`);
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
      const res = await garminFetch(base, token, `/weight-service/weight/all/${w.start}/${w.end}`);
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

export const garminConnector: PlatformConnector = {
  id: "garmin",
  label: "Garmin (Personal API)",
  fieldManifest: garminManifest,
  authSchema: [
    { name: "api_key", label: "Clé API Garmin Personal (par athlète, lecture seule)", type: "apiKey", required: true },
    {
      name: "base_url",
      label: "URL de l'API (défaut : https://personal.connectapi.garmin.com/)",
      type: "text",
      required: false,
    },
  ],
  isMockConnection: () => isMockBase(),

  /**
   * **1 clé = 1 compte** (pas d'énumération) : le compte unique est le PROPRE
   * de la clé. L'échange de token est la **passe de vérification** (la clé
   * est valide si elle échange un JWT). Le nom d'affichage est best-effort
   * (profil, jamais de PII persistée au-delà du nom, Zone 1).
   */
  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Fausse API : 1 clé = 1 compte — le `self` est dérivé de la CLÉ, pour
      // que chaque clé de démo porte SES données (pas d'état mock partagé
      // entre plusieurs clés d'athlètes différentes).
      return [{ externalId: mockSelfId(creds.api_key), externalName: "Athlète Garmin (démo)" }];
    }
    const base = effectiveBase(creds);
    // Vérification dure : la clé échange un JWT (sinon 401/403).
    const token = await getToken(base, creds.api_key);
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
    if (isMockBase()) {
      // Fausse API : état brouillon partagé (les lectures y figurent).
      return readWorkouts("garmin", account.externalId, "garmin", window);
    }
    const base = effectiveBase(creds);
    const token = await getToken(base, creds.api_key);
    const rows = await searchActivities(base, token, window.startDate, window.endDate);
    // Défense : filtre côté client si l'API ignore les bornes. Le champ est
    // `startTimeLocal` (voir `toRawWorkout`) — un `startLocal` fantôme
    // renverrait des dates vides et filtrerait TOUT (aucune séance remontée).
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
    if (isMockBase()) {
      return readMetrics("garmin", account.externalId, "garmin", window);
    }
    const base = effectiveBase(creds);
    const token = await getToken(base, creds.api_key);
    const byDate = await fetchDailyMetrics(base, token, window);
    return Object.keys(byDate)
      .sort()
      .map((date) => ({ date, values: byDate[date]! }));
  },
};

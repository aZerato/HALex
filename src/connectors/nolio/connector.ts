import { z } from "zod";
import type {
  ExerciseMatch,
  FieldManifestEntry,
  PassthroughRequest,
  PassthroughResponse,
  RawMetric,
  RawWorkout,
  PlanInput,
  PlanResult,
} from "../contract.js";
import type { PlatformConnector, PlatformAccountRef } from "../contract.js";
import { mockPassthrough, mockPlannedWorkout } from "../mock.js";
import { addWorkout, readMetrics, readWorkouts, removeWorkout } from "../mock-state.js";
import { isMockSource } from "../../config-loader.js";

/**
 * Connecteur Nolio — API v2 (https://www.nolio.io/api/v2/).
 *
 * Auth : Personal Access Token (`nolio_sk_…`) envoyé en `Authorization: Bearer`.
 * Les routes exigent une barre finale ; la pagination est keyset
 * (`limit` + `starting_after` + `has_more`). L'identité du coach est sur
 * `/me/` ; les athlètes coachés sur `/me/athletes/`. Les lectures de séances
 * sont sur `/real/trainings/` (paramètre `?athlete=usr_…` pour un athlète
 * géré, omis pour le compte propre), les métriques sur `/metrics/values/`.
 *
 * Écriture : `POST /planned/trainings/` planifie une séance (le corps porte
 * `athletes: [usr_…]`, jamais `?athlete=` sur un create). Le sport est un id
 * opaque du catalogue `spt_…`, résolu via `GET /sports/`.
 *
 * En brouillon (clé `HALEX_MOCK_NOLIO` — autorité UNIQUE) : fausse
 * API en mémoire — état gérable (les écritures d'agent y sont appliquées),
 * éphémère (perdu au redémarrage), zéro réseau.
 */

const nolioManifest: FieldManifestEntry[] = [
  { key: "workouts.summary", label: "Résumé de séance (distance / allures / durée)", category: "workouts", classification: "standard" },
  { key: "workouts.detail", label: "Détail de séance (blocs / séries)", category: "workouts", classification: "standard" },
  {
    key: "workouts.comments",
    label: "Commentaires libres de l'athlète",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote: "Texte libre pouvant contenir des informations de santé ou d'identité.",
  },
  { key: "metrics.hrv_rmssd", label: "Variabilité FC (HRV RMSSD)", category: "metrics", classification: "sensitive_hidden_by_default", riskNote: "Biométrie de récupération — donnée de santé." },
  { key: "metrics.resting_hr", label: "FC au repos", category: "metrics", classification: "sensitive_hidden_by_default", riskNote: "Donnée physiologique — donnée de santé." },
  { key: "metrics.sleep_quality", label: "Qualité de sommeil", category: "metrics", classification: "sensitive_hidden_by_default", riskNote: "Donnée physiologique — donnée de santé." },
  { key: "metrics.fatigue", label: "Fatigue générale", category: "metrics", classification: "sensitive_hidden_by_default", riskNote: "Donnée physiologique — donnée de santé." },
  { key: "metrics.rpe", label: "RPE (effort perçu)", category: "metrics", classification: "standard" },
  { key: "metrics.body_weight", label: "Poids corporel", category: "metrics", classification: "sensitive_hidden_by_default", riskNote: "Donnée physiologique — donnée de santé." },
];

interface NolioCreds {
  api_key: string;
  base_url?: string;
}

const nolioCredsSchema = z.object({
  api_key: z.string().min(1),
  // Le formulaire UI envoie "" pour un champ laissé vide : c'est accepté,
  // puis normalisé vers l'URL de référence (voir effectiveBase).
  base_url: z.union([z.string().min(1), z.literal("")]).optional(),
});

const DEFAULT_BASE = "https://www.nolio.io/api/v2";

/** `base_url` effective : celle saisie (non vide), sinon l'URL de référence. */
function effectiveBase(creds: NolioCreds): string {
  const b = (creds.base_url ?? "").replace(/\/+$/, "");
  return b.length > 0 ? b : DEFAULT_BASE;
}

/** Brouillon : l'autorité UNIQUE est la clé env `HALEX_MOCK_NOLIO`. */
function isMockBase(): boolean {
  return isMockSource("nolio");
}

/**
 * URL v2 : normalise le `base_url` saisi (racine d'hôte `https://www.nolio.io`
 * OU préfixe complet `https://www.nolio.io/api/v2[/]`), produit toujours
 * `<host>/api/v2<chemin>` — les routes exigent la barre finale, le préfixe
 * `/api/v2` est obligatoire.
 */
function urlOf(creds: NolioCreds, path: string): string {
  const root = effectiveBase(creds);
  const base = root.endsWith("/api/v2") ? root : root + "/api/v2";
  return base + path;
}

/**
 * Requête v2. Le corps d'erreur est `{"error":{code,message}}` ; on le
 * reformule sans jamais propager de secret.
 *
 * Quotas Nolio (2 500 ops/h, 8 000/j) : un `429 throttled` est retenté en
 * honorant `Retry-After` (2 retents max, attente plafonnée à 60 s).
 */
async function nolioFetch(creds: NolioCreds, path: string, init?: RequestInit): Promise<Response> {
  const url = urlOf(creds, path);
  let res: Response;
  for (let attempt = 0; ; attempt++) {
    res = await fetch(url, {
      headers: {
        authorization: `Bearer ${creds.api_key}`,
        "content-type": "application/json",
        accept: "application/json",
        ...init?.headers,
      },
      ...init,
    });
    if (res.status !== 429 || attempt >= 2) break;
    const ra = Number(res.headers.get("retry-after") ?? "");
    const waitSec = Number.isFinite(ra) && ra > 0 ? Math.min(ra, 60) : 5;
    await new Promise((r) => setTimeout(r, waitSec * 1000));
  }
  if (!res.ok) {
    let code = "";
    let message: string | undefined;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      if (body?.error) {
        code = body.error.code ?? "";
        message = body.error.message;
      }
    } catch {
      /* corps d'erreur non JSON : on ne propage rien. */
    }
    throw new Error(`Nolio ${code || `HTTP ${res.status}`} — ${message ?? `réponse inattendue sur ${path}`}`);
  }
  return res;
}

interface Page<T> {
  data: T[];
  has_more: boolean;
}

/**
 * Parcours complet d'une collection paginée (`limit` max 100 par page,
 * curseur `starting_after` sur l'id de la dernière ligne).
 */
async function listAll<T>(
  creds: NolioCreds,
  path: string,
  opts: { athlete?: string | null; from?: string; to?: string; extra?: Record<string, string> } = {},
): Promise<T[]> {
  const out: T[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const params = new URLSearchParams();
    params.set("limit", "100");
    if (opts.athlete) params.set("athlete", opts.athlete);
    if (opts.from) params.set("date_from", opts.from);
    if (opts.to) params.set("date_to", opts.to);
    if (cursor) params.set("starting_after", cursor);
    for (const [k, v] of Object.entries(opts.extra ?? {})) params.set(k, v);
    const res = await nolioFetch(creds, `${path}?${params.toString()}`);
    const data = (await res.json()) as Page<T>;
    out.push(...data.data);
    if (!data.has_more || data.data.length === 0) break;
    const last = data.data[data.data.length - 1] as { id?: string };
    if (!last?.id) break;
    cursor = last.id;
  }
  return out;
}

/** `?athlete=` omis pour le compte propre, sinon id opaque `usr_…`. */
function athleteParam(account: PlatformAccountRef): string | null {
  return account.externalId === "self" ? null : account.externalId;
}

/**
 * Re-application de la PORTÉE PAR ATHLÈTE, côté client (lignes de listes).
 *
 * L'API réelle ne GARANTIT PAS le filtre `?athlete=` sur les endpoints de
 * liste : la MÊME page est retournée avec ou sans le paramètre. HALex ne
 * fait donc pas confiance au filtrage serveur : seules les lignes qui
 * APPARTIENNENT au compte ciblé sont conservées — jamais les séances d'un
 * autre athlète (ni celles du coach propre, sous un `ATH-XXX`). Par défaut
 * confidentiel : une ligne sans `athletes` vérifiable est écartée pour un
 * compte géré ; pour le compte propre, on ne garde que les lignes non
 * affectées à un athlète du roster (`usr_…`) — les séances du coach ne sont
 * jamais affectées à un athlète.
 */
function scopeRowsToAccount<T>(rows: T[], externalId: string): T[] {
  const idsOf = (row: Record<string, unknown>): string[] => {
    const a = row.athletes;
    if (!Array.isArray(a)) return [];
    return a
      .map((x) => {
        if (typeof x === "string") return x;
        if (x && typeof x === "object" && typeof (x as { id?: unknown }).id === "string") {
          return (x as { id: string }).id;
        }
        return "";
      })
      .filter((s) => s.length > 0);
  };
  return rows.filter((r) => {
    const ids = idsOf(r as Record<string, unknown>);
    if (externalId === "self") return ids.every((id) => !id.startsWith("usr_"));
    return ids.includes(externalId);
  });
}

/**
 * Applique la portée à une réponse de liste brute : tableau nu ou enveloppe
 * de pagination `{ data: [...], has_more }` — sinon la réponse passe telle
 * quelle (un endpoint non-liste n'est pas concerné).
 */
function scopeTrainingsResponse(data: unknown, externalId: string): unknown {
  if (Array.isArray(data)) return scopeRowsToAccount(data, externalId);
  const page = data as { data?: unknown } | null;
  if (page && typeof page === "object" && Array.isArray(page.data)) {
    return { ...(data as Record<string, unknown>), data: scopeRowsToAccount(page.data, externalId) };
  }
  return data;
}

const IS_TRAININGS_LIST = (p: string): boolean =>
  p.startsWith("/planned/trainings/") || p.startsWith("/real/trainings/");

interface MeRow {
  id: string;
  first_name?: string;
  last_name?: string;
}
interface AthleteRow {
  id: string;
  name: string;
  has_api_access?: boolean;
}
interface RealTrainingRow {
  id: string;
  name: string;
  date_start: string;
  duration?: { value: number; unit: string };
  distance?: { value: number; unit: string };
  elevation_gain?: { value: number; unit: string };
  sport?: string;
  source?: string | null;
  debrief?: { rpe?: number | null; comment?: string | null };
  /** Affectation de la séance (ids `usr_…` et/ou objets `{ id, name }`). */
  athletes?: unknown;
}
/** Séance PLANIFIÉE (`/planned/trainings/`) — le « futur » : non encore faite. */
interface PlannedTrainingRow {
  id: string;
  name: string;
  date_start: string;
  time?: string | null;
  sport?: string;
  description?: string | null;
  duration?: { value: number; unit: string };
  distance?: { value: number; unit: string };
  rpe?: number | null;
  athletes?: unknown;
}
interface MetricValueRow {
  id: string;
  item: string;
  date_start: string;
  value: number | null;
  unit?: string;
  description?: string | null;
}
interface MetricItemRow {
  id: string;
  key?: string;
  name: string;
  unit?: string;
}
interface SportRow {
  id: string;
  name: string;
  slug?: string;
}
/**
 * Exercice du CATALOGUE Nolio (`GET /library/exercises/`) : l'id opaque
 * `exf_…` + le nom. Nolio n'expose PAS de groupes musculaires (seuls
 * Work/Load/Tempo/Laterality) : la recherche est par NOM uniquement.
 */
interface NolioExerciseRow {
  id: string;
  name: string;
  slug?: string;
}

/**
 * Correspondance des `item` `mti_…` vers nos clés canoniques.
 * Uniquement les clés du manifeste : une valeur inconnue ne franchit jamais
 * (confidentialité par défaut).
 */
function canonicalKeyFor(item: { key?: string; name: string }): string | null {
  const s = `${item.key ?? ""} ${item.name}`.toLowerCase();
  if (/hrv|rmssd|variab/.test(s)) return "hrv_rmssd";
  if (/resting|repos/.test(s)) return "resting_hr";
  if (/sleep|sommeil/.test(s)) return "sleep_quality";
  if (/fatigue/.test(s)) return "fatigue";
  if (/weight|poids/.test(s)) return "body_weight";
  if (/rpe|effort perçu/.test(s)) return "rpe";
  return null;
}

/**
 * DRY-RUN : description lisible de ce qui **serait** créé — jamais d'id
 * externe, uniquement le récapitulatif de la demande. Symétrique mock/réel
 * (la preview porte le même contenu dans les deux branches).
 */
function nolioPlanPreview(plan: PlanInput, structured: boolean): string {
  if (structured) {
    const parts: string[] = [];
    for (const e of plan.exercises ?? []) {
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
      parts.push(s);
    }
    return `Séance « ${plan.name} » — Nolio, ${plan.date} — STRUCTURÉE (force), sport « ${plan.sportName} », ${parts.length} exercice(s) : ${parts.join(" ; ")}.`;
  }
  const parts: string[] = [`sport « ${plan.sportName} »`];
  if (plan.time) parts.push(`départ ${plan.time}`);
  if (plan.durationMin != null) parts.push(`${plan.durationMin} min`);
  if (plan.distanceKm != null) parts.push(`${plan.distanceKm} km`);
  if (plan.rpe != null) parts.push(`RPE ${plan.rpe}`);
  if (plan.description?.trim()) parts.push(`note : « ${plan.description.trim()} »`);
  return `Séance « ${plan.name} » — Nolio, ${plan.date} — ${parts.join(", ")}.`;
}

/**
 * CATALOGUE BROUILLON Nolio (deterministe, zéro reseau) — miroir du
 * `GET /library/exercises/` réel pour `searchLibrary` et la validation
 * STRUCTURÉE en brouillon.
 */
const MOCK_NOLIO_LIBRARY: NolioExerciseRow[] = [
  { id: "exf_squat", name: "Squat" },
  { id: "exf_goblet_squat", name: "Goblet Squat" },
  { id: "exf_deadlift", name: "Deadlift" },
  { id: "exf_bench_press", name: "Bench Press" },
  { id: "exf_overhead_press", name: "Overhead Press" },
  { id: "exf_lat_pulldown", name: "Lat Pulldown" },
  { id: "exf_dumbbell_curl", name: "Dumbbell Curl" },
  { id: "exf_plank", name: "Plank" },
  { id: "exf_running", name: "Running" },
];

/** Recherche brouillon Nolio : toutes les tokens doivent être dans le nom. */
function nolioMockSearch(query: string, limit: number): ExerciseMatch[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  return MOCK_NOLIO_LIBRARY.filter((e) => tokens.every((t) => e.name.toLowerCase().includes(t)))
    .slice(0, limit)
    .map((e) => ({ title: e.name, nolioExerciseId: e.id }));
}

/**
 * Validation STRUCTURÉE Nolio contre le catalogue (le `exf_…` doit exister) —
 * échec = rien d'écrit. Chaque exercice doit : porter `nolioExerciseId`,
 * exister au catalogue, et porter `reps` OU `primary`+`primaryUnit`
 * (pas d'exercice sans terminaison). Renvoie `null` si OK, sinon message.
 */
function validateNolioStrengthPlan(plan: PlanInput, byId: Map<string, NolioExerciseRow>): string | null {
  const exs = plan.exercises ?? [];
  if (exs.length === 0) return "Nolio : planification STRUCTURÉE vide (aucun exercice).";
  for (let i = 0; i < exs.length; i++) {
    const e = exs[i]!;
    if (!e.nolioExerciseId) {
      return `Nolio : exercice n°${i + 1} sans « nolioExerciseId » (l'id exf_… du catalogue, via halex_search_exercises).`;
    }
    if (!byId.has(e.nolioExerciseId)) {
      return `Nolio : exercice n°${i + 1} inconnu du catalogue (${e.nolioExerciseId}) — vérifiez l'id via halex_search_exercises.`;
    }
    const hasReps = e.reps != null;
    const hasPrimary = e.primary != null;
    if (hasReps && hasPrimary) return `Nolio : exercice n°${i + 1} : « reps » et « primary » sont mutuellement exclusifs.`;
    if (!hasReps && !hasPrimary) return `Nolio : exercice n°${i + 1} sans « reps » ni « primary » (un exercice doit être en répétitions OU en temps).`;
    if (hasPrimary && !(e.primaryUnit ?? "").trim()) return `Nolio : exercice n°${i + 1} : « primaryUnit » requis avec « primary ».`;
  }
  return null;
}

/**
 * `plan.exercises` → structure `workout` Nolio (array de blocs `kind:
 * "exercise"`). Un seul bloc par exercice ; les tableaux par série
 * (`weight`/`reps`) sont aplatis sur la valeur de TRAVAIL (dernière) — la
 * structure Nolio n'a pas de progression par série dans un bloc.
 */
function buildNolioWorkout(plan: PlanInput): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  for (const e of plan.exercises ?? []) {
    const block: Record<string, unknown> = { kind: "exercise", exercise: e.nolioExerciseId };
    if (e.sets != null) block.sets = e.sets;
    const timed = e.primary != null;
    if (!timed && e.reps != null) block.reps = Array.isArray(e.reps) ? (e.reps[e.reps.length - 1] as number) : (e.reps as number);
    if (timed) {
      block.primary = Array.isArray(e.primary) ? (e.primary[e.primary.length - 1] as number) : (e.primary as number);
      block.primaryUnit = e.primaryUnit;
    }
    if (e.weight != null) {
      block.weight = Array.isArray(e.weight) ? (e.weight[e.weight.length - 1] as number) : (e.weight as number);
      block.weightUnit = e.weightUnit ?? "kg";
    }
    if (e.rest != null) block.rest = e.rest;
    if (e.rpe != null) block.rpe = e.rpe;
    blocks.push(block);
  }
  return blocks;
}

/**
 * Notes/avertissements de validation STRUCTURÉE Nolio (dry-run) : ce que le
 * corps Nolio porte réellement vs. la demande (aplattit les tableaux par
 * série). Jamais d'identifiant.
 */
function nolioStructuredAdvisories(plan: PlanInput): { notes: string[]; warnings: string[] } {
  const notes: string[] = [];
  const warnings: string[] = [];
  for (const e of plan.exercises ?? []) {
    if (Array.isArray(e.weight) && e.weight.length > 1) {
      notes.push("Charge par série : seule la valeur de travail (dernière) est portée dans le bloc Nolio (pas de progression par série).");
    }
    if (Array.isArray(e.reps) && e.reps.length > 1) {
      notes.push("Répétitions par série : seul le nombre de travail (dernier) est porté dans le bloc Nolio.");
    }
    if (e.rpe != null) {
      notes.push("RPE par exercice : porté dans le bloc Nolio (le RPE de séance est ignoré).");
    }
  }
  return { notes, warnings };
}

export const nolioConnector: PlatformConnector = {
  id: "nolio",
  label: "Nolio",
  fieldManifest: nolioManifest,
  authSchema: [
    { name: "api_key", label: "Token personnel (nolio_sk_…)", type: "apiKey", required: true },
    { name: "base_url", label: "URL de l'API (défaut : https://www.nolio.io/api/v2/)", type: "text", required: false },
  ],
  isMockConnection: () => isMockBase(),

  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = nolioCredsSchema.parse(credsRaw);
    if (isMockBase()) {
      return [
        { externalId: "self", externalName: "Compte personnel (démo)" },
        { externalId: "usr_demo1", externalName: "Athlète Nolio (démo)" },
      ];
    }
    const refs: PlatformAccountRef[] = [];
    try {
      const me = (await (await nolioFetch(creds, "/me/")).json()) as MeRow;
      const name = [me.first_name, me.last_name].filter(Boolean).join(" ") || "Compte personnel";
      refs.push({ externalId: "self", externalName: `${name} (compte personnel)` });
    } catch {
      throw new Error("Nolio : impossible de récupérer le compte personnel (/me/).");
    }
    const athletes = await listAll<AthleteRow>(creds, "/me/athletes/");
    for (const a of athletes) {
      refs.push({ externalId: a.id, externalName: a.has_api_access === false ? `${a.name} (API fermée)` : a.name });
    }
    return refs;
  },

  async fetchWorkouts(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]> {
    const creds = nolioCredsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Fausse API : état brouillon partagé (les ajouts d'Hermes y figurent).
      return readWorkouts("nolio", account.externalId, "endurance", window);
    }
    // SÉANCES RÉELLES (`/real/trainings/`) + PLANIFIÉES (`/planned/trainings/`) :
    // le « futur » (séances planifiées) est lu LIVE sur la même fenêtre que le
    // passé — l'agent les voit via `halex_get_workouts` (dérive `planned`).
    const athlete = athleteParam(account);
    const [real, planned] = await Promise.all([
      listAll<RealTrainingRow>(creds, "/real/trainings/", { athlete, from: window.startDate, to: window.endDate }),
      listAll<PlannedTrainingRow>(creds, "/planned/trainings/", { athlete, from: window.startDate, to: window.endDate }),
    ]);
    // Re-application de la portée par athlète, CÔTÉ CLIENT (l'API réelle ne
    // garantit pas le filtre `?athlete=` sur les listes — même page avec ou
    // sans le paramètre) : jamais les séances d'un autre athlète.
    const realScoped = scopeRowsToAccount(real, account.externalId);
    const plannedScoped = scopeRowsToAccount(planned, account.externalId);
    const realWorkouts = realScoped.map((r) => {
      const durSec = r.duration?.value ?? 0;
      const durationMin = durSec > 0 ? Math.round(durSec / 60) : null;
      const rpe = r.debrief?.rpe ?? null;
      return {
        externalWorkoutId: r.id,
        date: r.date_start,
        title: r.name,
        summary: {
          type: "training",
          distance_km: r.distance?.value ?? null,
          duration_min: durationMin,
          elevation_gain_m: r.elevation_gain?.value ?? null,
          rpe,
        },
        detail: null,
        durationMin,
        comments: r.debrief?.comment ? r.debrief.comment : undefined,
      };
    });
    // Défense : si l'API ignore les filtres de dates, on filtre côté client.
    const plannedWorkouts = plannedScoped
      .filter((r) => r.date_start >= window.startDate && r.date_start <= window.endDate)
      .map((r) => {
        const durSec = r.duration?.value ?? 0;
        const durationMin = durSec > 0 ? Math.round(durSec / 60) : null;
        return {
          externalWorkoutId: r.id,
          date: r.date_start,
          title: r.name,
          summary: {
            type: "training",
            distance_km: r.distance?.value ?? null,
            duration_min: durationMin,
            rpe: r.rpe ?? null,
          },
          detail: null,
          durationMin,
          comments: r.description ? r.description : undefined,
        };
      });
    return [...realWorkouts, ...plannedWorkouts];
  },

  async fetchMetrics(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawMetric[]> {
    const creds = nolioCredsSchema.parse(credsRaw);
    if (isMockBase()) {
      return readMetrics("nolio", account.externalId, "endurance", window);
    }
    const athlete = athleteParam(account);
    const [items, values] = await Promise.all([
      listAll<MetricItemRow>(creds, "/metrics/items/", { athlete }),
      listAll<MetricValueRow>(creds, "/metrics/values/", { athlete, from: window.startDate, to: window.endDate }),
    ]);
    const keyById = new Map<string, string | null>(items.map((i) => [i.id, canonicalKeyFor(i)]));
    const byDate = new Map<string, Record<string, number | string | null>>();
    for (const v of values) {
      const key = v.value == null ? null : keyById.get(v.item);
      if (!key) continue; // inconnu → jamais exposé
      const bucket = byDate.get(v.date_start) ?? {};
      bucket[key] = v.value as number | null;
      byDate.set(v.date_start, bucket);
    }
    return [...byDate.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, valuesMap]) => ({ date, values: valuesMap }));
  },

  /**
   * BIBLIOTHÈQUE d'exercices Nolio (`GET /library/exercises/`) — la surface
   * de `halex_search_exercises` (source `nolio`) : l'agent « fait le lien »
   * nom → `exf_…` avant la planification STRUCTURÉE (validée contre ce
   * catalogue). Nolio n'expose PAS de groupes musculaires : recherche par
   * NOM uniquement. Brouillon : catalogue déterministe (zéro réseau).
   */
  async searchLibrary(credsRaw: Record<string, string>, query: string, limit: number): Promise<ExerciseMatch[]> {
    const creds = nolioCredsSchema.parse(credsRaw);
    if (isMockBase()) {
      return nolioMockSearch(query, limit);
    }
    const rows = await listAll<NolioExerciseRow>(creds, "/library/exercises/");
    const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
    return rows
      .filter((e) => tokens.every((t) => e.name.toLowerCase().includes(t)))
      .slice(0, limit)
      .map((e) => ({ title: e.name, nolioExerciseId: e.id }));
  },

  async planWorkout(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult> {
    const creds = nolioCredsSchema.parse(credsRaw);
    const structured = (plan.exercises ?? []).length > 0;
    // STRUCTURÉE : chaque exercice doit porter `nolioExerciseId` (résolu par
    // halex_search_exercises) — refus lisible AVANT écriture (dry-run,
    // brouillon ou réel).
    if (structured) {
      const exs = plan.exercises ?? [];
      for (let i = 0; i < exs.length; i++) {
        if (!exs[i]!.nolioExerciseId) {
          return {
            ok: false,
            dryRun: plan.dryRun,
            date: plan.date,
            name: plan.name,
            message: `Nolio : exercice n°${i + 1} sans « nolioExerciseId » (l'id exf_… du catalogue, via halex_search_exercises).`,
          };
        }
      }
    }
    // Nolio est une API à SPORT : `sportName` est requis (TEXTE et STRUCTURÉE).
    if (!plan.sportName) {
      return {
        ok: false,
        dryRun: plan.dryRun,
        date: plan.date,
        name: plan.name,
        message: "Planification Nolio : « sportName » requis (sport du catalogue Nolio).",
      };
    }
    if (isMockBase()) {
      // STRUCTURÉE brouillon : validation contre le catalogue brouillon
      // (échec = rien d'écrit), même en dry-run.
      if (structured) {
        const byId = new Map(MOCK_NOLIO_LIBRARY.map((e) => [e.id, e]));
        const v = validateNolioStrengthPlan(plan, byId);
        if (v) return { ok: false, dryRun: plan.dryRun, date: plan.date, name: plan.name, message: v };
      }
      if (plan.dryRun) {
        // DRY-RUN brouillon : rien n'est écrit dans l'état partagé (la
        // preview est la même que sur l'API réelle).
        return {
          ok: true,
          dryRun: true,
          date: plan.date,
          name: plan.name,
          message: `Dry-run Nolio : validation OK, rien d'écrit.`,
          preview: nolioPlanPreview(plan, structured),
          ...(structured ? { advisories: nolioStructuredAdvisories(plan) } : {}),
        };
      }
      // Écriture brouillon : la séance entre dans l'état partagé — visible
      // à la lecture LIVE suivante (façon « la fausse API est modifiée »).
      const w = mockPlannedWorkout({ source: "nolio", account: account.externalId, plan });
      addWorkout("nolio", account.externalId, "endurance", w);
      return {
        ok: true,
        externalEventId: w.externalWorkoutId,
        date: plan.date,
        name: plan.name,
        message: `Séance ajoutée au brouillon Nolio pour le ${plan.date} (visible à la lecture LIVE suivante).`,
      };
    }
    // STRUCTURÉE réelle : validation des `exf_…` contre le catalogue AVANT
    // tout (échec = rien d'écrit).
    let workout: Record<string, unknown>[] | undefined;
    if (structured) {
      const catalog = await listAll<NolioExerciseRow>(creds, "/library/exercises/");
      const byId = new Map(catalog.map((e) => [e.id, e]));
      const v = validateNolioStrengthPlan(plan, byId);
      if (v) return { ok: false, dryRun: plan.dryRun, date: plan.date, name: plan.name, message: v };
      workout = buildNolioWorkout(plan);
    }
    const sport = await resolveSport(creds, plan.sportName);
    if (!sport) {
      return { ok: false, dryRun: plan.dryRun, date: plan.date, name: plan.name, message: `Sport « ${plan.sportName} » introuvable dans le catalogue Nolio.` };
    }
    const body: Record<string, unknown> = {
      name: plan.name,
      date_start: plan.date,
      sport: sport,
    };
    if (plan.time) body.time = plan.time;
    if (plan.description) body.description = plan.description;
    if (plan.durationMin) body.duration = { value: plan.durationMin, unit: "min" };
    if (plan.distanceKm) body.distance = { value: plan.distanceKm, unit: "km" };
    if (plan.rpe != null) body.rpe = plan.rpe;
    if (workout) body.workout = workout;
    // Le compte propre n'est nommé ni par `athletes` ni par `group`.
    if (account.externalId !== "self") body.athletes = [account.externalId];
    if (plan.dryRun) {
      // DRY-RUN : le corps est validé par Nolio (`dry_run`) SANS être créé —
      // le même mécanisme que le `dry_run` du passthrough. Renvoie la preview.
      body.dry_run = true;
      await nolioFetch(creds, "/planned/trainings/", {
        method: "POST",
        body: JSON.stringify(body),
      });
      return {
        ok: true,
        dryRun: true,
        date: plan.date,
        name: plan.name,
        message: `Dry-run Nolio : le corps est validé par l'API, rien d'écrit.`,
        preview: nolioPlanPreview(plan, structured),
        ...(structured ? { advisories: nolioStructuredAdvisories(plan) } : {}),
      };
    }
    const res = await nolioFetch(creds, "/planned/trainings/", {
      method: "POST",
      body: JSON.stringify(body),
    });
    const data = (await res.json()) as { id: string };
    return {
      ok: true,
      externalEventId: data.id,
      date: plan.date,
      name: plan.name,
      message: `Séance planifiée sur Nolio pour le ${plan.date}.`,
    };
  },

  /**
   * Passthrough natif : la requête traverse l'API v2 telle quelle (toutes
   * les fonctionnalités — structure `workout` avec cibles pace/zone/RPE,
   * récurrence, `dry_run`, …). La cible est déjà imposée par le gateway
   * (`src/passthrough.ts`) ; la réponse est épurée AVANT Zone 2
   * (`src/privacy/scrub.ts`).
   */
  async passthroughCall(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    req: PassthroughRequest,
  ): Promise<PassthroughResponse> {
    const creds = nolioCredsSchema.parse(credsRaw);
    if (isMockBase()) {
      if (req.method === "GET" && IS_TRAININGS_LIST(req.path)) {
        // Page DÉTERMINISTE « API non-fiable » : une ligne du compte visé +
        // une ligne d'UN AUTRE ATHLÈTE — la portée client (ci-dessous) doit
        // l'écarter, exactement comme sur l'API réelle (le `?athlete=` n'y
        // est pas garanti — même page avec ou sans le paramètre).
        const rows = [
          {
            id: `ptn_${account.externalId === "self" ? "self" : account.externalId}_1`,
            name: "Sortie du compte visé",
            date_start: "2026-12-28",
            sport: "spt_mock",
            athletes: account.externalId === "self" ? [] : [{ id: account.externalId, name: "Athlète visé" }],
          },
          {
            id: "ptn_autre_1",
            name: "Sortie d'un autre athlète",
            date_start: "2026-12-29",
            sport: "spt_mock",
            athletes: [{ id: "usr_autre", name: "Autre Athlète" }],
          },
        ];
        return { status: 200, data: { data: scopeRowsToAccount(rows, account.externalId), has_more: false } };
      }
      // Écriture NATIVE (Hermes) : l'effet est appliqué au brouillon, puis la
      // réponse simulée est renvoyée (épurée avant Zone 2 par le gateway).
      let created: RawWorkout | null = null;
      if (req.method === "POST" && req.path.startsWith("/planned/trainings/")) {
        const b = (req.body ?? {}) as Record<string, unknown>;
        created = mockPlannedWorkout({
          source: "nolio",
          account: account.externalId,
          plan: {
            name: String(b.name ?? "Séance"),
            date: String(b.date_start ?? new Date().toISOString().slice(0, 10)),
            sportName: String(b.sport ?? "Course"),
            rpe: typeof b.rpe === "number" ? b.rpe : undefined,
          },
        });
        addWorkout("nolio", account.externalId, "endurance", created);
      } else if (req.method === "DELETE") {
        const m = req.path.match(/\/planned\/trainings\/([^\/?]+)\/?/);
        const id = m?.[1];
        if (id) removeWorkout("nolio", account.externalId, "endurance", id);
      }
      // Le POST renvoie l'événement CRÉÉ (id lisible Zone 2 : l'agent peut
      // ensuite `DELETE /planned/trainings/<id>/`) + le payload d'échantillon
      // (PII/GPS/secrets) qui prouve l'épure avant Zone 2.
      const base = mockPassthrough({ source: "nolio", account: account.externalId, req });
      return created
        ? { ...base, data: { id: created.externalWorkoutId, ...(base.data as Record<string, unknown>) } }
        : base;
    }
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(req.params ?? {})) params.set(k, v);
    const qs = params.toString();
    const init: RequestInit | undefined =
      req.body !== undefined
        ? { method: req.method, body: JSON.stringify(req.body) }
        : req.method === "GET"
          ? undefined
          : { method: req.method };
    const res = await nolioFetch(creds, `${req.path}${qs ? `?${qs}` : ""}`, init);
    const text = await res.text();
    let data: unknown = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text; // corps non JSON : renvoyé en l'état (épuré ensuite).
      }
    }
    // Une lecture brute des valeurs de métriques passe la politique par
    // champ : catalogue d'items → clés canoniques (même règle que
    // `fetchMetrics`) ; l'épureur masque les valeurs non exposées.
    let meta: PassthroughResponse["meta"];
    if (req.path.startsWith("/metrics/values/")) {
      const items = await listAll<MetricItemRow>(creds, "/metrics/items/");
      meta = { metricKeyById: Object.fromEntries(items.map((i) => [i.id, canonicalKeyFor(i)])) };
    }
    // Re-application de la portée par athlète, CÔTÉ CLIENT : l'API réelle ne
    // garantit pas le filtre `?athlete=` sur les listes — seules les lignes
    // du compte ciblé traversent (jamais les séances d'un autre athlète).
    if (req.method === "GET" && IS_TRAININGS_LIST(req.path)) {
      data = scopeTrainingsResponse(data, account.externalId);
    }
    return { status: res.status, data, meta };
  },

  sensitiveIdPrefixes: ["usr_"],
};

/** Résout un nom de sport vers son id opaque `spt_…` (catalogue global). */
async function resolveSport(creds: NolioCreds, sportName: string): Promise<string | null> {
  const sports = await listAll<SportRow>(creds, "/sports/");
  const target = sportName.trim().toLowerCase();
  const hit = sports.find((s) => s.name.toLowerCase() === target || (s.slug ?? "").toLowerCase() === target)
    ?? sports.find((s) => s.name.toLowerCase().includes(target));
  return hit?.id ?? null;
}

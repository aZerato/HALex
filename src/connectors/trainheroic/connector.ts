import { createHash } from "node:crypto";
import { z } from "zod";
import {
  BLOCK_TYPE_CONDITIONING,
  ExerciseLibrary,
  TrainHeroicClient,
  TrainHeroicHttpError,
  buildSession,
  fetchAthleteMainLiftPRs,
  fetchAthleteWorkouts,
  fetchCoachAthleteWorkouts,
  fetchCoachRoster,
  fetchExerciseHistoryDetail,
  fetchExerciseHistoryList,
  fetchWorkingMaxes,
  parseWorkoutDate,
  presentAthleteWorkouts,
  queryAnalytics,
  resolveBuildProgramId,
  resolveExerciseUnits,
  type AnalyticsMetric,
  type AthleteWorkoutView,
  type BlockSpec,
  type ExerciseSpec,
  type ProgramWorkout,
} from "@trainheroic-unofficial/js";
import type {
  ExerciseMatch,
  FieldManifestEntry,
  HistoryQuery,
  PlatformAccountRef,
  PlatformConnector,
  PlannedExercise,
} from "../contract.js";
import type { PlanInput, PlanResult, RawMetric, RawWorkout } from "../contract.js";
import { mockHistory, mockPlannedWorkout } from "../mock.js";
import { addWorkout, readMetrics, readWorkouts } from "../mock-state.js";
import { isMockSource } from "../../config-loader.js";

/**
 * Connecteur TrainHeroic.
 *
 * **API réelle via le SDK officiel** `@trainheroic-unofficial/js` — pas de
 * backend intermédiaire, pas d'OAuth maison : TrainHeroic ne délivre PAS
 * de clé API, l'auth est **e-mail + mot de passe** (`POST /auth` →
 * `session_id`, en-tête `session-token`) ; le SDK gère la session (~1–2 h,
 * re-login automatique sur 401/403). HALex n'ajoute que
 * **l'anonymisation** par-dessus (ATH-XXX, gouvernance des champs,
 * pare-feu Zone 2).
 *
 * En brouillon (clé `HALEX_MOCK_TRAINHEROIC` — autorité UNIQUE) : fausse
 * API en mémoire — état gérable (les écritures d'agent y sont appliquées),
 * éphémère (perdu au redémarrage), zéro réseau.
 *
 * Écriture réelle (`planWorkout`) : le calendrier « coach-writable » de
 * l'athlète lié — la même écriture que l'app web TrainHeroic (« My
 * Athletes → calendrier »), via `buildSession` + `publish` du SDK.
 */

const thManifest: FieldManifestEntry[] = [
  {
    key: "workouts.summary",
    label: "Résumé de séance (exercices / charges / durée)",
    category: "workouts",
    classification: "standard",
  },
  {
    key: "workouts.detail",
    label: "Détail de séance (série par série)",
    category: "workouts",
    classification: "standard",
  },
  {
    key: "workouts.comments",
    label: "Commentaires libres de l'athlète",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote:
      "Texte libre pouvant contenir des informations de santé ou d'identité.",
  },
  {
    key: "metrics.rpe",
    label: "RPE (effort perçu)",
    category: "metrics",
    classification: "standard",
  },
  {
    key: "metrics.body_weight",
    label: "Poids corporel",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé.",
  },
  {
    key: "metrics.free_text",
    label: "Notes libres de l'athlète (santé / ressenti)",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote:
      "Texte libre pouvant contenir des informations de santé ou d'identité.",
  },
];

interface ThCreds {
  email: string;
  password: string;
}

const credsSchema = z.object({
  email: z.string().min(1),
  password: z.string().min(1),
});

/** Brouillon : l'autorité UNIQUE est la clé env `HALEX_MOCK_TRAINHEROIC`. */
function isMockBase(): boolean {
  return isMockSource("trainheroic");
}

/**
 * Brouillon : petite bibliothèque d'exercices DÉTERMINISTE (zéro réseau) —
 * miroir de la bibliothèque réelle pour la recherche (`searchLibrary`).
 */
const MOCK_LIBRARY: { id: number; title: string; units: (string | null)[]; video?: boolean }[] = [
  { id: 1, title: "Barbell Back Squat", units: ["reps", "lb"], video: true },
  { id: 2, title: "Trap Bar Deadlift", units: ["reps", "lb"], video: true },
  { id: 3, title: "Overhead Press", units: ["reps", "lb"], video: true },
  { id: 4, title: "Lat Pulldown", units: ["reps", "lb"], video: true },
  { id: 5, title: "Dumbbell Curl", units: ["reps", "lb"] },
  { id: 6, title: "Plank", units: ["sec", null] },
  { id: 7, title: "Running", units: ["min", null] },
];

/**
 * Classe « version avec vidéo d'abord » : les exercices qui portent une vidéo
 * de démonstration (`hasVideo`) précèdent ceux qui n'en ont pas, en conservant
 * l'ordre de pertinence (celui que renvoie le SDK) à l'intérieur de chaque
 * groupe — tri STABLE. Sert `searchLibrary` : un même exercice présent en
 * standard (vidéo) ET en custom (pas de vidéo) est proposé dans sa version avec
 * vidéo en premier.
 */
export function rankVideoFirst<T extends { hasVideo?: boolean }>(matches: T[]): T[] {
  const withVideo: T[] = [];
  const without: T[] = [];
  for (const m of matches) (m.hasVideo ? withVideo : without).push(m);
  return [...withVideo, ...without];
}

/** Recherche brouillon : TOUTES les tokens doivent être dans le titre. */
function mockSearchLibrary(query: string, limit: number): ExerciseMatch[] {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const rows = MOCK_LIBRARY.filter((e) => tokens.every((t) => e.title.toLowerCase().includes(t)))
    .slice(0, limit)
    .map((e) => ({ exerciseId: e.id, title: e.title, units: e.units, hasVideo: e.video === true }));
  return rankVideoFirst(rows);
}

/**
 * Séance TEXTE (aucune `exercises`) : un bloc 100 % libre — titre + note
 * (sport · durée · distance · RPE · départ) + la description de l'agent.
 */
function textBlocks(plan: PlanInput): BlockSpec[] {
  const meta: string[] = [];
  if (plan.durationMin != null) meta.push(`${plan.durationMin} min`);
  if (plan.distanceKm != null) meta.push(`${plan.distanceKm} km`);
  if (plan.rpe != null) meta.push(`RPE cible ${plan.rpe}`);
  if (plan.time) meta.push(`départ ${plan.time}`);
  const head = [plan.sportName ?? "", ...meta].filter((t): t is string => t !== "").join(" · ");
  const instruction = [head, plan.description ?? ""].filter((t): t is string => t !== "").join("\n");
  return [{ title: plan.name, type: BLOCK_TYPE_CONDITIONING, instruction, exercises: [] }];
}

/**
 * Séance STRUCTURÉE : les exercices de `plan.exercises` sont groupés par
 * libellé `superset` (même libellé = UN bloc = un superset TH) ; sans
 * libellé, chacun a son bloc. Titre du bloc : `blockTitle`, sinon le
 * libellé de superset, sinon le titre bibliothèque de l'exercice. Le type
 * de bloc est implicite : Hypertrophy (défaut SDK d'un bloc à exercices).
 */
async function structuredBlocks(library: ExerciseLibrary, plan: PlanInput): Promise<BlockSpec[]> {
  const order: string[] = [];
  const groups = new Map<string, PlannedExercise[]>();
  for (const e of plan.exercises ?? []) {
    const key = e.superset?.trim() ? "s:" + e.superset.trim() : "e:" + e.exerciseId!;
    if (!groups.has(key)) {
      groups.set(key, []);
      order.push(key);
    }
    groups.get(key)!.push(e);
  }
  const blocks: BlockSpec[] = [];
  for (const key of order) {
    const exs = groups.get(key)!;
    const label = key.startsWith("s:") ? key.slice(2) : undefined;
    const first = exs[0]!;
    const title = first.blockTitle?.trim() || label || (await exerciseTitle(library, first.exerciseId!));
    const instruction = first.blockInstruction?.trim() || undefined;
    blocks.push({ title, instruction, exercises: exs.map(toExerciseSpec) });
  }
  return blocks;
}

/** Titre bibliothèque d'un exercice (repli lisible si introuvable). */
async function exerciseTitle(library: ExerciseLibrary, id: number): Promise<string> {
  const row = await library.get(id);
  return typeof row?.["title"] === "string" ? row["title"] : `Exercice ${id}`;
}

/**
 * `PlannedExercise` (contrat HALex) → `ExerciseSpec` (SDK) : on n'envoie que
 * ce qui est posé — le SDK diffuse un scalaire sur toutes les séries.
 *
 * Les slots sont POSITIONNELS (comme dans la bibliothèque, cf. `units`) :
 *  - slot PRIMAIRE (`param 1`) : `reps` (formule sucre, unité « reps ») OU
 *   `primary` + `primaryUnit` (temps « sec », distance « m »/« mi »/… —
 *   l'unité est celle de la bibliothèque) — MUTUELLEMENT EXCLUSIFS ;
 *  - slot SECONDAIRE (`param 2`) : `weight` → `secondaryUnit` (défaut « lb »).
 * Le SDK écrit le slot primaire dans `spec.reps` (nom de champ SDK) avec
 * l'unité posée : la validation contre la bibliothèque se fait en aval
 * (`resolveExerciseUnits` / `buildSession` — les unités inconnues ou les
 * ambiguïtés lèvent AVANT écriture).
 */
export function toExerciseSpec(e: PlannedExercise): ExerciseSpec {
  // `exerciseId` garanti par la validation de `planWorkout` (STRUCTURÉE TH).
  const spec: ExerciseSpec = { id: e.exerciseId! };
  if (e.sets != null) spec.sets = e.sets;
  // Slot primaire : `reps` (répétitions) OU `primary` (temps/distance/…) —
  // pas les deux (un seul slot primaire par série).
  if (e.reps != null && e.primary != null) {
    throw new Error("reps et primary sont mutuellement exclusifs (un seul slot primaire) — pour du temps/distance, n'envoyez que primary + primaryUnit.");
  }
  if (e.reps != null) {
    spec.reps = e.reps;
    spec.primaryUnit = "reps";
  } else if (e.primary != null) {
    if (!e.primaryUnit || e.primaryUnit.trim() === "") {
      throw new Error("primary est posé sans primaryUnit — l'unité du slot primaire est requise (ex. « sec », cf. `units` de halex_search_exercises).");
    }
    spec.reps = e.primary;
    spec.primaryUnit = e.primaryUnit;
  }
  if (e.weight != null) {
    spec.weight = e.weight;
    spec.secondaryUnit = e.weightUnit ?? "lb";
  }
  if (e.rpe != null) spec.rpe = e.rpe;
  if (e.instruction?.trim()) spec.instr = e.instruction;
  return spec;
}

/**
 * Note de séance (STRUCTURÉE) : la description de l'agent, précédée du
 * récapitulatif (départ · durée) si l'agent n'en donne pas.
 */
function sessionInstruction(plan: PlanInput): string | undefined {
  const meta: string[] = [];
  if (plan.time) meta.push(`départ ${plan.time}`);
  if (plan.durationMin != null) meta.push(`${plan.durationMin} min`);
  const head = meta.join(" · ");
  const parts = [head, plan.description ?? ""].filter((t): t is string => t !== "");
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Un client SDK par (e-mail, mot de passe) : le SDK met la session en cache
 * pour la vie du client et se re-authentifie une fois sur 401/403 — on
 * n'épase pas le mot de passe à chaque appel. La clé du cache est un hash
 * (jamais le secret lui-même).
 */
const clients = new Map<string, TrainHeroicClient>();

function clientFor(creds: ThCreds): TrainHeroicClient {
  const key = createHash("sha256").update(`${creds.email}:${creds.password}`).digest("hex");
  let client = clients.get(key);
  if (!client) {
    client = new TrainHeroicClient(creds.email, creds.password);
    clients.set(key, client);
  }
  return client;
}

/**
 * Séances d'un compte, en forme native du SDK (`presentAthleteWorkouts` —
 * copie prescrite + copie enregistrée fondues en une vue) :
 *  - compte de roster d'un coach → vue coach (`/3.0/coach/athlete/…`) ;
 *  - 4xx (« pas au roster » / compte personnel) → repli historique propre ;
 *  - 5xx → erreur remontée (jamais de mélange de comptes).
 */
async function readRealWorkouts(
  creds: ThCreds,
  account: PlatformAccountRef,
  window: { startDate: string; endDate: string },
): Promise<AthleteWorkoutView[]> {
  const client = clientFor(creds);
  let raw: ProgramWorkout[];
  try {
    raw = await fetchCoachAthleteWorkouts(client, Number(account.externalId), window.startDate, window.endDate);
  } catch (e) {
    const status = e instanceof TrainHeroicHttpError ? e.status : 0;
    if (status > 0 && status >= 500) throw e;
    raw = await fetchAthleteWorkouts(client, window.startDate, window.endDate);
  }
  return presentAthleteWorkouts(raw);
}

/**
 * Vue SDK → séance brute normalisée (Zone 1). Le texte libre de l'athlète
 * (notes de séance + notes par exercice) ne passe QUE par `comments`
 * (sensible, masqué par défaut) — le `detail` n'emporte que du structurel
 * et des notes COACH (`instruction`).
 */
function toRawWorkout(v: AthleteWorkoutView, rawName: string): RawWorkout {
  const exerciseCount = v.blocks.reduce((n, b) => n + b.exercises.length, 0);
  const mainLift = v.blocks[0]?.exercises[0]?.title ?? null;
  const texts: string[] = [];
  if (v.notes) texts.push(v.notes);
  for (const b of v.blocks) {
    for (const e of b.exercises) {
      if (e.notes) texts.push(`${e.title} : ${e.notes}`);
    }
  }
  return {
    externalWorkoutId: v.id != null ? String(v.id) : `th-${v.date}-${v.title}`,
    date: v.date,
    title: v.title,
    summary: {
      type: "strength",
      main_lift: mainLift,
      duration_min: null,
      exercise_count: exerciseCount,
    },
    detail:
      v.blocks.length > 0
        ? {
            blocks: v.blocks.map((b) => ({
              title: b.title,
              instruction: b.instruction,
              is_test: b.isTest,
              exercises: b.exercises.map((e) => ({
                id: e.exerciseId,
                title: e.title,
                instruction: e.instruction,
                units: e.units,
                prescribed: e.prescribed,
                performed: e.performed,
              })),
            })),
          }
        : null,
    durationMin: null,
    ...(texts.length > 0 ? { comments: texts.join("\n") } : {}),
    rawAthleteLabel: rawName,
  };
}

/**
 * DRY-RUN : description lisible de ce qui **serait** créé — jamais d'id
 * externe, uniquement le récapitulatif de la demande. Symétrique mock/réel
 * (la preview porte le même contenu dans les deux branches).
 */
function thPlanPreview(plan: PlanInput, structured: boolean): string {
  const base = `Séance « ${plan.name} » — calendrier TrainHeroic de l'athlète, ${plan.date}`;
  if (!structured) {
    const note = plan.description?.trim() ? `note : « ${plan.description.trim()} »` : "sans note";
    return `${base} — bloc TEXTE (${note}).`;
  }
  const n = (plan.exercises ?? []).length;
  return `${base} — STRUCTURÉE, ${n} exercice(s), unités validées contre la bibliothèque.`;
}

export const trainHeroicConnector: PlatformConnector = {
  id: "trainheroic",
  label: "TrainHeroic",
  fieldManifest: thManifest,
  authSchema: [
    { name: "email", label: "E-mail", type: "text", required: true },
    { name: "password", label: "Mot de passe", type: "password", required: true },
  ],
  isMockConnection: () => isMockBase(),

  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return [
        { externalId: "th-mock-1", externalName: "Lèveurs (démo)" },
        { externalId: "th-mock-2", externalName: "Athlète TH (démo 2)" },
      ];
    }
    const client = clientFor(creds);
    // Compte coach : le roster (/v5/athletes) — les comptes à lier.
    try {
      const roster = await fetchCoachRoster(client);
      if (roster.length > 0) {
        return roster.map((a) => ({
          externalId: String(a.id),
          externalName: a.name ?? `Athlète ${a.id}`,
        }));
      }
    } catch {
      // Pas un compte coach (ou dérive API) → repli personnel ci-dessous.
    }
    // Compte personnel : l'utilisateur lui-même.
    const res = await client.request<{
      id: number | string;
      firstName?: string;
      lastName?: string;
      username?: string;
    }>("GET", "/user/simple");
    const me = res.data;
    const name =
      [me.firstName, me.lastName].filter(Boolean).join(" ").trim() ||
      me.username ||
      `Compte ${String(me.id)}`;
    return [{ externalId: String(me.id), externalName: name }];
  },

  async fetchWorkouts(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Fausse API : état brouillon partagé (les ajouts d'Hermes y figurent).
      return readWorkouts("trainheroic", account.externalId, "strength", window);
    }
    const views = await readRealWorkouts(creds, account, window);
    return views.map((v) => toRawWorkout(v, account.externalName));
  },

  async fetchMetrics(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawMetric[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return readMetrics("trainheroic", account.externalId, "strength", window);
    }
    // Réel : le RPE par séance est la seule métrique canonique avec un
    // équivalent quotidien dans l'API TH. Pas de flux quotidien
    // `free_text` (le texte libre vit dans les notes de séance →
    // `workouts.comments`) ni de `body_weight` (pas de flux poids vérifié)
    // : ces clés ne sont pas produites sur le chemin réel.
    const views = await readRealWorkouts(creds, account, window);
    return views
      .filter((v) => v.rpe != null)
      .map((v) => ({
        date: v.date,
        values: { rpe: v.rpe, body_weight: null, free_text: null },
      }));
  },

  async searchLibrary(
    credsRaw: Record<string, string>,
    query: string,
    limit: number,
  ): Promise<ExerciseMatch[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Brouillon : petite bibliothèque déterministe (zéro réseau).
      return mockSearchLibrary(query, limit);
    }
    // Réel : la bibliothèque du compte (y compris les exercices ajoutés par
    // le coach). Recherche floue, classée — l'agent « fait le lien »
    // nom → exerciseId avant la planification structurée.
    const client = clientFor(creds);
    const library = new ExerciseLibrary(client);
    const matches = await library.search(query, limit);
    // `search()` ne projette pas `video_url` : on la reprend ligne à ligne via
    // `get(id)` (cache mémoire, aucun réseau — la bibliothèque est déjà chargée
    // par `search`) pour poser `hasVideo`, puis on classe « version avec vidéo
    // d'abord » (tri stable : à titre égal, la version avec vidéo précède).
    const enriched: ExerciseMatch[] = [];
    for (const m of matches) {
      const full = await library.get(m.id);
      const videoUrl = full?.["video_url"];
      enriched.push({
        exerciseId: m.id,
        title: m.title,
        units: m.units,
        hasVideo: typeof videoUrl === "string" ? videoUrl.length > 0 : Boolean(videoUrl),
      });
    }
    return rankVideoFirst(enriched);
  },

  async planWorkout(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult> {
    const creds = credsSchema.parse(credsRaw);
    const structured = (plan.exercises ?? []).length > 0;
    // STRUCTURÉE TH : chaque exercice doit porter l'`exerciseId` (résolu par
    // halex_search_exercises) — refus lisible AVANT écriture (dry-run, brouillon
    // ou réel).
    if (structured) {
      const exs = plan.exercises ?? [];
      for (let i = 0; i < exs.length; i++) {
        if (exs[i]!.exerciseId == null) {
          return {
            ok: false,
            dryRun: plan.dryRun,
            date: plan.date,
            name: plan.name,
            message: `TrainHeroic : exercice n°${i + 1} sans « exerciseId » (résolu par halex_search_exercises).`,
          };
        }
      }
    }
    if (isMockBase()) {
      if (plan.dryRun) {
        // DRY-RUN brouillon : rien n'est écrit dans l'état partagé (la
        // preview est la même que sur l'API réelle).
        return {
          ok: true,
          dryRun: true,
          date: plan.date,
          name: plan.name,
          message: `Dry-run TrainHeroic : validation OK, rien d'écrit.`,
          preview: thPlanPreview(plan, structured),
        };
      }
      // Écriture brouillon : la séance entre dans l'état partagé — visible
      // à la lecture LIVE suivante (la fausse API est modifiable).
      const w = mockPlannedWorkout({ source: "trainheroic", account: account.externalId, plan });
      addWorkout("trainheroic", account.externalId, "strength", w);
      return {
        ok: true,
        externalEventId: w.externalWorkoutId,
        date: plan.date,
        name: plan.name,
        message: `Séance ajoutée au brouillon TrainHeroic pour le ${plan.date} (visible à la lecture LIVE suivante).`,
      };
    }
    // Écriture réelle / DRY-RUN : le calendrier « coach-writable » de
    // l'athlète lié — la même écriture que l'app web TrainHeroic (« My
    // Athletes → calendrier ») : createWorkoutForDay → blocs → publish.
    // Le compte lié doit être un athlète du ROSTER du compte coach (un
    // compte personnel n'a pas de calendrier résolvable — 4xx).
    // Deux formes, même `buildSession` :
    //   - TEXTE (pas d'`exercises`) : un bloc 100 % libre (titre + note).
    //   - STRUCTURÉE (`exercises`) : blocs d'exercices de la BIBLIOTHÈQUE
    //     (séries/reps/poids/RPE/supersets) — `buildSession` valide les
    //     unités contre la bibliothèque AVANT d'écrire (échec = rien
    //     écrit, brouillon abandonné).
    // DRY-RUN (`plan.dryRun`) : valide SANS rien écrire (pas de `buildSession`).
    const client = clientFor(creds);
    const library = new ExerciseLibrary(client);
    try {
      const athleteId = Number(account.externalId);
      // Le dry-run confirme aussi la CIBLE : l'athlète est-il dans le
      // roster du compte coach (programme résolvable) ?
      const programId = await resolveBuildProgramId(client, { athleteId, date: plan.date });
      const blocks = structured ? await structuredBlocks(library, plan) : textBlocks(plan);
      if (plan.dryRun) {
        // DRY-RUN : valide SANS rien écrire. STRUCTURÉE : `resolveExerciseUnits`
        // valide les unités contre la bibliothèque (lève AVANT d'écrire si
        // invalide) et renvoie les advisories ; TEXTE : rien à valider.
        const advisories = structured
          ? (await resolveExerciseUnits(blocks, library)).advisories
          : undefined;
        return {
          ok: true,
          dryRun: true,
          date: plan.date,
          name: plan.name,
          message: `Dry-run TrainHeroic : validation OK, rien d'écrit.`,
          preview: thPlanPreview(plan, structured),
          advisories,
        };
      }
      const res = await buildSession(client, {
        programId,
        blocks,
        // STRUCTURÉE : la vraie bibliothèque valide chaque slot posé
        // (TEXTE : aucun exercice à valider → index vide).
        index: structured ? library : { currentDefaultsMany: async () => new Map() },
        date: parseWorkoutDate(plan.date),
        publish: true,
        // STRUCTURÉE : la description de l'agent en note de séance (le
        // bloc TEXTE porte déjà son instruction dedans).
        instruction: structured ? sessionInstruction(plan) : undefined,
      });
      return {
        ok: true,
        externalEventId: String(res.workoutId),
        date: plan.date,
        name: plan.name,
        message: structured
          ? `Séance STRUCTURÉE publiée dans le calendrier TrainHeroic de l'athlète pour le ${plan.date} (${blocks.length} bloc(s), ${plan.exercises!.length} exercice(s)).`
          : `Séance publiée dans le calendrier TrainHeroic de l'athlète pour le ${plan.date}.`,
      };
    } catch (e) {
      // Échec (écriture OU dry-run) : le SDK a déjà abandonné le brouillon
      // partiel (discardFailedDraft) — motif lisible, jamais d'identifiant.
      // Le suffixe « compte coach / roster » ne s'applique qu'aux échecs HTTP
      // (résolution de calendrier) : les échecs de VALIDATION (unités, reps/
      // primary) sont portés par le message lui-même.
      const status = e instanceof TrainHeroicHttpError ? e.status : 0;
      const detail = e instanceof Error ? e.message : "Erreur inattendue.";
      return {
        ok: false,
        dryRun: plan.dryRun,
        date: plan.date,
        name: plan.name,
        message:
          (plan.dryRun ? "Dry-run TrainHeroic refusé" : "Écriture TrainHeroic réelle refusée") +
          `${status > 0 ? ` (HTTP ${status})` : ""} : ${detail}` +
          (status > 0
            ? " — le compte lié doit être un compte coach dont l'athlète est dans le roster."
            : ""),
      };
    }
  },

  async history(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    query: HistoryQuery,
  ): Promise<unknown> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Brouillon : historique DÉTERMINISTE (zéro réseau) — miroir des trois
      // kinds pour la lecture (`halex_get_training_history`).
      return mockHistory(account.externalId, query);
    }
    const client = clientFor(creds);
    const athleteId = Number(account.externalId);
    switch (query.kind) {
      case "exercise": {
        // L'historique d'UN exercice : ses PRs + toutes ses occurrences.
        // `ExerciseHistoryDetail` ne porte pas de `title` : on le résout
        // dans la liste d'exercices de l'athlète (le lecteur façonne).
        const [detail, list] = await Promise.all([
          fetchExerciseHistoryDetail(client, query.exerciseId, athleteId),
          fetchExerciseHistoryList(client),
        ]);
        const title =
          list.find((e) => Number(e.id) === query.exerciseId)?.title ?? `Exercice ${query.exerciseId}`;
        return { title, detail };
      }
      case "records":
        return Promise.all([fetchWorkingMaxes(client), fetchAthleteMainLiftPRs(client, athleteId)]).then(
          ([workingMaxes, mainLift]) => ({ workingMaxes, mainLift }),
        );
      case "analytics":
        // Rapport PAR ATHLÈTE : scoping `userIds` de l'athlète lié.
        // `exerciseId` requis par `lift-1rm-history` / `working-max-history`.
        return queryAnalytics(client, {
          metric: query.metric as AnalyticsMetric,
          userIds: [athleteId],
          ...(query.date ? { date: query.date } : {}),
          ...(query.dateStart ? { dateStart: query.dateStart } : {}),
          ...(query.dateEnd ? { dateEnd: query.dateEnd } : {}),
          ...(query.exerciseId != null ? { exerciseId: query.exerciseId } : {}),
        });
    }
  },
};

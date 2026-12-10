import { createHash } from "node:crypto";
import { z } from "zod";
import {
  TrainHeroicClient,
  TrainHeroicHttpError,
  fetchAthleteWorkouts,
  fetchCoachAthleteWorkouts,
  fetchCoachRoster,
  loginTrainHeroic,
  presentAthleteWorkouts,
  type AthleteWorkoutView,
  type ProgramWorkout,
} from "@trainheroic-unofficial/js";
import type { FieldManifestEntry, PlatformAccountRef, PlatformConnector } from "../contract.js";
import type { PlanInput, PlanResult, RawMetric, RawWorkout } from "../contract.js";
import { mockPlannedWorkout } from "../mock.js";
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

export const trainHeroicConnector: PlatformConnector = {
  id: "trainheroic",
  label: "TrainHeroic",
  fieldManifest: thManifest,
  authSchema: [
    { name: "email", label: "E-mail", type: "text", required: true },
    { name: "password", label: "Mot de passe", type: "password", required: true },
  ],
  isMockConnection: () => isMockBase(),

  async testConnection(credsRaw: Record<string, string>): Promise<void> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) return;
    const session = await loginTrainHeroic(creds.email, creds.password);
    if (!session) {
      throw new Error("TrainHeroic a refusé la connexion (e-mail / mot de passe).");
    }
  },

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

  async planWorkout(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Écriture brouillon : la séance entre dans l'état partagé — visible
      // à la synchronisation suivante (la fausse API est modifiable).
      const w = mockPlannedWorkout({ source: "trainheroic", account: account.externalId, plan });
      addWorkout("trainheroic", account.externalId, "strength", w);
      return {
        ok: true,
        externalEventId: w.externalWorkoutId,
        date: plan.date,
        name: plan.name,
        message: `Séance ajoutée au brouillon TrainHeroic pour le ${plan.date} (visible après synchronisation).`,
      };
    }
    // Le SDK sait écrire (calendriers), mais la planification HALex n'est
    // pas encore câblée sur la source réelle : brouillon uniquement.
    return {
      ok: false,
      date: plan.date,
      name: plan.name,
      message:
        "Planification TrainHeroic : pas encore câblée sur la source réelle (SDK) — disponible en mode brouillon.",
    };
  },
};

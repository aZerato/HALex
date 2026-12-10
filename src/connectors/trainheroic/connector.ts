import { z } from "zod";
import type { FieldManifestEntry, PlatformConnector, PlatformAccountRef } from "../contract.js";
import type { PlanInput, PlanResult, RawMetric, RawWorkout } from "../contract.js";
import { mockPlannedWorkout } from "../mock.js";
import { addWorkout, readMetrics, readWorkouts } from "../mock-state.js";
import { isMockSource } from "../../config-loader.js";

/**
 * Connecteur TrainHeroic.
 *
 * Auth : client credentials OAuth2 (`client_id` + `client_secret`), ou clé API
 * directe. En brouillon (clé `HALEX_MOCK_TRAINHEROIC` ou `base_url`
 * `mock://…`) : fausse API en mémoire — état gérable (les écritures d'agent
 * y sont appliquées), éphémère (perdu au redémarrage), zéro réseau.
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
  client_id: string;
  client_secret: string;
  base_url?: string;
}

const credsSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  // Le formulaire UI envoie "" pour un champ laissé vide : accepté puis
  // normalisé vers l'URL de référence (voir effectiveBase).
  base_url: z.union([z.string().min(1), z.literal("")]).optional(),
});

const DEFAULT_BASE = "https://api.trainheroic.com";

/** `base_url` effective : celle saisie (non vide), sinon l'URL de référence. */
function effectiveBase(creds: ThCreds): string {
  const b = (creds.base_url ?? "").replace(/\/+$/, "");
  return b.length > 0 ? b : DEFAULT_BASE;
}

function isMockBase(base: string): boolean {
  return isMockSource("trainheroic") || base.startsWith("mock://");
}

export const trainHeroicConnector: PlatformConnector = {
  id: "trainheroic",
  label: "TrainHeroic",
  fieldManifest: thManifest,
  authSchema: [
    { name: "client_id", label: "Client ID", type: "apiKey", required: true },
    { name: "client_secret", label: "Client Secret", type: "password", required: true },
    { name: "base_url", label: "URL de l'API", type: "text", required: false },
  ],
  isMockConnection: (credsRaw: Record<string, string>) => isMockBase(effectiveBase(credsSchema.parse(credsRaw))),

  async testConnection(credsRaw: Record<string, string>): Promise<void> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(effectiveBase(creds))) return;
    const res = await fetch(`${effectiveBase(creds)}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: creds.client_id,
        client_secret: creds.client_secret,
        grant_type: "client_credentials",
        scope: "workouts:read athletes:read",
      }),
    });
    if (!res.ok) throw new Error(`TrainHeroic a répondu ${res.status} sur /oauth/token`);
  },

  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(effectiveBase(creds))) {
      return [
        { externalId: "th-mock-1", externalName: "Lèveurs (démo)" },
        { externalId: "th-mock-2", externalName: "Athlète TH (démo 2)" },
      ];
    }
    const token = await obtainToken(creds);
    const res = await fetch(`${effectiveBase(creds)}/api/athletes`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`TrainHeroic a répondu ${res.status} sur /athletes`);
    const data = (await res.json()) as { user_id: string; name: string }[];
    return data.map((a) => ({ externalId: String(a.user_id), externalName: a.name }));
  },

  async fetchWorkouts(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(effectiveBase(creds))) {
      // Fausse API : état brouillon partagé (les ajouts d'Hermes y figurent).
      return readWorkouts("trainheroic", account.externalId, "strength", window);
    }
    const token = await obtainToken(creds);
    const url =
      `${effectiveBase(creds)}/api/athletes/${encodeURIComponent(account.externalId)}/workouts` +
      `?start=${window.startDate}&end=${window.endDate}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`TrainHeroic a répondu ${res.status} sur /workouts`);
    const rows = (await res.json()) as ThWorkoutRow[];
    return rows.map((r) => ({
      externalWorkoutId: r.workout_id,
      date: r.date,
      title: r.title,
      summary: { type: "strength", exercises: r.exercise_count, duration_min: r.duration_min },
      detail: r.exercises ? { exercises: r.exercises } : null,
      durationMin: r.duration_min ?? null,
      rawAthleteLabel: r.athlete_label,
    }));
  },

  async fetchMetrics(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawMetric[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(effectiveBase(creds))) {
      return readMetrics("trainheroic", account.externalId, "strength", window);
    }
    const token = await obtainToken(creds);
    const url =
      `${effectiveBase(creds)}/api/athletes/${encodeURIComponent(account.externalId)}/metrics` +
      `?start=${window.startDate}&end=${window.endDate}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) throw new Error(`TrainHeroic a répondu ${res.status} sur /metrics`);
    const rows = (await res.json()) as ThMetricRow[];
    return rows.map((r) => ({
      date: r.date,
      values: {
        rpe: r.rpe ?? null,
        body_weight: r.body_weight ?? null,
        free_text: r.notes ?? null,
      },
    }));
  },

  async planWorkout(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(effectiveBase(creds))) {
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
    // L'API publique de TrainHeroic est en lecture seule : la planification
    // n'est pas disponible hors mode brouillon.
    return {
      ok: false,
      date: plan.date,
      name: plan.name,
      message:
        "TrainHeroic ne propose pas d'écriture publique : la planification n'est pas disponible pour cette source.",
    };
  },
};

interface ThWorkoutRow {
  workout_id: string;
  date: string;
  title: string;
  exercise_count: number;
  duration_min: number;
  exercises?: Record<string, unknown>[];
  athlete_label?: string;
}

interface ThMetricRow {
  date: string;
  rpe?: number;
  body_weight?: number;
  notes?: string;
}

interface TokenCache {
  token: string;
  expiresAt: number;
}

let tokenCache: TokenCache | null = null;

async function obtainToken(creds: ThCreds): Promise<string> {
  if (tokenCache && tokenCache.expiresAt > Date.now() + 5000) return tokenCache.token;
  const res = await fetch(`${effectiveBase(creds)}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_id: creds.client_id,
      client_secret: creds.client_secret,
      grant_type: "client_credentials",
      scope: "workouts:read athletes:read",
    }),
  });
  if (!res.ok) throw new Error(`TrainHeroic a répondu ${res.status} sur /oauth/token`);
  const data = (await res.json()) as { access_token: string; expires_in: number };
  tokenCache = { token: data.access_token, expiresAt: Date.now() + data.expires_in * 1000 };
  return data.access_token;
}



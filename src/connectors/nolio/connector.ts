import { z } from "zod";
import type { FieldManifestEntry, RawMetric, RawWorkout } from "../contract.js";
import type { PlatformConnector, PlatformAccountRef } from "../contract.js";
import { mockWorkouts, mockMetrics } from "../mock.js";
import { isMockMode } from "../../config-loader.js";

/**
 * Connecteur Nolio.
 *
 * Auth : clé API (`api_key`) + URL de base. En mode `mock://` (développement
 * local sans compte réel), aucune requête réseau n'est émise : des fixtures
 * déterministes sont produites à partir de l'identifiant du compte.
 */

const nolioManifest: FieldManifestEntry[] = [
  {
    key: "workouts.summary",
    label: "Résumé de séance (distance / allures / durée)",
    category: "workouts",
    classification: "standard",
  },
  {
    key: "workouts.detail",
    label: "Détail de séance (blocs / séries)",
    category: "workouts",
    classification: "standard",
  },
  {
    key: "workouts.comments",
    label: "Commentaires libres de l'athlète",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote:
      "Texte libre pouvant contenir des informations de santé ou d'identité (Loi 25).",
  },
  {
    key: "metrics.hrv_rmssd",
    label: "Variabilité FC (HRV RMSSD)",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Biométrie de récupération — donnée de santé (Loi 25).",
  },
  {
    key: "metrics.resting_hr",
    label: "FC au repos",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé (Loi 25).",
  },
  {
    key: "metrics.sleep_quality",
    label: "Qualité de sommeil",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé (Loi 25).",
  },
  {
    key: "metrics.fatigue",
    label: "Fatigue générale",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé (Loi 25).",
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
    riskNote: "Donnée physiologique — donnée de santé (Loi 25).",
  },
];

const credsSchema = z.object({
  api_key: z.string().min(1),
  base_url: z.string().min(1).default("https://api.nolio.co"),
});

function isMockBase(base: string): boolean {
  return isMockMode() || base.startsWith("mock://");
}

export const nolioConnector: PlatformConnector = {
  id: "nolio",
  label: "Nolio",
  fieldManifest: nolioManifest,
  authSchema: [
    { name: "api_key", label: "Clé API", type: "apiKey", required: true },
    { name: "base_url", label: "URL de l'API", type: "text", required: false },
  ],

  async testConnection(credsRaw: Record<string, string>): Promise<void> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(creds.base_url)) return;
    const res = await fetch(`${creds.base_url}/api/v1/ping`, {
      headers: { Authorization: `Bearer ${creds.api_key}` },
    });
    if (!res.ok) throw new Error(`Nolio a répondu ${res.status}`);
  },

  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(creds.base_url)) {
      return [
        { externalId: "nolio-mock-1", externalName: "Athlète Nolio (démo)" },
        { externalId: "nolio-mock-2", externalName: "Athlète Nolio (démo 2)" },
      ];
    }
    const res = await fetch(`${creds.base_url}/api/v1/athletes`, {
      headers: { Authorization: `Bearer ${creds.api_key}` },
    });
    if (!res.ok) throw new Error(`Nolio a répondu ${res.status} sur /athletes`);
    const data = (await res.json()) as { id: string; name: string }[];
    return data.map((a) => ({ externalId: String(a.id), externalName: a.name }));
  },

  async fetchWorkouts(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase(creds.base_url)) {
      return mockWorkouts({
        source: "nolio",
        account: account.externalId,
        window,
        profile: "endurance",
      });
    }
    const url =
      `${creds.base_url}/api/v1/athletes/${encodeURIComponent(account.externalId)}/workouts` +
      `?start=${window.startDate}&end=${window.endDate}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${creds.api_key}` },
    });
    if (!res.ok) throw new Error(`Nolio a répondu ${res.status} sur /workouts`);
    const rows = (await res.json()) as NolioWorkoutRow[];
    return rows.map((r) => ({
      externalWorkoutId: r.id,
      date: r.date,
      title: r.title,
      summary: { type: "run", distance_km: r.distance_km, duration_min: r.duration_min, pace: r.pace },
      detail: r.blocks ? { blocks: r.blocks } : null,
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
    if (isMockBase(creds.base_url)) {
      return mockMetrics({
        source: "nolio",
        account: account.externalId,
        window,
      });
    }
    const url =
      `${creds.base_url}/api/v1/athletes/${encodeURIComponent(account.externalId)}/metrics` +
      `?start=${window.startDate}&end=${window.endDate}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${creds.api_key}` },
    });
    if (!res.ok) throw new Error(`Nolio a répondu ${res.status} sur /metrics`);
    const rows = (await res.json()) as NolioMetricRow[];
    return rows.map((r) => ({
      date: r.date,
      values: {
        hrv_rmssd: r.hrv_rmssd ?? null,
        resting_hr: r.resting_hr ?? null,
        sleep_quality: r.sleep_quality ?? null,
        fatigue: r.fatigue ?? null,
        rpe: r.rpe ?? null,
        body_weight: r.body_weight ?? null,
        free_text: r.free_text ?? null,
      },
    }));
  },
};

interface NolioWorkoutRow {
  id: string;
  date: string;
  title: string;
  distance_km: number;
  duration_min: number;
  pace: string;
  blocks?: Record<string, unknown>[];
  athlete_label?: string;
}

interface NolioMetricRow {
  date: string;
  hrv_rmssd?: number;
  resting_hr?: number;
  sleep_quality?: number;
  fatigue?: number;
  rpe?: number;
  body_weight?: number;
  free_text?: string;
}

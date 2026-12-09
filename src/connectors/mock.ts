/**
 * Fixtures déterministes pour le mode brouillon (développement sans compte réel).
 *
 * La graine = hash FNV-1a de l'identifiant du compte : mêmes inputs, mêmes
 * données — indispensable aux tests et au démo local.
 */

import type { PlanInput, PlanResult, RawMetric, RawWorkout } from "./contract.js";

function hashSeed(input: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  h = h >>> 0;
  return h;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((a ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(arr: T[], rand: () => number): T {
  return arr[Math.floor(rand() * arr.length)] as T;
}

function isoAddDays(iso: string, days: number): string {
  const d = new Date(iso + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

export interface MockWindow {
  source: string;
  account: string;
  window: { startDate: string; endDate: string };
  profile?: "endurance" | "strength";
}

const STRENGTH_TITLES = [
  "Squats & gainage",
  "Presse / tire / rowing",
  "Renfo bas du corps",
  "Renfo haut du corps",
  "Full body",
  "Renfo + sauts",
];

export function mockWorkouts(opts: MockWindow & { profile: "endurance" | "strength" }): RawWorkout[] {
  const { source, account, window, profile } = opts;
  const rand = mulberry32(hashSeed(source + ":" + account + ":" + window.startDate + ":" + window.endDate));
  const out: RawWorkout[] = [];
  const start = Date.parse(window.startDate + "T00:00:00Z") / 86400000;
  const end = Date.parse(window.endDate + "T00:00:00Z") / 86400000;
  const span = Math.min(Math.floor(end - start), 90);

  for (let day = 0; day <= span; day += 2 + Math.floor(rand() * 2)) {
    const date = isoAddDays(window.startDate, day);
    if (profile === "endurance") {
      const distance = Math.round((6 + rand() * 12) * 10) / 10;
      const paceSec = 280 + Math.floor(rand() * 60);
      const title =
        rand() > 0.5
          ? `Sortie ${Math.round(distance)} km endurance`
          : `Intervalle ${Math.round(distance)} km`;
      out.push({
        externalWorkoutId: `nolio-${day}-${source}`,
        date,
        title,
        summary: {
          type: "run",
          distance_km: distance,
          pace: `${Math.floor(paceSec / 60)}'${String(paceSec % 60).padStart(2, "0")}/km`,
        },
        detail: { blocks: [{ exercise: "course", km: distance, reps: 1, sets: 1, weight: 0 }] },
        durationMin: Math.round(distance * (paceSec / 60)),
        ...(rand() > 0.6
          ? { comments: "Jambes lourdes sur le dernier bloc, petite tension tibia gauche à froid." }
          : {}),
        rawAthleteLabel: "Athlète Nolio (brut — non exposable)",
      });
    } else {
      const title = pick(STRENGTH_TITLES, rand);
      const sets = 3 + Math.floor(rand() * 3);
      const weight = 40 + Math.floor(rand() * 90);
      out.push({
        externalWorkoutId: `th-${day}-${source}`,
        date,
        title,
        summary: { type: "strength", main_lift: title, duration_min: 45 + Math.floor(rand() * 30) },
        detail: { sets },
        durationMin: 45 + Math.floor(rand() * 30),
        ...(rand() > 0.7
          ? { comments: "Sous le bar, sensations correctes malgré la nuit courte." }
          : {}),
      });
    }
  }
  return out;
}

export function mockMetrics(opts: MockWindow): RawMetric[] {
  const { source, account, window } = opts;
  const rand = mulberry32(hashSeed("m:" + source + ":" + account));
  const out: RawMetric[] = [];
  const start = Date.parse(window.startDate + "T00:00:00Z") / 86400000;
  const end = Date.parse(window.endDate + "T00:00:00Z") / 86400000;
  const span = Math.min(Math.floor(end - start), 90);
  const comments = [
    "Nuit correcte, prêt à travailler.",
    "Un peu raide au réveil, à surveiller.",
    "Très bon réveil, énergie au-dessus de la moyenne.",
  ];
  for (let day = 0; day <= span; day++) {
    const date = isoAddDays(window.startDate, day);
    if (rand() > 0.25) {
      out.push({
        date,
        values: {
          hrv_rmssd: Math.round(45 + rand() * 40),
          resting_hr: Math.round(52 + rand() * 14),
          sleep_quality: Math.round(2 + rand() * 3),
          fatigue: Math.round(1 + rand() * 4),
          rpe: null,
          body_weight: Math.round((68 + Math.sin(day / 9) * 2 + rand()) * 10) / 10,
          free_text: pick(comments, rand),
        },
      });
    }
  }
  return out;
}

export interface MockPlanWindow {
  source: string;
  account: string;
  plan: PlanInput;
}

/** Planification simulée : déterministe (id dérivé de la graine). */
export function mockPlan(opts: MockPlanWindow): PlanResult {
  const { source, account, plan } = opts;
  const seed = hashSeed("plan:" + source + ":" + account + ":" + plan.date + ":" + plan.name + ":" + plan.sportName);
  const rand = mulberry32(seed);
  const suffix = Math.floor(rand() * 9000 + 1000);
  return {
    ok: true,
    externalEventId: `${source}-plan-${suffix}`,
    date: plan.date,
    name: plan.name,
    message: `Séance planifiée (${source}) pour le ${plan.date}.`,
  };
}

export interface MockPassthroughWindow {
  source: string;
  /** Id externe du compte ciblé (celui imposé par le gateway). */
  account: string;
  req: { method: string; path: string; params?: Record<string, string>; body?: unknown };
}

/**
 * Passthrough simulé : réponse déterministe SANS aléa, avec un échantillon
 * de PII/GPS/secret + la référence d'athlète du compte imposé — elle prouve
 * (E2E) que l'épureur masque tout avant Zone 2.
 */
export function mockPassthrough(opts: MockPassthroughWindow): {
  status: number;
  data: unknown;
  meta?: { metricKeyById?: Record<string, string | null> };
} {
  return {
    status: 200,
    data: {
      mock: true,
      source: opts.source,
      method: opts.req.method,
      path: opts.req.path,
      echo_body: opts.req.body ?? null,
      sample: {
        profile: {
          first_name: "Prénom Démo",
          last_name: "Nom Démo",
          email: "demo@nolio.mock",
          date_of_birth: "1990-01-01",
          phone: "01 23 45 67 89",
          token: "nolio_sk_ne_jamais_expose",
        },
        athletes: [{ id: opts.account, name: "Athlète lié (brut)", email: "athlete@nolio.mock" }],
        workout: {
          name: "Intervalle 3 × 8 min",
          sport: "spt_mock",
          duration: { value: 3600, unit: "s" },
        },
        track: {
          coordinates: [
            [45.18, 5.72],
            [45.19, 5.73],
          ],
          distance: { value: 10, unit: "km" },
        },
        metrics_values: [
          { item: "mti_mock_hrv", value: 52, date_start: "2026-12-01" },
          { item: "mti_mock_rpe", value: 6, date_start: "2026-12-01" },
        ],
      },
    },
    meta: { metricKeyById: { mti_mock_hrv: "hrv_rmssd", mti_mock_rpe: "rpe" } },
  };
}

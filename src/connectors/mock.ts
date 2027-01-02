/**
 * Fixtures déterministes pour le mode brouillon (développement sans compte réel).
 *
 * La graine = hash FNV-1a de l'identifiant du compte : mêmes inputs, mêmes
 * données — indispensable aux tests et au démo local.
 */

import type { ClientFeedbackEntry, ExercisePerformanceLog, HistoryQuery, PlanInput, RawMetric, RawWorkout } from "./contract.js";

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
  profile?: "endurance" | "strength" | "garmin";
}

const STRENGTH_TITLES = [
  "Squats & gainage",
  "Presse / tire / rowing",
  "Renfo bas du corps",
  "Renfo haut du corps",
  "Full body",
  "Renfo + sauts",
];

/**
 * Bibliothèque d'exercices du brouillon TH : ids NUMÉRIQUES stables, comme
 * `ExerciseRow.id` dans `trainheroic-unofficial` (l'exercice est une RÉFÉ-
 * RENCE bibliothèque, pas du texte libre).
 */
const TH_LIB: { id: number; title: string }[] = [
  { id: 55, title: "Développé couché" },
  { id: 121, title: "Soulevé de terre" },
  { id: 204, title: "Squat" },
  { id: 317, title: "Tractions" },
  { id: 388, title: "Gainage planche" },
  { id: 412, title: "Rowing" },
  { id: 455, title: "Planche latérale" },
];

/** Commentaires libres d'athlète (Nolio) — sensibles, masqués par défaut. */
const NOLIO_COMMENTS = [
  "Jambes lourdes sur le dernier tiers, petit coup de fatigue vers la fin.",
  "Très bon réveil, jambes vives — prêt pour la semaine de charge.",
  "Un peu de tension au tibia après 40 min, rien de grave, à surveiller.",
  "Allure contrôlée malgré le vent, bonne sortie de fond.",
];

/** Commentaires libres d'athlète (TrainHeroic) — sensibles, masqués par défaut. */
const TH_COMMENTS = [
  "Sous le bar, sensations correctes malgré la nuit courte.",
  "Charge tenue, PR au développé — barre lourde mais propre.",
  "Un peu raide au trapèze, gainage simplifié après la séance.",
  "Bon timing sur les repos, tout est entré dans les standards.",
];

/** Permutation déterministe (consomme le `rand` de la graine). */
function shuffled<T>(arr: T[], rand: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = a[i] as T;
    a[i] = a[j] as T;
    a[j] = tmp;
  }
  return a;
}

export function mockWorkouts(opts: MockWindow & { profile: "endurance" | "strength" | "garmin" }): RawWorkout[] {
  const { source, account, window, profile } = opts;
  const rand = mulberry32(hashSeed(source + ":" + account + ":" + window.startDate + ":" + window.endDate));
  const out: RawWorkout[] = [];
  const start = Date.parse(window.startDate + "T00:00:00Z") / 86400000;
  const end = Date.parse(window.endDate + "T00:00:00Z") / 86400000;
  const span = Math.min(Math.floor(end - start), 90);

  for (let day = 0; day <= span; day += profile === "strength" ? 2 + Math.floor(rand() * 2) : 1 + Math.floor(rand() * 2)) {
    const date = isoAddDays(window.startDate, day);
    if (profile === "garmin") {
      // Activité GPS (course/cyclisme) : distance + durée + dénivelé. Le GPS
      // (coordonnées) n'est JAMAIS produit ici — comme en réel, il est
      // structurellement exclu du `summary` (hard_blocked).
      const kind = rand();
      const cycling = kind < 0.3;
      let distance: number;
      let durationMin: number;
      let title: string;
      if (cycling) {
        distance = 25 + Math.round(rand() * 40);
        durationMin = 40 + Math.round(rand() * 50);
        title = `Cyclisme ${distance} km`;
      } else {
        distance = 5 + Math.round(rand() * 8);
        durationMin = 25 + Math.round(rand() * 40);
        title = `Course ${distance} km`;
      }
      out.push({
        externalWorkoutId: `garmin-${day}-${source}`,
        date,
        title,
        summary: {
          type: cycling ? "cycling" : "running",
          distance_km: distance,
          duration_min: durationMin,
          elevation_gain_m: Math.round(20 + rand() * 300),
        },
        detail: null,
        durationMin,
      });
    } else if (profile === "endurance") {
      // Cycle type de séance réaliste (coureur amateur) : sorties faciles,
      // fond long, intervalles, rythme — distance + allure par km (splits).
      const kind = rand();
      let distance: number;
      let paceSec: number;
      let title: string;
      let rpe: number | null = null;
      if (kind < 0.35) {
        distance = 5 + Math.round(rand() * 4);
        paceSec = 300 + Math.floor(rand() * 45);
        title = `Sortie ${distance} km`;
      } else if (kind < 0.55) {
        distance = 10 + Math.round(rand() * 6);
        paceSec = 310 + Math.floor(rand() * 55);
        title = `Sortie longue ${distance} km`;
      } else if (kind < 0.8) {
        distance = 5 + Math.round(rand() * 3);
        paceSec = 245 + Math.floor(rand() * 35);
        title = `Intervalle ${distance} km`;
        if (rand() > 0.4) rpe = 7 + Math.floor(rand() * 3);
      } else {
        distance = 4 + Math.round(rand() * 3);
        paceSec = 280 + Math.floor(rand() * 35);
        title = `Rythme ${distance} km`;
        if (rand() > 0.5) rpe = 5 + Math.floor(rand() * 3);
      }
      const pace = `${Math.floor(paceSec / 60)}'${String(paceSec % 60).padStart(2, "0")}/km`;
      // Splits par km (±15 s) — détail sûr Zone 2 : ni PII ni coordonnées.
      const splits: string[] = [];
      for (let k = 0; k < Math.min(distance, 6); k++) {
        const s = paceSec + Math.floor((rand() - 0.5) * 30);
        splits.push(`${Math.floor(s / 60)}'${String(s % 60).padStart(2, "0")}`);
      }
      out.push({
        externalWorkoutId: `nolio-${day}-${source}`,
        date,
        title,
        summary: { type: "run", sport: "Course", distance_km: distance, pace, ...(rpe != null ? { rpe } : {}) },
        detail: { blocks: [{ exercise: "course", km: distance, reps: 1, sets: 1, weight: 0, splits }] },
        durationMin: Math.round(distance * (paceSec / 60)),
        ...(rand() > 0.65 ? { comments: pick(NOLIO_COMMENTS, rand) } : {}),
        rawAthleteLabel: "Athlète Nolio (brut — non exposable)",
      });
    } else {
      // Forme calée sur `trainheroic-unofficial` (workoutSpecSchema) :
      // `blocks[]` → titre + `exercises[]` dont l'`id` pointe la BIBLIOTHÈQUE
      // d'exercices ; `reps`/`weight` portés par `primaryUnit`/`secondaryUnit`
      // (contrainte du DTO) — pas un blob opaque.
      const title = pick(STRENGTH_TITLES, rand);
      const durationMin = 45 + Math.floor(rand() * 45);
      const lib = shuffled(TH_LIB, rand);
      const exA = lib[0]!;
      const exB = lib[1]!;
      const exC = lib[2]!;
      const exD = lib[3]!;
      const exE = lib[4]!;
      const wMain = 60 + Math.floor(rand() * 80);
      const blocks: { title: string; instruction?: string; leaderboard?: Record<string, unknown>; exercises: unknown[] }[] = [
        {
          title: "Bas du corps",
          instruction: "3–5 min de repos entre les séries",
          exercises: [
            { id: exA.id, title: exA.title, sets: 3 + Math.floor(rand() * 3), reps: 3 + Math.floor(rand() * 6), weight: wMain, primaryUnit: "reps", secondaryUnit: "kg" },
            { id: exB.id, title: exB.title, sets: 3, reps: 5 + Math.floor(rand() * 4), weight: Math.round(wMain * 0.7), primaryUnit: "reps", secondaryUnit: "kg" },
          ],
        },
        {
          title: "Haut du corps",
          leaderboard: { unit: "kg", lowest_wins: false, instruction: "Meilleure charge" },
          exercises: [
            { id: exC.id, title: exC.title, sets: 3 + Math.floor(rand() * 2), reps: 5 + Math.floor(rand() * 5), weight: Math.round(wMain * 0.6), primaryUnit: "reps", secondaryUnit: "kg" },
            { id: exD.id, title: exD.title, sets: 3, reps: 8 + Math.floor(rand() * 7), weight: Math.round(wMain * 0.45), primaryUnit: "reps", secondaryUnit: "kg" },
          ],
        },
      ];
      const nCond = rand();
      if (nCond < 0.35) {
        // Bloc CONDITION text-only — valide par le DTO : `exercises` vide
        // autorisé SEULEMENT avec un `instruction` non vide.
        blocks.push({ title: "Condition", instruction: "500 m rowing à l'effort choisi, 90 s de repos", exercises: [] });
      } else if (nCond < 0.7) {
        blocks.push({
          title: "Gainage",
          exercises: [{ id: exE.id, title: exE.title, sets: 3, reps: 30, weight: 0, primaryUnit: "s", secondaryUnit: "kg" }],
        });
      }
      const exerciseCount = blocks.reduce((n, b) => n + b.exercises.length, 0);
      out.push({
        externalWorkoutId: `th-${day}-${source}`,
        date,
        title,
        summary: { type: "strength", main_lift: exA.title, duration_min: durationMin, exercise_count: exerciseCount },
        detail: { blocks },
        durationMin,
        ...(rand() > 0.75 ? { comments: pick(TH_COMMENTS, rand) } : {}),
      });
    }
  }
  return out;
}

export function mockMetrics(opts: MockWindow): RawMetric[] {
  const { source, account, window, profile } = opts;
  const rand = mulberry32(hashSeed("m:" + source + ":" + account));
  const out: RawMetric[] = [];
  const start = Date.parse(window.startDate + "T00:00:00Z") / 86400000;
  const end = Date.parse(window.endDate + "T00:00:00Z") / 86400000;
  const span = Math.min(Math.floor(end - start), 90);
  const freeText = [
    "Nuit correcte, prêt à travailler.",
    "Un peu raide au réveil, à surveiller.",
    "Très bon réveil, énergie au-dessus de la moyenne.",
  ];
  // Forme par source = les clés canoniques du MANIFESTE de la source :
  // Nolio (endurance) : hrv / fc repos / sommeil / fatigue / poids (+ rpe) ;
  // TrainHeroic (strength) : rpe / poids / notes libres.
  const weightBase = profile === "strength" ? 74 : 68;
  for (let day = 0; day <= span; day++) {
    const date = isoAddDays(window.startDate, day);
    if (rand() > 0.25) {
      if (profile === "garmin") {
        // Forme Garmin Personal API : pas/calories/stress (standard) + HRV /
        // FC repos / sommeil / Body Battery / poids (sensibles, masqués par
        // défaut). Même graine => mêmes valeurs (déterministe).
        out.push({
          date,
          values: {
            steps: Math.round(4000 + rand() * 9000),
            calories: Math.round(180 + rand() * 400),
            stress: Math.round(20 + rand() * 30),
            hrv_rmssd: Math.round(40 + rand() * 45),
            resting_hr: Math.round(50 + rand() * 16),
            sleep: Math.round((5 + rand() * 3) * 10) / 10,
            body_battery: Math.round(30 + rand() * 70),
            body_weight: Math.round((68 + Math.sin(day / 9) * 1.2 + rand() * 0.3) * 10) / 10,
          },
        });
      } else if (profile === "strength" && source === "quickcoach") {
        // QuickCoach (strength) : le **Historique** des performances —
        // par date, `result` (la chaîne de la dernière réponse — ex.
        // « 4×5 ») + `weight` (la charge levée ; l'unité = celle du
        // client, kg/lb). Les clés du manifeste QuickCoach.
        out.push({
          date,
          values: {
            result: `${3 + Math.floor(rand() * 4)}×${4 + Math.floor(rand() * 5)}`,
            weight: Math.round(40 + rand() * 60),
          },
        });
      } else if (profile === "strength") {
        out.push({
          date,
          values: {
            rpe: rand() > 0.55 ? Math.round(4 + rand() * 5) : null,
            body_weight: Math.round((weightBase + Math.sin(day / 11) * 1.5 + rand() * 0.4) * 10) / 10,
            free_text: rand() > 0.75 ? pick(freeText, rand) : null,
          },
        });
      } else {
        out.push({
          date,
          values: {
            hrv_rmssd: Math.round(45 + rand() * 40),
            resting_hr: Math.round(52 + rand() * 14),
            sleep_quality: Math.round(2 + rand() * 3),
            fatigue: Math.round(1 + rand() * 4),
            body_weight: Math.round((weightBase + Math.sin(day / 9) * 2 + rand()) * 10) / 10,
            rpe: null,
          },
        });
      }
    }
  }
  return out;
}

/**
 * **LOGS** de performance par exercice (brouillon, déterministe) — le
 * miroir de `named_query_getExercisePerformanceLogs`. Zéro réseau. Les dates
 * sont relatives à aujourd'hui (dans la fenêtre par défaut 90 j) ; la
 * graine `perf:compte:exercice` → mêmes logs.
 */
export function mockPerformanceLogs(account: string, exerciseId: string, window: { startDate: string; endDate: string }): ExercisePerformanceLog[] {
  const rand = mulberry32(hashSeed("perf:" + account + ":" + exerciseId));
  const out: ExercisePerformanceLog[] = [];
  const n = 3 + Math.floor(rand() * 3); // 3-5 logs
  const start = Date.parse(window.startDate + "T00:00:00Z") / 86400000;
  const end = Date.parse(window.endDate + "T00:00:00Z") / 86400000;
  const span = Math.max(1, Math.floor(end - start));
  const sets = 3 + Math.floor(rand() * 3); // 3-5 sets
  const baseWeight = 40 + Math.floor(rand() * 50);
  for (let i = 0; i < n; i++) {
    const day = Math.floor((i / n) * span);
    const date = isoAddDays(window.startDate, day);
    const weight = baseWeight + Math.floor((i / Math.max(1, n)) * 15) + Math.floor(rand() * 5);
    out.push({ date, result: `${sets}×${4 + Math.floor(rand() * 5)}`, weight });
  }
  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * **RETOURS DU CLIENT** (brouillon, déterministe) — le miroir de
 * `named_query_getClientCoachQuestionnarie` (le feedback). Zéro réseau. La
 * graine `fb:compte` → mêmes réponses.
 */
export function mockClientFeedback(account: string): ClientFeedbackEntry[] {
  const rand = mulberry32(hashSeed("fb:" + account));
  const questions = [
    "Comment s'est passée ta séance ?",
    "As-tu ressenti une douleur ou une gêne ?",
    "Sur une échelle de 1 à 10, quelle est ta forme cette semaine ?",
    "Quel a été ton meilleur moment de la semaine ?",
  ];
  const answers = [
    "Très bien, charges tenues, PR au développé.",
    "Rien de signalé, tout est dans le standards.",
    "7 — bon réveil, énergie au-dessus de la moyenne.",
    "Le PR au développé, barre lourde mais propre.",
  ];
  const out: ClientFeedbackEntry[] = [];
  const n = 2 + Math.floor(rand() * 2); // 2-3 réponses
  for (let i = 0; i < n; i++) {
    const q = Math.floor(rand() * questions.length);
    const day = i * 3;
    out.push({ date: isoAddDays(new Date().toISOString().slice(0, 10), -day), question: questions[q]!, answer: answers[q]! });
  }
  return out;
}

export interface MockPlanWindow {
  source: string;
  account: string;
  plan: PlanInput;
}

/**
 * Séance « planifiée » du brouillon : un `RawWorkout` à id DÉTERMINISTE
 * (dérivé de la graine source:compte:date:nom:sport) — c'est ce que
 * `planWorkout` (mock) pousse dans l'état brouillon (`mock-state.ts`), et
 * l'identifiant stable garantit l'idempotence à la re-vérification.
 */
export function mockPlannedWorkout(opts: MockPlanWindow): RawWorkout {
  const { source, account, plan } = opts;
  // La graine couvre AUSSI la forme STRUCTURÉE : deux plans de même nom/
  // date mais d'exercices différents doivent produire des ids distincts
  // (idempotence à la re-vérification).
  const exSig = (plan.exercises ?? [])
    .map((e) => [e.exerciseId, e.sets, e.reps, e.primary, e.primaryUnit, e.weight, e.rpe, e.superset].join("/"))
    .join("|");
  const seed = hashSeed("plan:" + source + ":" + account + ":" + plan.date + ":" + plan.name + ":" + (plan.sportName ?? exSig));
  const rand = mulberry32(seed);
  const suffix = Math.floor(rand() * 9000 + 1000);
  // Résumé fidèle à la source : Nolio = `training` (distance/allure/RPE),
  // TrainHeroic = `strength` (levée principale + durée).
  const isTh = source === "trainheroic";
  const summary = isTh
    ? { type: "strength", main_lift: plan.name, duration_min: plan.durationMin ?? null }
    : {
        type: "training",
        sport: plan.sportName,
        distance_km: plan.distanceKm ?? null,
        duration_min: plan.durationMin ?? null,
        rpe: plan.rpe ?? null,
      };
  return {
    externalWorkoutId: `${source}-plan-${suffix}`,
    date: plan.date,
    title: plan.name,
    summary,
    detail: null,
    durationMin: plan.durationMin ?? null,
  };
}

/**
 * Brouillon : HISTORIQUE TrainHeroic DÉTERMINISTE (zéro réseau) — miroir des
 * trois kinds de `history` pour la lecture live (`halex_get_training_history`).
 * (Les SÉANCES ne sont pas un kind : `halex_get_workouts` les lit en direct
 * via `fetchWorkouts`, qui passe par l'API factice du brouillon.)
 * Les dates sont relatives à aujourd'hui (dans la fenêtre par défaut 90 j)
 * pour que la lecture retourne du contenu ; les ids sont stables.
 * Renvoie la forme BRUTE (Zone 1) — le lecteur la façonne (whitelist +
 * politique par champ) avant Zone 2.
 */
export function mockHistory(_accountId: string, query: HistoryQuery): unknown {
  const d = (n: number) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
  switch (query.kind) {
    case "exercise":
      // Forme brute `{ title, detail }` — comme le vrai connecteur TH.
      return {
        title: "Barbell Back Squat",
        detail: {
          liftPRs: [{ weight: 200, reps: 1, dateCompleted: d(30), units: "lb", setNumber: 1 }],
          history: [
            {
              dateCompleted: d(2),
              notes: null,
              isLift: true,
              param1Type: 2,
              param2Type: 5,
              bestEstimated1RM: 105,
              sets: [
                { setNumber: 1, rawValue1: 5, rawValue2: 95 },
                { setNumber: 2, rawValue1: 5, rawValue2: 95 },
              ],
            },
            {
              dateCompleted: d(30),
              notes: null,
              isLift: true,
              param1Type: 2,
              param2Type: 5,
              bestEstimated1RM: 100,
              sets: [{ setNumber: 1, rawValue1: 1, rawValue2: 200 }],
            },
          ],
        },
      };
    case "records":
      return {
        workingMaxes: [{ exercise_id: 1, title: "Barbell Back Squat", value: 200, type_suffix: "lb" }],
        mainLift: {
          athleteId: 1,
          athleteName: "Prénom Démo",
          prs: [{ title: "Squat", weight: 200, reps: 1, units: "lb", date: d(30) }],
        },
      };
    case "analytics":
      // Le rapport brut PORTE les colonnes d'identité du scope (User Id,
      // First Name, Last Name) — `HistoryReader` doit les RETIRER avant
      // Zone 2 (l'E2E le prouve).
      return [
        { user_id: 1, name_first: "Prénom", name_last: "Démo", date: d(1), readiness: 82, sleep: 7.5, energy: 7 },
        { user_id: 1, name_first: "Prénom", name_last: "Démo", date: d(2), readiness: 78, sleep: 6.8, energy: 6 },
      ];
  }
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

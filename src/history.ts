import type { Db } from "./db/client.js";
import { registry } from "./connectors/registry.js";
import type { HistoryQuery } from "./connectors/contract.js";
import { loadConnectionCredentials } from "./sync/orchestrator.js";
import { PolicyService } from "./privacy/policy-service.js";
import { scrubRawResponse } from "./privacy/scrub.js";
import type { SafeWorkout } from "./privacy/filter.js";
import type {
  AthleteMainLiftPRs,
  AthleteWorkoutView,
  AthleteWorkingMax,
  ExerciseHistoryDetail,
} from "@trainheroic-unofficial/js";

/**
 * Lecteur d'HISTORIQUE d'entraînement (Zone 2, lecture LIVE) —
 * `halex_get_training_history`.
 *
 * Au-delà de la fenêtre de sync (90 j), lit l'historique complet d'un
 * compte de la plateforme (séances, par exercice, records, rapports) via
 * l'API native (SDK). SCOPÉ PAR COACH (comme le `Planner` / la
 * `PassthroughGateway`) : un `HistoryReader` est CONSTRUIT pour UN
 * `coachId` — il ne résout que les `ATH-XXX` DE CE COACH.
 *
 * Frontière de confidentialité (avant Zone 2) :
 *  - résolution `ATH-XXX` → compte lié + credentials (Zone 1) ;
 *  - FAÇONNAGE : seule une whitelist de champs sportifs franchit
 *    (jamais d'id externe `teamId`/`programWorkoutId`/`savedWorkoutSet…`,
 *    jamais de nom réel) ;
 *  - POLITIQUE PAR CHAMP : les textes libres (notes de séance / par
 *    exercice) ne franchissent que si `workouts.comments` est exposée ;
 *  - ÉPUREMENT (`src/privacy/scrub.ts`) : filet de sécurité final
 *    (PII / GPS / secrets / refs d'athlète) sur la charge façonnée.
 *
 * La réponse ne contient que l'opaque + le pseudo + la donnée façonnée —
 * jamais d'identifiant externe, de nom réel, de GPS ni de secret.
 */

export interface HistoryExerciseSet {
  setNumber: number;
  reps: number | null;
  weight: number | null;
}

export interface HistoryExerciseSession {
  date: string;
  sets: HistoryExerciseSet[];
  best1rm: number | null;
}

export interface HistoryPersonalRecord {
  weight: number | null;
  reps: number | null;
  date: string | null;
  units: string | null;
}

export interface HistoryWorkingMax {
  title: string | null;
  value: number | null;
  unit: string | null;
}

export interface HistoryMainLiftPR {
  title: string | null;
  weight: number | null;
  reps: number | null;
  units: string | null;
  date: string | null;
}

export interface HistoryOutcome {
  athleteId: string;
  alias: string;
  source: string;
  kind: string;
  /** `workouts` : les séances (façonnées, même forme que `halex_get_workouts`). */
  workouts?: SafeWorkout[];
  /** `exercise` : l'historique d'un exercice. */
  exercise?: { id: number; title: string; sessions: HistoryExerciseSession[]; personalRecords: HistoryPersonalRecord[] };
  /** `records` : records personnels (working max + PR / 1RM). */
  records?: { workingMaxes: HistoryWorkingMax[]; mainLiftPRs: HistoryMainLiftPR[] };
  /** `analytics` : rapport (readiness / training-summary / lift-progress). */
  analytics?: { metric: string; data: unknown };
  /** Note lisible (aucune donnée : ex. fenêtre vide). */
  note?: string;
}

export class HistoryReader {
  private readonly policy: PolicyService;

  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
    private readonly coachId: string,
  ) {
    this.policy = new PolicyService(db, coachId);
  }

  /**
   * Lit l'historique d'un athlète (DE CE COACH) sur la source demandée.
   * `source` doit être une source qui implémente `history` (TrainHeroic).
   */
  async read(opaqueCode: string, source: string, query: HistoryQuery): Promise<HistoryOutcome> {
    const connector = registry.get(source as "nolio" | "trainheroic");
    if (!connector.history) {
      return {
        athleteId: opaqueCode,
        alias: "",
        source,
        kind: query.kind,
        note: `Source sans historique : « ${connector.label} » n'implémente pas la lecture d'historique (TrainHeroic uniquement).`,
      };
    }

    // 1. Résolution de l'athlète (Zone 1, DE CE COACH).
    const athlete = this.db.raw
      .prepare("SELECT id, alias FROM athletes WHERE opaque_code = ? AND coach_id = ?")
      .get(opaqueCode, this.coachId) as { id: string; alias: string } | undefined;
    if (!athlete) {
      return { athleteId: opaqueCode, alias: "", source, kind: query.kind, note: `Athlète inconnu : ${opaqueCode}` };
    }

    // 2. Compte lié de cette source (Zone 1).
    const link = this.db.raw
      .prepare(
        `SELECT a.external_id, a.connection_id
         FROM athlete_links l
         JOIN platform_accounts a ON a.id = l.platform_account_id
         WHERE l.athlete_id = ? AND l.source = ?
         ORDER BY (a.external_id = 'self') ASC
         LIMIT 1`,
      )
      .get(athlete.id, source) as { external_id: string; connection_id: string } | undefined;
    if (!link) {
      return {
        athleteId: opaqueCode,
        alias: athlete.alias,
        source,
        kind: query.kind,
        note: `${opaqueCode} n'a aucun compte ${source} lié.`,
      };
    }

    // 3. Credentials (Zone 1, mémoire uniquement).
    const creds = loadConnectionCredentials(this.db, this.masterKey, link.connection_id);

    // 4. Lecture LIVE (Zone 1) — la donnée BRUTE de la plateforme.
    let raw: unknown;
    try {
      raw = await connector.history(creds, { externalId: link.external_id, externalName: "" }, query);
    } catch (e) {
      const detail = e instanceof Error ? e.message : "Erreur de lecture d'historique.";
      return { athleteId: opaqueCode, alias: athlete.alias, source, kind: query.kind, note: detail };
    }

    // 5. Façonnage (whitelist) + politique par champ + épurement (Zone 2).
    return this.shape(raw, {
      athleteId: opaqueCode,
      alias: athlete.alias,
      source,
      kind: query.kind,
      athleteDbId: athlete.id,
      query,
    });
  }

  /** Façonne la charge brute (Zone 1) en charge sûre (Zone 2). */
  private shape(raw: unknown, ctx: {
    athleteId: string;
    alias: string;
    source: string;
    kind: string;
    athleteDbId: string;
    query: HistoryQuery;
  }): HistoryOutcome {
    const { athleteId, alias, source, kind, athleteDbId, query } = ctx;
    const base: HistoryOutcome = { athleteId, alias, source, kind };
    const exposedDetail = this.policy.isExposed(athleteDbId, source, "workouts.detail") === 1;
    const exposedComments = this.policy.isExposed(athleteDbId, source, "workouts.comments") === 1;

    switch (kind) {
      case "workouts": {
        // Séance PLANIFIÉE (le « futur ») : dérivée de la date (pas de colonne).
        const todayIso = new Date().toISOString().slice(0, 10);
        const views = (raw as AthleteWorkoutView[]) ?? [];
        const workouts: SafeWorkout[] = views.map((v) => {
          const exerciseCount = v.blocks.reduce((n, b) => n + b.exercises.length, 0);
          const mainLift = v.blocks[0]?.exercises[0]?.title ?? null;
          const texts: string[] = [];
          if (v.notes) texts.push(v.notes);
          for (const b of v.blocks) {
            for (const e of b.exercises) {
              if (e.notes) texts.push(`${e.title} : ${e.notes}`);
            }
          }
          const workout: SafeWorkout = {
            date: v.date,
            title: v.title,
            source,
            summary: { type: "strength", main_lift: mainLift, exercise_count: exerciseCount, rpe: v.rpe },
            durationMin: null,
            planned: v.date >= todayIso,
          };
          if (exposedDetail) {
            // Même forme `detail` que `halex_get_workouts` (sync) : les
            // `instruction` sont des notes **coach** (non sensibles) ;
            // l'`id` est celui de la **bibliothèque** (pas de PII).
            workout.detail = {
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
            };
          }
          if (exposedComments && texts.length > 0) workout.comments = texts.join("\n");
          return workout;
        });
        base.workouts = workouts.sort((a, b) => a.date.localeCompare(b.date));
        if (base.workouts.length === 0) {
          base.note = "Aucune séance sur la fenêtre demandée.";
        }
        break;
      }
      case "exercise": {
        // Forme brute (Zone 1) : `{ title, detail }` — le connecteur TH résout
        // le titre (l'`ExerciseHistoryDetail` SDK ne porte pas de `title`).
        const { title, detail } = raw as { title: string; detail: ExerciseHistoryDetail };
        const id = query.kind === "exercise" ? query.exerciseId : 0;
        const start = query.kind === "exercise" ? query.startDate : undefined;
        const end = query.kind === "exercise" ? query.endDate : undefined;
        const inWindow = (d: string) => (start ? d >= start : true) && (end ? d <= end : true);
        const sessions: HistoryExerciseSession[] = (detail.history ?? [])
          .filter((h) => inWindow(h.dateCompleted))
          .map((h) => ({
            date: h.dateCompleted,
            best1rm: h.bestEstimated1RM ?? null,
            sets: (h.sets ?? []).map((s) => ({
              setNumber: s.setNumber,
              reps: numOrNull(s.rawValue1),
              weight: numOrNull(s.rawValue2),
            })),
          }));
        const personalRecords: HistoryPersonalRecord[] = (detail.liftPRs ?? []).map((p) => ({
          weight: p.weight ?? null,
          reps: p.reps ?? null,
          date: p.dateCompleted ?? null,
          units: p.units ?? null,
        }));
        base.exercise = {
          id,
          title,
          sessions,
          personalRecords,
        };
        break;
      }
      case "records": {
        const rec = raw as { workingMaxes: AthleteWorkingMax[]; mainLift: AthleteMainLiftPRs };
        base.records = {
          workingMaxes: (rec.workingMaxes ?? []).map((w) => ({
            title: w.title ?? null,
            value: numOrNull(w.value),
            unit: w.type_suffix ?? null,
          })),
          mainLiftPRs: (rec.mainLift?.prs ?? []).map((p) => ({
            title: p.title ?? null,
            weight: p.weight ?? null,
            reps: p.reps ?? null,
            units: p.units ?? null,
            date: p.date ?? null,
          })),
        };
        break;
      }
      case "analytics": {
        const metric = query.kind === "analytics" ? query.metric : "";
        const scrub = scrubRawResponse(raw, {
          linkedAccounts: this.linkedAccounts(),
          sensitiveIdPrefixes: [],
          policy: this.policy,
          athleteDbId,
          source,
        });
        base.analytics = { metric, data: scrub.value };
        break;
      }
    }
    return base;
  }

  /** Comptes liés DE CE COACH (carte « externe → opaque » pour l'épurement). */
  private linkedAccounts(): { externalId: string; opaqueCode: string; alias: string }[] {
    const rows = this.db.raw
      .prepare(
        `SELECT a.external_id, at.opaque_code, at.alias
         FROM athlete_links l
         JOIN platform_accounts a ON a.id = l.platform_account_id
         JOIN athletes at ON at.id = l.athlete_id
         WHERE at.coach_id = ?
         ORDER BY l.linked_at ASC`,
      )
      .all(this.coachId) as { external_id: string; opaque_code: string; alias: string }[];
    const seen = new Set<string>();
    const out: { externalId: string; opaqueCode: string; alias: string }[] = [];
    for (const r of rows) {
      if (seen.has(r.external_id)) continue;
      seen.add(r.external_id);
      out.push({ externalId: r.external_id, opaqueCode: r.opaque_code, alias: r.alias });
    }
    return out;
  }
}

/** Convertit un scalaire (number/string/null) en `number | null`. */
function numOrNull(v: number | string | null | undefined): number | null {
  if (v == null) return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

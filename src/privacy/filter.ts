import type { Db } from "../db/client.js";
import { PolicyService } from "./policy-service.js";

/**
 * Pare-feu de confidentialité (`privacy/filter.ts`) — SCOPÉ PAR COACH.
 *
 * CHAQUE payload sortant de la Zone 1 vers la Zone 2 (MCP / API) DOIT passer
 * par ce module. Règles :
 *  - pseudonymisation : `ATH-XXX` + alias, jamais de nom réel ;
 *  - suppression structurelle : `external_workout_id`, IDs externes, PII
 *    (nom brut, GPS, tokens) — non négociable ;
 *  - exposition : seul un champ explicitement autorisé par
 *    `field_exposure_policies` (DE CE COACH) franchit (les `hard_blocked`
 *    ne franchissent jamais, même avec `is_exposed = 1`).
 *
 * MULTI-COACH : un `PrivacyFilter` est CONSTRUIT pour UN `coachId`. Il ne
 * résout que les `ATH-XXX` DE CE COACH (`opaque_code` unique par coach) :
 * l'agent de A ne voit que les `ATH-XXX` de A.
 */

export interface AthleteView {
  athleteId: string; // opaque_code
  alias: string;
  linkedSources: string[];
}

export interface SafeWorkout {
  date: string;
  title: string;
  source: string;
  summary: Record<string, unknown>;
  durationMin: number | null;
  /**
   * Séance PLANIFIÉE (le « futur ») : dérivée de la date (`date >= aujourd'hui`),
   * AUCUNE colonne BDD (HALex n'a pas de moteur de migrations). `true` =
   * à venir (prescrite, pas encore faite), `false` = déjà faite.
   */
  planned?: boolean;
  detail?: Record<string, unknown>;
  comments?: string;
}

export interface SafeMetric {
  date: string;
  source: string;
  values: Record<string, number | string | null>;
}

export interface FilterResult<T> {
  ok: boolean;
  data?: T;
  note?: string;
}

interface WorkoutsRow {
  date: string;
  title: string;
  source: string;
  summary_json: string;
  detail_json: string | null;
  comments: string | null;
  duration_min: number | null;
}

export class PrivacyFilter {
  private readonly policy: PolicyService;

  constructor(
    private readonly db: Db,
    private readonly coachId: string,
  ) {
    this.policy = new PolicyService(db, coachId);
  }

  // ---------------------------------------------------------------- athletes

  /** Athlètes DE CE COACH (jamais ceux d'un autre coach). */
  listAthletes(): AthleteView[] {
    const raw = this.db.raw;
    const athletes = raw
      .prepare(`SELECT id, alias, opaque_code FROM athletes WHERE coach_id = ? ORDER BY opaque_code`)
      .all(this.coachId) as { id: string; alias: string; opaque_code: string }[];
    return athletes.map((a) => ({
      athleteId: a.opaque_code,
      alias: a.alias,
      linkedSources: this.linkedSources(a.id),
    }));
  }

  private linkedSources(athleteId: string): string[] {
    const rows = this.db.raw
      .prepare(
        `SELECT DISTINCT l.source
         FROM athlete_links l
         WHERE l.athlete_id = ?`,
      )
      .all(athleteId) as { source: string }[];
    return rows.map((r) => r.source);
  }

  /**
   * Résout `ATH-XXX` vers l'UUID interne, DANS CE COACH (Zone 1 uniquement).
   * Retourne `null` si inconnu (le message d'erreur ne révèle pas d'identité).
   */
  resolveAthlete(opaqueCode: string): { id: string; opaqueCode: string; alias: string } | null {
    const row = this.db.raw
      .prepare(`SELECT id, opaque_code, alias FROM athletes WHERE opaque_code = ? AND coach_id = ?`)
      .get(opaqueCode, this.coachId) as { id: string; opaque_code: string; alias: string } | undefined;
    if (!row) return null;
    return { id: row.id, opaqueCode: row.opaque_code, alias: row.alias };
  }

  // ---------------------------------------------------------------- workouts

  /**
   * Séances d'un athlète (de ce coach), filtrées :
   *  - `source` : "all" ou un source lié ;
   *  - `summaryOnly` : omet `detail` (économie de contexte LLM) ;
   *  - `workouts.detail` / `workouts.comments` : inclus uniquement si exposés.
   * Jamais renvoyé : `external_workout_id`, `rawAthleteLabel`, PII.
   */
  getWorkouts(input: {
    opaqueCode: string;
    source: string; // "all" | source
    startDate: string;
    endDate: string;
    summaryOnly: boolean;
  }): FilterResult<{ workouts: SafeWorkout[] }> {
    const athlete = this.resolveAthlete(input.opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${input.opaqueCode}` };
    const allowed = this.linkedSources(athlete.id);
    if (input.source !== "all" && !allowed.includes(input.source)) {
      return { ok: false, note: `La source ${input.source} n'est pas liée à ${athlete.opaqueCode}.` };
    }
    const sources = input.source === "all" ? allowed : [input.source];
    if (sources.length === 0) return { ok: true, data: { workouts: [] } };
    const accounts = this.db.raw
      .prepare(`SELECT a.id, a.source FROM athlete_links l JOIN platform_accounts a ON a.id = l.platform_account_id WHERE l.athlete_id = ? AND l.source IN (${sources.map(() => "?").join(",")})`)
      .all(athlete.id, ...sources) as { id: string; source: string }[];

    // Séance PLANIFIÉE (le « futur ») : dérivée de la date (AUCUNE colonne BDD).
    const todayIso = new Date().toISOString().slice(0, 10);
    const workouts: SafeWorkout[] = [];
    for (const acc of accounts) {
      const rows = this.db.raw
        .prepare(
          `SELECT date, title, source, summary_json, detail_json, comments, duration_min
           FROM workouts
           WHERE platform_account_id = ? AND date >= ? AND date <= ?
           ORDER BY date`,
        )
        .all(acc.id, input.startDate, input.endDate) as WorkoutsRow[];
      for (const r of rows) {
        const exposedDetail = this.policy.isExposed(athlete.id, r.source, "workouts.detail") === 1;
        const exposedComments = this.policy.isExposed(athlete.id, r.source, "workouts.comments") === 1;
        workouts.push({
          date: r.date,
          title: r.title,
          source: r.source,
          summary: JSON.parse(r.summary_json) as Record<string, unknown>,
          durationMin: r.duration_min,
          planned: r.date >= todayIso,
          ...(exposedDetail && !input.summaryOnly && r.detail_json
            ? { detail: JSON.parse(r.detail_json) as Record<string, unknown> }
            : {}),
          ...(exposedComments && r.comments ? { comments: r.comments } : {}),
        });
      }
    }
    return { ok: true, data: { workouts: workouts.sort((a, b) => a.date.localeCompare(b.date)) } };
  }

  // ---------------------------------------------------------------- metrics

  /**
   * Métriques / readiness d'un athlète (de ce coach), par source, sur `days` jours.
   * Ne retourne QUE les clés explicitement autorisées par la politique.
   * Si aucun champ métrique n'est activé : liste vide + note explicite.
   */
  getMetrics(input: {
    opaqueCode: string;
    source: string; // "all" | source
    days: number;
  }): FilterResult<{ metrics: SafeMetric[]; maskedNote?: string }> {
    const athlete = this.resolveAthlete(input.opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${input.opaqueCode}` };
    const days = Math.min(Math.max(input.days, 1), 90);
    const allowed = this.linkedSources(athlete.id);
    if (input.source !== "all" && !allowed.includes(input.source)) {
      return { ok: false, note: `La source ${input.source} n'est pas liée à ${athlete.opaqueCode}.` };
    }
    const sources = input.source === "all" ? allowed : [input.source];

    const endIso = new Date().toISOString().slice(0, 10);
    const startIso = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);

    let anyExposure = false;
    let hasRows = false;
    const metrics: SafeMetric[] = [];
    for (const src of sources) {
      const accounts = this.db.raw
        .prepare(
          `SELECT a.id, a.source FROM athlete_links l
           JOIN platform_accounts a ON a.id = l.platform_account_id
           WHERE l.athlete_id = ? AND l.source = ?`,
        )
        .all(athlete.id, src) as { id: string; source: string }[];
      for (const acc of accounts) {
        const rows = this.db.raw
          .prepare(
            `SELECT date, source, values_json FROM metrics
             WHERE platform_account_id = ? AND date >= ? AND date <= ?
             ORDER BY date`,
          )
          .all(acc.id, startIso, endIso) as { date: string; source: string; values_json: string }[];
        for (const r of rows) {
          hasRows = true;
          const all = JSON.parse(r.values_json) as Record<string, number | string | null>;
          const out: Record<string, number | string | null> = {};
          for (const [k, v] of Object.entries(all)) {
            if (this.policy.isExposed(athlete.id, r.source, `metrics.${k}`) === 1) {
              out[k] = v;
              anyExposure = true;
            }
          }
          if (Object.keys(out).length > 0) {
            metrics.push({ date: r.date, source: r.source, values: out });
          }
        }
      }
    }

    if (!anyExposure) {
      // Deux causes distinctes, à ne pas confondre :
      //  - `hasRows` : il y a des valeurs stockées, mais AUCUNE n'est autorisée
      //    par la politique → ce sont bien les masques par défaut qui s'appliquent
      //    (protection des données de santé/identité — ex. Loi 25, RGPD).
      //  - pas de `hasRows` : aucune donnée synchronisée (souvent : synchro à
      //    lancer après la liaison du compte) → pas de « masqué par défaut » à
      //    invoquer, ce serait trompeur.
      const maskedNote = hasRows
        ? "Aucune métrique exposée : les valeurs synchronisées sont masquées par la politique de confidentialité (masquage par défaut)."
        : "Aucune métrique synchronisée pour cet athlète sur la fenêtre : lancez une synchronisation pour alimenter la base locale (le masquage n'est pas en cause).";
      return { ok: true, data: { metrics: [], maskedNote } };
    }
    return { ok: true, data: { metrics } };
  }

  /**
   * Manifeste de confidentialité tel que le voit l'agent IA : quels champs
   * sont autorisés / masqués pour cet athlète (de ce coach, par source).
   */
  getPrivacyManifest(opaqueCode: string): FilterResult<{
    athleteId: string;
    alias: string;
    sources: {
      source: string;
      fields: { fieldKey: string; label: string; classification: string; isExposed: 0 | 1 }[];
    }[];
  }> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${opaqueCode}` };
    const sources = this.linkedSources(athlete.id);
    // État *effectif* : surcharge athlète si présente, sinon politique globale
    // (de ce coach).
    const view = sources.map((s) => ({
      source: s,
      fields: this.policy.fieldsForSource(s).map((f) => ({
        fieldKey: f.key,
        label: f.label,
        classification: f.classification,
        isExposed: this.policy.isExposed(athlete.id, s, f.key),
      })),
    }));
    return { ok: true, data: { athleteId: athlete.opaqueCode, alias: athlete.alias, sources: view } };
  }
}

import type { Db } from "../db/client.js";
import { registry } from "../connectors/registry.js";
import type { ClientFeedbackEntry, ExercisePerformanceLog, PlanRef, RawMetric, RawWorkout, SourceId } from "../connectors/contract.js";
import { resolveLiveCredentials } from "../sync/orchestrator.js";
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
 * LECTURE LIVE : les séances et métriques ne sont PAS stockées en base —
 * le pare-feu les lit EN DIRECT sur la plateforme (Zone 1 : résolution du
 * compte lié → credentials déchiffrés → `fetchWorkouts`/`fetchMetrics` du
 * connecteur), puis façonne (politique par champ, `planned` dérivée de la
 * date — jamais `true` pour une séance `completed`) AVANT Zone 2. La
 * plateforme est en panne ⇒ la lecture échoue
 * (jamais de repli sur une copie locale — il n'y en a plus).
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
   * à venir (prescrite, pas encore faite), `false` = déjà faite. Une
   * séance **réalisée** (le `completed` du connecteur — ex. QuickCoach
   * `statusCompleteDate`) est **jamais** `planned`, même si sa date est
   * aujourd'hui.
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

/**
 * Note renvoyée par `getMetrics` quand AUCUNE valeur ne franchit — les deux
 * causes sont DISTINCTES, à ne pas confondre :
 *  - `hasRows = true` : la plateforme a retourné des valeurs en direct, mais
 *    AUCUNE n'est autorisée par la politique → ce sont bien les masques par
 *    défaut qui s'appliquent (données de santé/identité — ex. Loi 25, RGPD) ;
 *  - `hasRows = false` : la plateforme n'a retourné AUCUNE valeur sur la
 *    fenêtre (compte récent, ou aucune valeur dans l'intervalle) → pas de
 *    « masqué par défaut » à invoquer, ce serait trompeur.
 */
export function emptyMetricsNote(hasRows: boolean): string {
  return hasRows
    ? "Aucune métrique exposée : les valeurs lues en direct sont masquées par la politique de confidentialité (masquage par défaut)."
    : "Aucune valeur métrique retournée par la plateforme sur la fenêtre (aucune donnée à lire en direct) — le masquage n'est pas en cause.";
}

export class PrivacyFilter {
  private readonly policy: PolicyService;

  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
    private readonly coachId: string,
  ) {
    this.policy = new PolicyService(db, coachId);
  }

  /**
   * Comptes liés d'un athlète sur une source (Zone 1) : l'ID du compte, son
   * ID externe (jamais exposé) et la CONNEXION qui porte ses credentials.
   */
  private linkedAccounts(athleteId: string, source: string): {
    externalId: string;
    externalName: string;
    connectionId: string;
  }[] {
    // Les connexions RÉVOQUÉES (auto-service) ne sont PAS lues : le
    // `refresh_token` est jeté au repos → aucune donnée ne transite. Le
    // compte reste lié (visible ROUGE dans l'UI) mais la lecture ne le tente
    // pas (pas d'appel réseau, pas d'erreur).
    const rows = this.db.raw
      .prepare(
        `SELECT a.external_id, a.external_name, a.connection_id
         FROM athlete_links l
         JOIN platform_accounts a ON a.id = l.platform_account_id
         JOIN platform_connections pc ON pc.id = a.connection_id
         WHERE l.athlete_id = ? AND l.source = ? AND pc.revoked_at IS NULL`,
      )
      .all(athleteId, source) as { external_id: string; external_name: string; connection_id: string }[];
    return rows.map((r) => ({ externalId: r.external_id, externalName: r.external_name, connectionId: r.connection_id }));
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
   * Séances d'un athlète (de ce coach), lues en DIRECT (LIVE) sur la
   * plateforme, puis façonnées :
   *  - `source` : "all" ou un source lié ;
   *  - `summaryOnly` : omet `detail` (économie de contexte LLM) ;
   *  - `workouts.detail` / `workouts.comments` : inclus uniquement si exposés ;
   *  - `planned` : dérivée de la date (`date >= aujourd'hui`) —
   *    **contrecarrée** par le `completed` de la séance (jamais `planned`
   *    si réalisée — ex. QuickCoach, complétion d'aujourd'hui) — AUCUNE
   *    colonne BDD (HALex n'a pas de moteur de migrations).
   * Jamais renvoyé : `externalWorkoutId`, `rawAthleteLabel`, PII.
   */
  async getWorkouts(input: {
    opaqueCode: string;
    source: string; // "all" | source
    startDate: string;
    endDate: string;
    summaryOnly: boolean;
  }): Promise<FilterResult<{ workouts: SafeWorkout[] }>> {
    const athlete = this.resolveAthlete(input.opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${input.opaqueCode}` };
    const allowed = this.linkedSources(athlete.id);
    if (input.source !== "all" && !allowed.includes(input.source)) {
      return { ok: false, note: `La source ${input.source} n'est pas liée à ${athlete.opaqueCode}.` };
    }
    const sources = input.source === "all" ? allowed : [input.source];
    if (sources.length === 0) return { ok: true, data: { workouts: [] } };

    // Séance PLANIFIÉE (le « futur ») : dérivée de la date (AUCUNE colonne BDD).
    const todayIso = new Date().toISOString().slice(0, 10);
    const window = { startDate: input.startDate, endDate: input.endDate };
    const workouts: SafeWorkout[] = [];
    for (const src of sources) {
      const accounts = this.linkedAccounts(athlete.id, src);
      const connector = registry.get(src as SourceId);
      for (const acc of accounts) {
        // Lecture LIVE (Zone 1) : la donnée BRUTE vient de la plateforme.
        let rows: RawWorkout[];
        try {
          const creds = await resolveLiveCredentials(this.db, this.masterKey, acc.connectionId);
          rows = await connector.fetchWorkouts(
            creds,
            { externalId: acc.externalId, externalName: acc.externalName },
            window,
          );
        } catch (e) {
          const detail = e instanceof Error ? e.message : "Erreur de lecture de la plateforme.";
          return { ok: false, note: `Lecture « ${src} » impossible : ${detail}` };
        }
        const exposedDetail = this.policy.isExposed(athlete.id, src, "workouts.detail") === 1;
        const exposedComments = this.policy.isExposed(athlete.id, src, "workouts.comments") === 1;
        for (const r of rows) {
          workouts.push({
            date: r.date,
            title: r.title,
            source: src,
            summary: r.summary,
            durationMin: r.durationMin,
            planned: r.completed === true ? false : r.date >= todayIso,
            ...(exposedDetail && !input.summaryOnly && r.detail ? { detail: r.detail } : {}),
            ...(exposedComments && r.comments ? { comments: r.comments } : {}),
          });
        }
      }
    }
    return { ok: true, data: { workouts: workouts.sort((a, b) => a.date.localeCompare(b.date)) } };
  }

  // ---------------------------------------------------------------- metrics

  /**
   * Métriques / readiness d'un athlète (de ce coach), par source, lues en
   * DIRECT (LIVE) sur la plateforme sur `days` jours glissants.
   * Ne retourne QUE les clés explicitement autorisées par la politique.
   * Si aucun champ métrique n'est activé : liste vide + note explicite.
   */
  async getMetrics(input: {
    opaqueCode: string;
    source: string; // "all" | source
    days: number;
  }): Promise<FilterResult<{ metrics: SafeMetric[]; maskedNote?: string }>> {
    const athlete = this.resolveAthlete(input.opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${input.opaqueCode}` };
    const days = Math.min(Math.max(input.days, 1), 90);
    const allowed = this.linkedSources(athlete.id);
    if (input.source !== "all" && !allowed.includes(input.source)) {
      return { ok: false, note: `La source ${input.source} n'est pas liée à ${athlete.opaqueCode}.` };
    }
    const sources = input.source === "all" ? allowed : [input.source];
    if (sources.length === 0) return { ok: true, data: { metrics: [], maskedNote: emptyMetricsNote(false) } };

    const endIso = new Date().toISOString().slice(0, 10);
    const startIso = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10);
    const window = { startDate: startIso, endDate: endIso };

    let anyExposure = false;
    let hasRows = false;
    const metrics: SafeMetric[] = [];
    for (const src of sources) {
      const accounts = this.linkedAccounts(athlete.id, src);
      const connector = registry.get(src as SourceId);
      for (const acc of accounts) {
        let rows: RawMetric[];
        try {
          const creds = await resolveLiveCredentials(this.db, this.masterKey, acc.connectionId);
          rows = await connector.fetchMetrics(
            creds,
            { externalId: acc.externalId, externalName: acc.externalName },
            window,
          );
        } catch (e) {
          const detail = e instanceof Error ? e.message : "Erreur de lecture de la plateforme.";
          return { ok: false, note: `Lecture « ${src} » impossible : ${detail}` };
        }
        for (const r of rows) {
          hasRows = true;
          const out: Record<string, number | string | null> = {};
          for (const [k, v] of Object.entries(r.values)) {
            if (this.policy.isExposed(athlete.id, src, `metrics.${k}`) === 1) {
              out[k] = v;
              anyExposure = true;
            }
          }
          if (Object.keys(out).length > 0) {
            metrics.push({ date: r.date, source: src, values: out });
          }
        }
      }
    }

    if (!anyExposure) {
      return { ok: true, data: { metrics: [], maskedNote: emptyMetricsNote(hasRows) } };
    }
    return { ok: true, data: { metrics } };
  }

  // ---------------------------------------------------------------- plans

  /**
   * **LISTE** les plans du compte de la source lié à la fiche (lecture LIVE)
   * — sert l'outil `halex_list_plans` (le listing des plans du client, avec
   * le **statut** : Brouillon / À venir / Sauté / Terminé). Jamais d'id
   * externe : l'`planId` est l'id **plateforme** (la cible de
   * `halex_delete_plan`), le `title` le titre, le `status` le statut.
   */
  async listPlans(opaqueCode: string, source: string): Promise<FilterResult<{ athleteId: string; alias: string; plans: PlanRef[] }>> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${opaqueCode}` };
    const allowed = this.linkedSources(athlete.id);
    if (!allowed.includes(source)) {
      return { ok: false, note: `La source ${source} n'est pas liée à ${opaqueCode}.` };
    }
    const accounts = this.linkedAccounts(athlete.id, source);
    if (accounts.length === 0) return { ok: true, data: { athleteId: athlete.opaqueCode, alias: athlete.alias, plans: [] } };
    const connector = registry.get(source as SourceId);
    if (!connector.listPlans) {
      return { ok: false, note: `La source ${source} n'a pas de listing de plans.` };
    }
    try {
      const creds = await resolveLiveCredentials(this.db, this.masterKey, accounts[0]!.connectionId);
      const rows = await connector.listPlans(creds, { externalId: accounts[0]!.externalId, externalName: accounts[0]!.externalName });
      return { ok: true, data: { athleteId: athlete.opaqueCode, alias: athlete.alias, plans: rows } };
    } catch (e) {
      const detail = e instanceof Error ? e.message : "Erreur de lecture de la plateforme.";
      return { ok: false, note: `Lecture « ${source} » impossible : ${detail}` };
    }
  }

  // ---------------------------------------------------------------- performance

  /**
   * **LOGS** de performance d'UN **exercice** (lecture LIVE) — l'historique
   * de performance par exercice (le log de chaque réponse du client). Sert
   * l'outil `halex_get_exercise_performance`. Gouverné par les clés
   * `metrics.result` / `metrics.weight` du manifeste : seul un champ
   * autorisé franchit ; si rien n'est autorisé, liste vide + note.
   */
  async getExercisePerformance(
    opaqueCode: string,
    source: string,
    exerciseId: string,
    days: number,
  ): Promise<FilterResult<{ logs: ExercisePerformanceLog[]; maskedNote?: string }>> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${opaqueCode}` };
    const allowed = this.linkedSources(athlete.id);
    if (!allowed.includes(source)) {
      return { ok: false, note: `La source ${source} n'est pas liée à ${opaqueCode}.` };
    }
    const d = Math.min(Math.max(days, 1), 90);
    const endIso = new Date().toISOString().slice(0, 10);
    const startIso = new Date(Date.now() - d * 86400000).toISOString().slice(0, 10);
    const window = { startDate: startIso, endDate: endIso };
    const accounts = this.linkedAccounts(athlete.id, source);
    if (accounts.length === 0) return { ok: true, data: { logs: [] } };
    const connector = registry.get(source as SourceId);
    if (!connector.performanceLogs) {
      return { ok: true, data: { logs: [], maskedNote: `La source ${source} n'a pas de logs par exercice.` } };
    }
    let rows: ExercisePerformanceLog[];
    try {
      const creds = await resolveLiveCredentials(this.db, this.masterKey, accounts[0]!.connectionId);
      rows = await connector.performanceLogs(creds, { externalId: accounts[0]!.externalId, externalName: accounts[0]!.externalName }, exerciseId, window);
    } catch (e) {
      const detail = e instanceof Error ? e.message : "Erreur de lecture de la plateforme.";
      return { ok: false, note: `Lecture « ${source} » impossible : ${detail}` };
    }
    let anyExposure = false;
    const logs: ExercisePerformanceLog[] = [];
    for (const r of rows) {
      const out: ExercisePerformanceLog = { date: r.date, result: "", weight: null };
      if (this.policy.isExposed(athlete.id, source, "metrics.result") === 1) {
        out.result = r.result;
        anyExposure = true;
      }
      if (this.policy.isExposed(athlete.id, source, "metrics.weight") === 1) {
        out.weight = r.weight;
        anyExposure = true;
      }
      logs.push(out);
    }
    if (!anyExposure) {
      return { ok: true, data: { logs: [], maskedNote: emptyMetricsNote(rows.length > 0) } };
    }
    return { ok: true, data: { logs } };
  }

  // ---------------------------------------------------------------- feedback

  /**
   * **RETOURS DU CLIENT** (lecture LIVE) — les réponses du client au
   * questionnaire du COACH (le « feedback »). Sert l'outil
   * `halex_get_client_feedback`. La **réponse** du client est **sensible**
   * (masquée par défaut — Loi 25) : gouvernée par la clé `feedback.answers`
   * du manifeste ; à l'absence d'exposition, liste vide + note explicite.
   * La **question** (texte du coach) n'est pas sensible.
   */
  async getClientFeedback(opaqueCode: string, source: string): Promise<FilterResult<{ feedback: ClientFeedbackEntry[]; maskedNote?: string }>> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) return { ok: false, note: `Athlète inconnu : ${opaqueCode}` };
    const allowed = this.linkedSources(athlete.id);
    if (!allowed.includes(source)) {
      return { ok: false, note: `La source ${source} n'est pas liée à ${opaqueCode}.` };
    }
    const accounts = this.linkedAccounts(athlete.id, source);
    if (accounts.length === 0) return { ok: true, data: { feedback: [] } };
    const connector = registry.get(source as SourceId);
    if (!connector.clientFeedback) {
      return { ok: true, data: { feedback: [], maskedNote: `La source ${source} n'a pas de retours du client.` } };
    }
    let rows: ClientFeedbackEntry[];
    try {
      const creds = await resolveLiveCredentials(this.db, this.masterKey, accounts[0]!.connectionId);
      rows = await connector.clientFeedback(creds, { externalId: accounts[0]!.externalId, externalName: accounts[0]!.externalName });
    } catch (e) {
      const detail = e instanceof Error ? e.message : "Erreur de lecture de la plateforme.";
      return { ok: false, note: `Lecture « ${source} » impossible : ${detail}` };
    }
    const exposed = this.policy.isExposed(athlete.id, source, "feedback.answers") === 1;
    if (!exposed) {
      return {
        ok: true,
        data: {
          feedback: [],
          maskedNote: "Aucun retour du client exposé : masqué par défaut (Loi 25) — activez `feedback.answers` après avertissement pour le lire.",
        },
      };
    }
    return { ok: true, data: { feedback: rows } };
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

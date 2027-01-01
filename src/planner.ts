import type { Db } from "./db/client.js";
import { registry } from "./connectors/registry.js";
import type { ExerciseMatch, PlanInput, PlanRef, SourceId } from "./connectors/contract.js";
import { resolveLiveCredentials } from "./sync/orchestrator.js";

/**
 * Planification (ÉCRITURE) — traduction d'une demande d'agent vers les
 * plateformes.
 *
 * Frontière : l'entrée ne reçoit que l'identifiant opaque `ATH-XXX` et la
 * source ; la résolution vers les comptes liés et le déchiffrement des
 * identifiants se font en Zone 1. Le résultat est *sanité* : jamais d'id
 * externe, jamais de nom réel, uniquement l'opaque + le récapitulatif de
 * la demande.
 *
 * MULTI-COACH : un `Planner` est CONSTRUIT pour UN `coachId` — il ne
 * résout que les `ATH-XXX` DE CE COACH (chaque coach porte SON
 * référentiel, `opaque_code` unique par coach).
 */

export interface LinkedAccount {
  source: string;
  platform_account_id: string;
  connection_id: string;
  external_id: string;
}

export interface PlanOutcomeRow {
  source: string;
  ok: boolean;
  message: string;
  date: string;
  name: string;
  /** Dry-run : rien n'a été écrit. */
  dryRun?: boolean;
  /** Dry-run : ce qui **serait** créé (jamais d'id externe). */
  preview?: string;
  /** Dry-run : notes/avertissements de validation (TH structuré). */
  advisories?: { notes: string[]; warnings: string[] };
}

export interface PlanOutcome {
  athleteId: string;
  alias: string;
  results: PlanOutcomeRow[];
  /** Renvoyé si l'opaque est inconnu (sans révéler d'identité). */
  note?: string;
}

/** Résultat d'une recherche de bibliothèque (sanité : références + titres, pas de PII). */
export interface LibraryOutcome {
  athleteId: string;
  alias: string;
  matches: ExerciseMatch[];
  /** Renvoyé si l'opaque est inconnu, ou si aucun compte de la source n'est lié. */
  note?: string;
}

export class Planner {
  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
    private readonly coachId: string,
  ) {}

  /** Résout `ATH-XXX` → fiche, DANS CE COACH (Zone 1 uniquement). */
  private resolveAthlete(opaqueCode: string): { id: string; alias: string } | null {
    return (
      this.db.raw
        .prepare("SELECT id, alias FROM athletes WHERE opaque_code = ? AND coach_id = ?")
        .get(opaqueCode, this.coachId) as { id: string; alias: string } | undefined
    ) ?? null;
  }

  /**
   * Comptes liés de la fiche (transitifs : `athlete_links` → `athletes`
   * scopé, `platform_accounts` → `platform_connections` scopé).
   */
  private linkedAccounts(athleteId: string): LinkedAccount[] {
    // Les connexions RÉVOQUÉES ne sont PAS lues (refresh_token jeté au
    // repos → aucune donnée ne transite) : le compte reste lié (ROUGE dans
    // l'UI) mais la lecture/écriture ne le tente pas (pas d'appel réseau,
    // pas d'erreur).
    return this.db.raw
      .prepare(
        `SELECT l.source, l.platform_account_id, pa.connection_id, pa.external_id
         FROM athlete_links l
         JOIN platform_accounts pa ON pa.id = l.platform_account_id
         JOIN platform_connections pc ON pc.id = pa.connection_id
         WHERE l.athlete_id = ? AND pc.revoked_at IS NULL`,
      )
      .all(athleteId) as LinkedAccount[];
  }

  /**
   * Planifie `plan` pour l'athlète désigné, sur la source demandée (ou toutes
   * les sources liées). Une source sans implémentation d'écriture renvoie un
   * motif de refus explicite, sans bloquer les autres.
   */
  async plan(opaqueCode: string, source: "all" | SourceId, plan: PlanInput): Promise<PlanOutcome> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) {
      return { athleteId: opaqueCode, alias: "", results: [], note: `Athlète inconnu : ${opaqueCode}` };
    }
    const linked = this.linkedAccounts(athlete.id);
    const targets = source === "all" ? linked : linked.filter((l) => l.source === source);

    const results: PlanOutcomeRow[] = [];
    for (const acc of targets) {
      const connector = registry.get(acc.source as SourceId);
      if (!connector.planWorkout) {
        results.push({ source: acc.source, ok: false, message: "Écriture non implémentée pour cette source.", date: plan.date, name: plan.name });
        continue;
      }
      try {
        const creds = await resolveLiveCredentials(this.db, this.masterKey, acc.connection_id);
        const res = await connector.planWorkout(creds, { externalId: acc.external_id, externalName: "" }, plan);
        results.push({
          source: acc.source,
          ok: res.ok,
          message: res.message,
          date: plan.date,
          name: plan.name,
          dryRun: res.dryRun,
          preview: res.preview,
          advisories: res.advisories,
        });
      } catch (e) {
        results.push({
          source: acc.source,
          ok: false,
          message: e instanceof Error ? e.message : "Erreur d'écriture.",
          date: plan.date,
          name: plan.name,
        });
      }
    }
    return { athleteId: opaqueCode, alias: athlete.alias, results };
  }

  /**
   * Recherche de BIBLIOTHÈQUE (la source demandée) — le « fait le lien » nom →
   * référence de la source avant une planification STRUCTURÉE. La bibliothèque
   * est celle du compte de la source LIÉ À L'ATHLÈTE :
   *  - TrainHeroic : celle du compte (donc du coach — y compris les exercices
   *    qu'il y a ajoutés) ;
   *  - Garmin : le catalogue EMBARQUÉ (statique — la même pour tous les
   *    comptes, zéro réseau) ;
   *  - Nolio : le catalogue `GET /library/exercises/` du compte.
   * L'agent liste, propose, le coach valide, l'agent soumet
   * (`planWorkout` avec `exercises`).
   */
  async searchLibrary(opaqueCode: string, source: SourceId, query: string, limit: number): Promise<LibraryOutcome> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) {
      return { athleteId: opaqueCode, alias: "", matches: [], note: `Athlète inconnu : ${opaqueCode}` };
    }
    const label = registry.get(source).label;
    const linked = this.linkedAccounts(athlete.id).filter((l) => l.source === source);
    if (linked.length === 0) {
      return {
        athleteId: opaqueCode,
        alias: athlete.alias,
        matches: [],
        note: `Aucun compte ${label} lié à cet athlète — la bibliothèque n'est pas accessible.`,
      };
    }
    const connector = registry.get(source);
    if (!connector.searchLibrary) {
      return {
        athleteId: opaqueCode,
        alias: athlete.alias,
        matches: [],
        note: `La source ${label} n'a pas de bibliothèque d'exercices.`,
      };
    }
    const seen = new Map<string, ExerciseMatch>();
    for (const acc of linked) {
      const creds = await resolveLiveCredentials(this.db, this.masterKey, acc.connection_id);
      const rows = await connector.searchLibrary(creds, query, limit);
      for (const r of rows) {
        const key = matchKey(r);
        if (!seen.has(key)) seen.set(key, r);
      }
    }
    return { athleteId: opaqueCode, alias: athlete.alias, matches: [...seen.values()].slice(0, limit) };
  }

  /**
   * **LISTE** les plans du compte de la source lié à la fiche (lecture) —
   * sert la **suppression de plan** de la UI Coach (le listing des plans du
   * client). La source doit implémenter `listPlans` (QuickCoach) : sinon, ou
   * sans compte lié, un **note** explicite (pas d'erreur). Renvoie
   * `[{ planId, title }]` (le `planId` = l'id plateforme, la cible de
   * `deletePlan`).
   */
  async listPlans(
    opaqueCode: string,
    source: SourceId,
  ): Promise<{ athleteId: string; alias: string; plans: PlanRef[]; note?: string }> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) {
      return { athleteId: opaqueCode, alias: "", plans: [], note: `Athlète inconnu : ${opaqueCode}` };
    }
    const acc = this.linkedAccounts(athlete.id).find((l) => l.source === source);
    const label = registry.get(source).label;
    if (!acc) {
      return { athleteId: opaqueCode, alias: athlete.alias, plans: [], note: `Aucun compte ${label} lié à cet athlète.` };
    }
    const connector = registry.get(source);
    if (!connector.listPlans) {
      return { athleteId: opaqueCode, alias: athlete.alias, plans: [], note: `La source ${label} n'a pas de listing de plans.` };
    }
    const creds = await resolveLiveCredentials(this.db, this.masterKey, acc.connection_id);
    const rows = await connector.listPlans(creds, { externalId: acc.external_id, externalName: "" });
    return { athleteId: opaqueCode, alias: athlete.alias, plans: rows };
  }

  /**
   * **SUPPRIME** un plan de la source (ÉCRITURE **destructive**) — la
   * **validation** (titre → `planId`, confirmation du demandeur) est faite
   * **en amont** (l'API privée, scopée au coach) : ici on ne fait que
   * résoudre la fiche → le compte lié → l'appel plateforme. La source doit
   * implémenter `deletePlan` (QuickCoach) : sinon, ou sans compte lié, un
   * message explicite (pas d'écriture).
   */
  async deletePlan(
    opaqueCode: string,
    source: SourceId,
    planId: string,
  ): Promise<{ athleteId: string; alias: string; ok: boolean; message: string }> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) {
      return { athleteId: opaqueCode, alias: "", ok: false, message: `Athlète inconnu : ${opaqueCode}` };
    }
    const acc = this.linkedAccounts(athlete.id).find((l) => l.source === source);
    const label = registry.get(source).label;
    if (!acc) {
      return { athleteId: opaqueCode, alias: athlete.alias, ok: false, message: `Aucun compte ${label} lié à cet athlète.` };
    }
    const connector = registry.get(source);
    if (!connector.deletePlan) {
      return { athleteId: opaqueCode, alias: athlete.alias, ok: false, message: `La source ${label} ne permet pas la suppression de plan.` };
    }
    const creds = await resolveLiveCredentials(this.db, this.masterKey, acc.connection_id);
    const res = await connector.deletePlan(creds, { externalId: acc.external_id, externalName: "" }, planId);
    return { athleteId: opaqueCode, alias: athlete.alias, ok: res.ok, message: res.message };
  }
}

/**
 * Clé de déduplication d'un résultat de bibliothèque, SPÉCIFIQUE À LA SOURCE
 * (les trois sources ne partagent PAS un id commun) :
 *  - TrainHeroic : `exerciseId` (numérique) ;
 *  - Garmin : `category` + `exerciseName` (clés du catalogue embarqué) ;
 *  - Nolio : `nolioExerciseId` (`exf_…`).
 */
function matchKey(m: ExerciseMatch): string {
  if (m.exerciseId != null) return "th:" + m.exerciseId;
  if (m.garminExercise) return "gm:" + m.garminExercise.category + ":" + m.garminExercise.exerciseName;
  if (m.nolioExerciseId) return "nolio:" + m.nolioExerciseId;
  if (m.quickcoachExerciseId) return "qc:" + m.quickcoachExerciseId;
  return "unknown:" + m.title;
}

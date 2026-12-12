import type { Db } from "./db/client.js";
import { registry } from "./connectors/registry.js";
import type { PlanInput } from "./connectors/contract.js";
import { loadConnectionCredentials } from "./sync/orchestrator.js";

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
}

export interface PlanOutcome {
  athleteId: string;
  alias: string;
  results: PlanOutcomeRow[];
  /** Renvoyé si l'opaque est inconnu (sans révéler d'identité). */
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
    return this.db.raw
      .prepare(
        `SELECT l.source, l.platform_account_id, pa.connection_id, pa.external_id
         FROM athlete_links l
         JOIN platform_accounts pa ON pa.id = l.platform_account_id
         WHERE l.athlete_id = ?`,
      )
      .all(athleteId) as LinkedAccount[];
  }

  /**
   * Planifie `plan` pour l'athlète désigné, sur la source demandée (ou toutes
   * les sources liées). Une source sans implémentation d'écriture renvoie un
   * motif de refus explicite, sans bloquer les autres.
   */
  async plan(opaqueCode: string, source: "all" | "nolio" | "trainheroic", plan: PlanInput): Promise<PlanOutcome> {
    const athlete = this.resolveAthlete(opaqueCode);
    if (!athlete) {
      return { athleteId: opaqueCode, alias: "", results: [], note: `Athlète inconnu : ${opaqueCode}` };
    }
    const linked = this.linkedAccounts(athlete.id);
    const targets = source === "all" ? linked : linked.filter((l) => l.source === source);

    const results: PlanOutcomeRow[] = [];
    for (const acc of targets) {
      const connector = registry.get(acc.source as "nolio" | "trainheroic");
      if (!connector.planWorkout) {
        results.push({ source: acc.source, ok: false, message: "Écriture non implémentée pour cette source.", date: plan.date, name: plan.name });
        continue;
      }
      try {
        const creds = loadConnectionCredentials(this.db, this.masterKey, acc.connection_id);
        const res = await connector.planWorkout(creds, { externalId: acc.external_id, externalName: "" }, plan);
        results.push({ source: acc.source, ok: res.ok, message: res.message, date: plan.date, name: plan.name });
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
}

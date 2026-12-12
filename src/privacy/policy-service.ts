import { randomUUID } from "node:crypto";
import type { Db } from "../db/client.js";
import type { FieldClassification, FieldManifestEntry } from "../connectors/contract.js";
import { registry } from "../connectors/registry.js";
import { HARD_BLOCKED_ALWAYS } from "../connectors/contract.js";

/**
 * Graine la politique globale d'un coach à partir des manifestes
 * (y compris les `hard_blocked`, jamais exposables) — IDEMPOTENT et
 * NON DESTRUCTIF : seules les lignes MANQUANTES sont créées ; l'état du
 * coach (ses toggles) est jamais réinitialisé.
 *
 * Appelé à la création d'un coach (API admin) : la politique globale de
 * CE coach part « standard exposés, sensibles masqués par défaut » —
 * jamais de fuite par omission.
 */
export function seedCoachGlobalDefaults(raw: import("better-sqlite3").Database, coachId: string): void {
  for (const c of registry.list()) {
    for (const field of [...HARD_BLOCKED_ALWAYS, ...c.fieldManifest]) {
      const existing = raw
        .prepare(
          `SELECT 1 FROM field_exposure_policies
           WHERE coach_id = ? AND scope = 'global' AND source = ? AND field_key = ?`,
        )
        .get(coachId, c.id, field.key);
      if (existing) continue;
      raw
        .prepare(
          `INSERT INTO field_exposure_policies (id, coach_id, scope, athlete_id, source, field_key, is_exposed, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), coachId, "global", null, c.id, field.key, field.classification === "standard" ? 1 : 0, Date.now());
    }
  }
}

export interface FieldState {
  source: string;
  fieldKey: string;
  label: string;
  category: "workouts" | "metrics" | "comments";
  classification: FieldClassification;
  riskNote?: string;
  isExposed: 0 | 1;
  /** Provenance effective de la valeur (global ou athlète). */
  effectiveScope: "global" | "athlete";
}

export class SensitiveFieldError extends Error {}

interface PolicyRow {
  source: string;
  field_key: string;
  is_exposed: 0 | 1;
  scope: string;
}

/**
 * Registre de gouvernance champ par champ — SCOPÉ PAR COACH.
 *
 * - `scope = 'global'` : la politique globale DE CE COACH (ses athlètes).
 * - `scope = 'athlete'` : surcharge par athlète (prioritaire).
 *
 * Confidentialité par défaut (protection des données de santé/identité —
 * Loi 25 (Québec), RGPD, HIPAA, … sont des exemples de lois qui convergent
 * vers le même objectif) : tout champ `sensitive_hidden_by_default` est
 * créé à `is_exposed = 0` ; le passer à 1 exige un horodatage de
 * confirmation (la modale d'avertissement UI).
 * Les `hard_blocked` sont structurellement inexportables : même une ligne
 * `is_exposed = 1` ne peut jamais les faire franchir le filtre.
 *
 * MULTI-COACH : chaque `coach` a SA politique (les `scope='global'` sont
 * par-coach). Un `PolicyService` est CONSTRUIT pour UN `coachId` — il ne
 * voit que les lignes de ce coach.
 */
export class PolicyService {
  constructor(
    private readonly db: Db,
    private readonly coachId: string,
  ) {}

  /** Tous les champs connus : manifestes des connecteurs + blocs structurels. */
  private allFieldDefs(): FieldManifestEntry[] {
    return [...HARD_BLOCKED_ALWAYS, ...registry.list().flatMap((c) => c.fieldManifest)];
  }

  /** Graine la politique globale DE CE COACH (idempotent, non destructif). */
  seedGlobalDefaults(): void {
    seedCoachGlobalDefaults(this.db.raw, this.coachId);
  }

  private upsertPolicy(scope: "global" | "athlete", athleteId: string | null, source: string, fieldKey: string, isExposed: 0 | 1): void {
    if (scope === "athlete" && !athleteId) {
      throw new Error("athlete_id requis pour un scope athlète.");
    }
    const raw = this.db.raw;
    // `IS` = « is not distinct from » : correspondance exacte, NULL (global)
    // ou UUID (surcharge) — pas de branchement conditionnel fragile.
    const existing = raw
      .prepare(
        `SELECT id FROM field_exposure_policies
         WHERE coach_id = ? AND scope = ? AND source = ? AND field_key = ? AND athlete_id IS ?`,
      )
      .get(this.coachId, scope, source, fieldKey, athleteId) as { id: string } | undefined;
    if (existing) {
      raw
        .prepare("UPDATE field_exposure_policies SET is_exposed = ?, updated_at = ? WHERE id = ?")
        .run(isExposed, Date.now(), existing.id);
    } else {
      raw
        .prepare(
          `INSERT INTO field_exposure_policies (id, coach_id, scope, athlete_id, source, field_key, is_exposed, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          this.coachId,
          scope,
          scope === "athlete" ? athleteId : null,
          source,
          fieldKey,
          isExposed,
          Date.now(),
        );
    }
  }

  /**
   * Change l'exposition d'un champ.
   * - `hard_blocked` : refusé structurellement.
   * - `sensitive_hidden_by_default` → passage à 1 : `acknowledged` requis
   *   (confirmation de la modale d'avertissement).
   */
  setExposure(input: {
    scope: "global" | "athlete";
    athleteId?: string;
    source: string;
    fieldKey: string;
    isExposed: 0 | 1;
    acknowledged?: boolean;
  }): void {
    if (input.scope === "athlete" && !input.athleteId) {
      throw new Error("athlete_id requis pour un scope athlète.");
    }
    const field = this.allFieldDefs().find((f) => f.key === input.fieldKey);
    if (!field) throw new Error(`Champ inconnu : ${input.fieldKey}`);
    if (field.classification === "hard_blocked") {
      throw new Error(
        `Le champ ${input.fieldKey} est bloqué structurellement (PII/GPS/secrets) et ne peut jamais être exposé.`,
      );
    }
    if (input.isExposed === 1 && field.classification === "sensitive_hidden_by_default" && !input.acknowledged) {
      throw new SensitiveFieldError(
        "Avertissement requis : ce champ est sensible (données de santé). Le coach doit confirmer l'avertissement.",
      );
    }
    this.upsertPolicy(input.scope, input.scope === "athlete" ? input.athleteId ?? null : null, input.source, input.fieldKey, input.isExposed);
    if (input.isExposed === 1 && field.classification === "sensitive_hidden_by_default") {
      // Trace de l'acquittement (audit de la confirmation du coach).
      this.db.raw
        .prepare(
          `UPDATE field_exposure_policies SET acknowledged_at = ?
           WHERE coach_id = ? AND scope = ? AND source = ? AND field_key = ? AND athlete_id IS ?`,
        )
        .run(Date.now(), this.coachId, input.scope, input.source, input.fieldKey, input.scope === "athlete" ? input.athleteId : null);
    }
  }

  /**
   * État effectif d'un champ : la surcharge athlète l'emporte sur le global
   * (les DEUX dans ce coach).
   */
  effectiveState(athleteId: string | null, source: string, fieldKey: string): FieldState {
    let row: { is_exposed: 0 | 1; scope: string } | undefined;
    if (athleteId) {
      row = this.db.raw
        .prepare(
          `SELECT is_exposed, scope FROM field_exposure_policies
           WHERE coach_id = ? AND scope = 'athlete' AND athlete_id = ? AND source = ? AND field_key = ?`,
        )
        .get(this.coachId, athleteId, source, fieldKey) as { is_exposed: 0 | 1; scope: string } | undefined;
    }
    if (!row) {
      row = this.db.raw
        .prepare(
          `SELECT is_exposed, scope FROM field_exposure_policies
           WHERE coach_id = ? AND scope = 'global' AND source = ? AND field_key = ?`,
        )
        .get(this.coachId, source, fieldKey) as { is_exposed: 0 | 1; scope: string } | undefined;
    }
    const field = this.allFieldDefs().find((f) => f.key === fieldKey);
    return {
      source,
      fieldKey,
      label: field?.label ?? fieldKey,
      category: field?.category ?? "comments",
      classification: field?.classification ?? "sensitive_hidden_by_default",
      riskNote: field?.riskNote,
      isExposed: row?.is_exposed ?? 0,
      effectiveScope: (row?.scope as "global" | "athlete") ?? "global",
    };
  }

  /**
   * Le filtre appelle `isExposed` pour chaque (source, fieldKey) pertinent.
   * Retourne toujours 0 pour les `hard_blocked`, même si une ligne
   * `is_exposed = 1` erronée existait dans la base.
   */
  isExposed(athleteId: string | null, source: string, fieldKey: string): 0 | 1 {
    const field = this.allFieldDefs().find((f) => f.key === fieldKey);
    if (field?.classification === "hard_blocked") return 0;
    return this.effectiveState(athleteId, source, fieldKey).isExposed;
  }

  /** Vue complète pour l'UI Coach : global (de ce coach) ou surcharge athlète. */
  listForView(input: { scope: "global" | "athlete"; athleteId?: string }): FieldState[] {
    if (input.scope === "athlete") {
      if (!input.athleteId) throw new Error("athleteId requis pour un scope athlète.");
      // Vue par athlète = état EFFECTIF de TOUS les champs de toutes les
      // sources : la surcharge athlète l'emporte s'il y en a une, sinon le
      // défaut global (de ce coach) s'affiche.
      const out: FieldState[] = [];
      for (const source of registry.list().map((c) => c.id)) {
        for (const f of this.fieldsForSource(source)) {
          out.push(this.effectiveState(input.athleteId, source, f.key));
        }
      }
      return out;
    }
    const rows = this.db.raw
      .prepare(
        `SELECT source, field_key, is_exposed, scope
         FROM field_exposure_policies
         WHERE coach_id = ? AND scope = 'global'
         ORDER BY source, field_key`,
      )
      .all(this.coachId) as PolicyRow[];
    return rows.map((r) => this.toFieldState(r));
  }

  private toFieldState(r: PolicyRow): FieldState {
    const field = this.allFieldDefs().find((f) => f.key === r.field_key);
    return {
      source: r.source,
      fieldKey: r.field_key,
      label: field?.label ?? r.field_key,
      category: field?.category ?? "comments",
      classification: field?.classification ?? "sensitive_hidden_by_default",
      riskNote: field?.riskNote,
      isExposed: r.is_exposed,
      effectiveScope: (r.scope as "global" | "athlete") ?? "global",
    };
  }

  /** Manifestes bruts (pour l'UI : liste des sources + catégories). */
  manifests(): FieldManifestEntry[][] {
    return registry.list().map((c) => c.fieldManifest);
  }

  /** Champs connus d'une source (manifeste connecteur + blocs structurels). */
  fieldsForSource(source: string): FieldManifestEntry[] {
    const connector = registry.list().find((c) => c.id === source);
    return [...HARD_BLOCKED_ALWAYS, ...(connector?.fieldManifest ?? [])];
  }
}

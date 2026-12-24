import type { Db } from "./db/client.js";
import { registry } from "./connectors/registry.js";
import type { HistoryQuery, SourceId } from "./connectors/contract.js";
import { resolveLiveCredentials } from "./sync/orchestrator.js";
import { PolicyService } from "./privacy/policy-service.js";
import { scrubRawResponse } from "./privacy/scrub.js";
import type {
  AthleteMainLiftPRs,
  AthleteWorkingMax,
  ExerciseHistoryDetail,
} from "@trainheroic-unofficial/js";

/**
 * Lecteur d'HISTORIQUE d'entraînement (Zone 2, lecture LIVE) —
 * `halex_get_training_history`.
 *
 * Au-delà de la fenêtre de lecture en direct (`halex_get_workouts`), lit
 * l'historique complet d'un compte de la plateforme (par exercice,
 * records, rapports) via l'API native (SDK). SCOPÉ PAR COACH (comme le
 * `Planner` / la `PassthroughGateway`) : un `HistoryReader` est CONSTRUIT
 * pour UN `coachId` — il ne résout que les `ATH-XXX` DE CE COACH.
 *
 * Frontière de confidentialité (avant Zone 2) :
 *  - résolution `ATH-XXX` → compte lié + credentials (Zone 1) ;
 *  - FAÇONNAGE : seule une whitelist de champs sportifs franchit
 *    (jamais d'id externe `teamId`/`programWorkoutId`/`savedWorkoutSet…`,
 *    jamais de nom réel) ;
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
  /** `exercise` : l'historique d'un exercice. */
  exercise?: { id: number; title: string; sessions: HistoryExerciseSession[]; personalRecords: HistoryPersonalRecord[] };
  /** `records` : records personnels (working max + PR / 1RM). */
  records?: { workingMaxes: HistoryWorkingMax[]; mainLiftPRs: HistoryMainLiftPR[] };
  /** `analytics` : rapport (readiness / training-summary / lift-progress). */
  analytics?: { metric: string; data: unknown };
  /** Note lisible (aucune donnée : ex. fenêtre vide). */
  note?: string;
}

/**
 * Colonnes d'identité des rapports bruts (analytics) : retirées AVANT
 * Zone 2 — le rapport porte les ids externes + les noms des athlètes du
 * scope (User Id, First Name, Last Name, e-mail) : jamais renvoyés.
 */
const IDENTITY_ROW_KEYS = new Set([
  "user_id",
  "userId",
  "user_ids",
  "id",
  "guid",
  "garminGUID",
  "name",
  "name_first",
  "name_last",
  "first_name",
  "last_name",
  "full_name",
  "fullName",
  "userName",
  "username",
  "email",
  "email_address",
  "phone",
]);

/** Retire récursivement les colonnes d'identité (sans muter l'entrée). */
function stripIdentityRows(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((n) => stripIdentityRows(n));
  if (node === null || typeof node !== "object") return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (IDENTITY_ROW_KEYS.has(k)) continue;
    out[k] = stripIdentityRows(v);
  }
  return out;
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
    const connector = registry.get(source as SourceId);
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

    // 2. Compte lié de cette source (Zone 1). Les connexions RÉVOQUÉES ne
    //    sont PAS lues (refresh_token jetée au repos → aucune donnée ne
    //    transite) : le compte reste lié (ROUGE dans l'UI) mais la lecture
    //    ne le tente pas (pas d'appel réseau, pas d'erreur).
    const link = this.db.raw
      .prepare(
        `SELECT a.external_id, a.connection_id
         FROM athlete_links l
         JOIN platform_accounts a ON a.id = l.platform_account_id
         JOIN platform_connections pc ON pc.id = a.connection_id
         WHERE l.athlete_id = ? AND l.source = ? AND pc.revoked_at IS NULL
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

    // 3. Credentials (Zone 1, mémoire uniquement) — « live » : le mode SSO
    //    sans mot de passe porte un `access_token` résolu (refresh silencieux).
    const creds = await resolveLiveCredentials(this.db, this.masterKey, link.connection_id);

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

    switch (kind) {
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
        // Les rapports bruts portent les colonnes d'identité (User Id,
        // prénoms/noms, e-mail) — retirées AVANT Zone 2 (le scope athlète est
        // déjà imposé par le connecteur ; l'épureur final reste en filet).
        const scrub = scrubRawResponse(stripIdentityRows(raw), {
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

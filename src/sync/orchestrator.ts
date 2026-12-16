import { randomUUID } from "node:crypto";
import type { Db } from "../db/client.js";
import { decryptCredentials } from "../crypto/vault.js";
import { registry } from "../connectors/registry.js";
import type { PlatformConnector } from "../connectors/contract.js";

/**
 * Synchronisation manuelle / planifiée des plateformes vers SQLite.
 *
 * - Déchiffre les identifiants (Zone 1 uniquement),
 * - upsert les comptes (`platform_accounts`),
 * - upsert les séances (`workouts`) en conservant la provenance `source`,
 * - upsert les métriques (`metrics`),
 * - trace `last_sync_at` / `last_sync_error` (jamais de secret dans le message).
 */

/**
 * Horizon de planification (jours) : les séances PLANIFIÉES (à date future)
 * sont lues jusqu'à `today + N` (au-delà des 90 j de passé).
 */
const PLANNING_HORIZON_DAYS = 30;

/** Date d'aujourd'hui + N jours (YYYY-MM-DD). */
function isoDaysFromNow(n: number): string {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

export interface SyncResult {
  connectionId: string;
  source: string;
  accounts: number;
  workouts: number;
  metrics: number;
  syncedAt: number;
}

export class SyncOrchestrator {
  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
  ) {}

  /**
   * Synchronise la connexion donnée. Fenêtre par défaut (à l'absence de
   * `window`) : les SÉANCES s'étendent sur `[today-90d, today + horizon de
   * planification]` — le futur est inclus pour ingérer les séances
   * PLANIFIÉES (le « futur ») ; les MÉTRIQUES restent sur `[today-90d, today]`
   * (pas de valeurs quotidiennes futures). `creds` : identifiants en clair,
   * uniquement en mémoire (jamais persistés en clair — le ciphertext est le
   * seul support de repos).
   */
  async syncConnection(
    connectionId: string,
    creds: Record<string, string>,
    window?: { startDate: string; endDate: string },
  ): Promise<SyncResult> {
    const conn = this.db.raw
      .prepare("SELECT id, source FROM platform_connections WHERE id = ?")
      .get(connectionId) as { id: string; source: string } | undefined;
    if (!conn) throw new Error("Connexion introuvable.");
    const connector: PlatformConnector = registry.get(conn.source as "nolio" | "trainheroic");

    const todayIso = new Date().toISOString().slice(0, 10);
    const startIso = window?.startDate ?? new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    // Séances : horizon de planification (futur) ; métriques : passé seul.
    const workoutsWin = window ?? { startDate: startIso, endDate: isoDaysFromNow(PLANNING_HORIZON_DAYS) };
    const metricsWin = window ?? { startDate: startIso, endDate: todayIso };

    // 1. Comptes (upsert par external_id).
    const accounts = await connector.listAccounts(creds);
    for (const acc of accounts) {
      this.upsertAccount(conn.id, conn.source, acc);
    }

    // 2. Séances + métriques par compte — comptes UNIQUES : un compte lié à
    //    plusieurs fiches doit être lu UNE fois (pas une fois par lien).
    let workouts = 0;
    let metrics = 0;
    const linked = this.db.raw
      .prepare(
        `SELECT DISTINCT a.id, a.external_id FROM platform_accounts a
         JOIN athlete_links l ON l.platform_account_id = a.id
         WHERE a.connection_id = ?`,
      )
      .all(conn.id) as { id: string; external_id: string }[];

    for (const acc of linked) {
      const ref = { externalId: acc.external_id, externalName: "" };
      try {
        const workoutsRows = await connector.fetchWorkouts(creds, ref, workoutsWin);
        for (const w of workoutsRows) {
          this.upsertWorkout(acc.id, conn.source, w);
          workouts++;
        }
        const metricsRows = await connector.fetchMetrics(creds, ref, metricsWin);
        for (const m of metricsRows) {
          this.upsertMetric(acc.id, conn.source, m);
          metrics++;
        }
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        this.db.raw
          .prepare("UPDATE platform_connections SET last_sync_error = ? WHERE id = ?")
          .run(msg.slice(0, 500), conn.id);
        throw e;
      }
    }

    this.db.raw
      .prepare("UPDATE platform_connections SET last_sync_at = ?, last_sync_error = NULL WHERE id = ?")
      .run(Date.now(), conn.id);
    return {
      connectionId: conn.id,
      source: conn.source,
      accounts: accounts.length,
      workouts,
      metrics,
      syncedAt: Date.now(),
    };
  }

  private upsertAccount(connectionId: string, source: string, acc: { externalId: string; externalName: string }): void {
    const raw = this.db.raw;
    const existing = raw
      .prepare("SELECT id FROM platform_accounts WHERE connection_id = ? AND external_id = ?")
      .get(connectionId, acc.externalId) as { id: string } | undefined;
    if (existing) {
      raw
        .prepare("UPDATE platform_accounts SET external_name = ?, last_synced_at = ? WHERE id = ?")
        .run(acc.externalName, Date.now(), existing.id);
    } else {
      raw
        .prepare(
          `INSERT INTO platform_accounts (id, connection_id, external_id, external_name, source, last_synced_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), connectionId, acc.externalId, acc.externalName, source, Date.now());
    }
  }

  private upsertWorkout(
    accountId: string,
    source: string,
    w: {
      externalWorkoutId: string;
      date: string;
      title: string;
      summary: Record<string, unknown>;
      detail: Record<string, unknown> | null;
      durationMin: number | null;
      comments?: string;
    },
  ): void {
    const raw = this.db.raw;
    const existing = raw
      .prepare("SELECT id FROM workouts WHERE platform_account_id = ? AND source = ? AND external_workout_id = ?")
      .get(accountId, source, w.externalWorkoutId) as { id: string } | undefined;
    if (existing) {
      raw
        .prepare(
          `UPDATE workouts SET date = ?, title = ?, summary_json = ?, detail_json = ?, comments = ?, duration_min = ?, recorded_at = ?
           WHERE id = ?`,
        )
        .run(
          w.date,
          w.title,
          JSON.stringify(w.summary),
          w.detail ? JSON.stringify(w.detail) : null,
          w.comments ?? null,
          w.durationMin,
          Date.now(),
          existing.id,
        );
    } else {
      raw
        .prepare(
          `INSERT INTO workouts (id, source, platform_account_id, external_workout_id, date, title, summary_json, detail_json, comments, duration_min, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          randomUUID(),
          source,
          accountId,
          w.externalWorkoutId,
          w.date,
          w.title,
          JSON.stringify(w.summary),
          w.detail ? JSON.stringify(w.detail) : null,
          w.comments ?? null,
          w.durationMin,
          Date.now(),
        );
    }
  }

  private upsertMetric(
    accountId: string,
    source: string,
    m: { date: string; values: Record<string, number | string | null> },
  ): void {
    const raw = this.db.raw;
    const existing = raw
      .prepare("SELECT id FROM metrics WHERE platform_account_id = ? AND source = ? AND date = ?")
      .get(accountId, source, m.date) as { id: string } | undefined;
    if (existing) {
      raw
        .prepare("UPDATE metrics SET values_json = ?, recorded_at = ? WHERE id = ?")
        .run(JSON.stringify(m.values), Date.now(), existing.id);
    } else {
      raw
        .prepare(
          `INSERT INTO metrics (id, source, platform_account_id, date, values_json, recorded_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(randomUUID(), source, accountId, m.date, JSON.stringify(m.values), Date.now());
    }
  }
}

export function loadConnectionCredentials(
  db: Db,
  masterKey: string,
  connectionId: string,
): Record<string, string> {
  const row = db.raw
    .prepare("SELECT credentials_ciphertext FROM platform_connections WHERE id = ?")
    .get(connectionId) as { credentials_ciphertext: string } | undefined;
  if (!row) throw new Error("Connexion introuvable.");
  return decryptCredentials(row.credentials_ciphertext, masterKey);
}

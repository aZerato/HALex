import { randomUUID } from "node:crypto";
import type { Db } from "../db/client.js";
import { decryptCredentials } from "../crypto/vault.js";
import { registry } from "../connectors/registry.js";
import type { PlatformConnector } from "../connectors/contract.js";

/**
 * Vérification de connexion (COMPTES) — lecture LIVE, sans copie locale.
 *
 * HALex n'ingère PLUS de séances ni de métriques : les lectures (MCP / API)
 * sont LIVE, derrière le pare-feu (`src/privacy/filter.ts`). La seule donnée
 * persistée ici est la liste des comptes découverts (`platform_accounts`) —
 * elle porte les `external_id` nécessaires à la liaison ATH-XXX et aux
 * lectures en direct.
 *
 * - Déchiffre les identifiants (Zone 1 uniquement),
 * - upsert les comptes (`platform_accounts`),
 * - trace `last_sync_at` / `last_sync_error` (jamais de secret dans le message).
 */

export interface SyncResult {
  connectionId: string;
  source: string;
  accounts: number;
  syncedAt: number;
}

export class SyncOrchestrator {
  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
  ) {}

  /**
   * Vérifie la connexion donnée : les identifiants fonctionnent (la plateforme
   * répond) et les comptes découverts sont upsertés. `creds` : identifiants
   * en clair, uniquement en mémoire (jamais persistés en clair — le
   * ciphertext est le seul support de repos).
   *
   * UN SEUL PASSE `listAccounts` COUVRE TOUT (pas de verbe « tester » ni
   * « check par compte » séparés) :
   *  - les credentials sont valides (la plateforme répond au `listAccounts`) ;
   *  - les comptes découverts sont upsertés ;
   *  - le statut des comptes LIÉS est rafraîchi sur le MÊME passage
   *    (`last_check_at` / `last_check_ok`) : présent dans la liste fraîche = 1,
   *    absent = 0 — c'est la pastille verte/rouge de l'UI Coach.
   */
  async syncConnection(
    connectionId: string,
    creds: Record<string, string>,
  ): Promise<SyncResult> {
    const conn = this.db.raw
      .prepare("SELECT id, source FROM platform_connections WHERE id = ?")
      .get(connectionId) as { id: string; source: string } | undefined;
    if (!conn) throw new Error("Connexion introuvable.");
    const connector: PlatformConnector = registry.get(conn.source as "nolio" | "trainheroic");

    // Comptes (upsert par external_id) — la « vérification » est la liste
    // des comptes que les identifiants donnent droit à voir.
    let accounts: { externalId: string; externalName: string }[];
    try {
      accounts = await connector.listAccounts(creds);
      for (const acc of accounts) {
        this.upsertAccount(conn.id, conn.source, acc);
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      this.db.raw
        .prepare("UPDATE platform_connections SET last_sync_error = ? WHERE id = ?")
        .run(msg.slice(0, 500), conn.id);
      throw e;
    }

    const now = Date.now();
    // Statut des comptes liés : présence dans la liste fraîche (MÊME passage).
    const present = new Set(accounts.map((a) => a.externalId));
    const linked = this.db.raw
      .prepare(
        `SELECT pa.id, pa.external_id
         FROM platform_accounts pa
         JOIN athlete_links l ON l.platform_account_id = pa.id
         WHERE pa.connection_id = ?`,
      )
      .all(conn.id) as { id: string; external_id: string }[];
    for (const row of linked) {
      this.db.raw
        .prepare("UPDATE platform_accounts SET last_check_at = ?, last_check_ok = ? WHERE id = ?")
        .run(now, present.has(row.external_id) ? 1 : 0, row.id);
    }

    this.db.raw
      .prepare("UPDATE platform_connections SET last_sync_at = ?, last_sync_error = NULL WHERE id = ?")
      .run(now, conn.id);
    return {
      connectionId: conn.id,
      source: conn.source,
      accounts: accounts.length,
      syncedAt: now,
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
}

/**
 * Déchiffre les credentials d'une connexion (Zone 1, mémoire uniquement).
 * Consommés par : le pare-feu (lectures LIVE), le `Planner`, le
 * `HistoryReader`, le passthrough et l'app (test de connexion).
 */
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

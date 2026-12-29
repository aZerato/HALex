import { randomUUID } from "node:crypto";
import type { Db } from "../db/client.js";
import { decryptCredentials, encryptCredentials } from "../crypto/vault.js";
import { registry } from "../connectors/registry.js";
import type { PlatformConnector, SourceId } from "../connectors/contract.js";
import { isMockSource } from "../config-loader.js";
import { endpointsForBaseUrl, refreshDiToken, type SsoTokens } from "../connectors/garmin/sso.js";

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
    const connector: PlatformConnector = registry.get(conn.source as SourceId);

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

/**
 * Credentials « live » d'une connexion — le point d'étouffement UNIQUE par
 * lequel les credentials déchiffrés atteignent les connecteurs.
 *
 * Pour le **mode SSO SANS MOT DE PASSE** (Garmin, `refresh_token`) : ajoute
 * à l'objet déchiffré un `access_token` VALIDE — en mémoire (cache par
 * `connectionId`), obtenu par RAFRAÎCHISSEMENT SILENCIEUX du DI
 * (`grant_type=refresh_token`, `src/connectors/garmin/sso.ts`) : pas de
 * login, pas de username, pas de mot de passe — la session tient du
 * `refresh_token` persisté (chiffré), et survit aux redémarrages.
 *
 * ROTATION : si le serveur DI remplace le `refresh_token` au rafraîchissement
 * (l'ancien est mort), la ligne de connexion est RE-CHIFFRÉE avec la
 * nouvelle valeur (les autres fields ne changent pas). C'est le SEUL endroit
 * où un token rotatif est ré-écrit — le connecteur est pur.
 *
 * Les autres modes/sources : les credentials déchiffrés tels quels
 * (le mode e-mail+mdp garde sa session de login ; la clé API son échange).
 */
const liveTokens = new Map<string, SsoTokens>();

/**
 * Graine le cache « live » d'une connexion (le lien temporaire, juste après
 * le 1er login : évite un 2ᵉ échange DI immédiat au sync qui suit).
 */
export function seedLiveTokens(connectionId: string, tokens: SsoTokens): void {
  liveTokens.set(connectionId, tokens);
}

/**
 * Purge le cache « live » d'une connexion — à appeler quand la connexion ne
 * doit plus produire de données (RÉVOCATION auto-service) : sans ça, un
 * `access_token` déjà échangé en mémoire pourrait survivre au jet du
 * `refresh_token` au repos et faire transiter des données « après » la
 * révocation.
 */
export function clearLiveTokens(connectionId: string): void {
  liveTokens.delete(connectionId);
}

/**
 * Garmin SSO — après le 1er login abouti (la vérification d'office), JETTE
 * l'e-mail + le mot de passe et ne persiste QUE le `refresh_token` DI
 * (chiffré AES-256-GCM, même master key) : la ligne converge vers le mode
 * lien temporaire — la session tient ensuite du rafraîchissement silencieux
 * du DI (pas de re-login, survit aux redémarrages). Graine le cache « live »
 * : le sync qui suit ne refait PAS d'échange DI.
 *
 * Forme persistée : `{ refresh_token, client_id, base_url }` — la MÊME forme
 * que le mode lien temporaire (déjà persistée par `POST /garmin-link`).
 */
export function persistGarminRefreshOnly(
  db: Db,
  masterKey: string,
  connectionId: string,
  tokens: SsoTokens,
  baseUrl: string,
): void {
  const creds: Record<string, string> = {
    refresh_token: tokens.refreshToken,
    client_id: tokens.clientId,
    base_url: baseUrl,
  };
  db.raw
    .prepare("UPDATE platform_connections SET credentials_ciphertext = ? WHERE id = ?")
    .run(encryptCredentials(creds, masterKey), connectionId);
  seedLiveTokens(connectionId, tokens);
}

/**
 * QuickCoach — après la CAPTURE aboutie (la vérification d'office), JETTE
 * l'e-mail + le code et ne persiste QUE le
 * `autologin_token` (chiffré AES-256-GCM, même master key) : la ligne
 * converge vers la forme persistée — la session tient du `autologin_token`
 * (pas de re-login, survit aux redémarrages — le resume est
 * `twoFactor.loginByAutoLoginToken`). Identique au mode lien temporaire Garmin.
 *
 * Forme persistée : `{ autologin_token, base_url }`.
 */
export function persistQuickCoachToken(
  db: Db,
  masterKey: string,
  connectionId: string,
  autologinToken: string,
  baseUrl: string,
): void {
  const creds: Record<string, string> = {
    autologin_token: autologinToken,
    base_url: baseUrl,
  };
  db.raw
    .prepare("UPDATE platform_connections SET credentials_ciphertext = ? WHERE id = ?")
    .run(encryptCredentials(creds, masterKey), connectionId);
}

export async function resolveLiveCredentials(
  db: Db,
  masterKey: string,
  connectionId: string,
): Promise<Record<string, string>> {
  const creds = loadConnectionCredentials(db, masterKey, connectionId);
  const conn = db.raw
    .prepare("SELECT source FROM platform_connections WHERE id = ?")
    .get(connectionId) as { source: string } | undefined;
  if (!conn || conn.source !== "garmin" || creds.api_key || !creds.refresh_token) return creds;
  // Brouillon : pas de réseau (token factice) — l'autorité est la clé env,
  // comme partout.
  if (isMockSource("garmin")) {
    return { ...creds, access_token: creds.access_token ?? "mock-access-token" };
  }
  const cached = liveTokens.get(connectionId);
  if (cached && cached.expiresAt > Date.now() + 60_000) {
    return { ...creds, access_token: cached.accessToken };
  }
  const tokens = await refreshDiToken(endpointsForBaseUrl(creds.base_url ?? ""), creds.client_id ?? "", creds.refresh_token);
  liveTokens.set(connectionId, tokens);
  // Rotation : le `refresh_token` persisté est mort — re-chiffrement de la
  // ligne (AES-256-GCM, même master key ; jamais de token en clair au repos).
  if (tokens.refreshToken !== creds.refresh_token) {
    const updated: Record<string, string> = { ...creds, refresh_token: tokens.refreshToken, client_id: tokens.clientId };
    db.raw
      .prepare("UPDATE platform_connections SET credentials_ciphertext = ? WHERE id = ?")
      .run(encryptCredentials(updated, masterKey), connectionId);
    return { ...updated, access_token: tokens.accessToken };
  }
  return { ...creds, access_token: tokens.accessToken };
}

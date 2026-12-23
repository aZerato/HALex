import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

/**
 * Ouverture du fichier SQLite local + création idempotente des tables.
 *
 * HALex est un agrégateur : le schéma est appliqué directement
 * (CREATE TABLE IF NOT EXISTS) sans moteur de migrations, afin de rester
 * 100% autonome (aucune dépendance externe). Le driver Drizzle est
 * `better-sqlite3` (synchron, natif).
 */
export interface Db {
  db: BetterSQLite3Database<typeof schema>;
  raw: Database.Database;
}

export function openDb(dbPath: string): Db {
  const dir = path.dirname(path.resolve(dbPath));
  fs.mkdirSync(dir, { recursive: true });
  let raw: Database.Database;
  try {
    raw = new Database(dbPath);
  } catch (e) {
    // SQLITE_CANTOPEN (typ. « unable to open database file ») : en container,
    // c'est l'écrasement des droits — le processus (user `node`) ne peut pas
    // écrire dans le dossier de la base (bind-mount root:root auto-créé par
    // Docker, ou dossier copié d'un autre uid). Message actionnable.
    throw new Error(
      `Base SQLite inaccessible : ${dbPath} — dossier non créable/non accessible par le processus (droits de fichiers). ` +
        `En Docker : utiliser le volume nommé du compose (ou, en bind-mount, chown le dossier au user du conteneur) ` +
        `et vérifier l'espace disque. (${e instanceof Error ? e.message : String(e)})`,
    );
  }
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  applySchema(raw);
  const db = drizzle(raw, { schema });
  return { db, raw };
}

/** `coach_id` existe-t-il sur `table` ? (garde-fou des indexes multi-coach) */
function hasColumnLocal(raw: Database.Database, table: string, col: string): boolean {
  const exists = raw
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { name: string } | undefined;
  if (!exists) return false;
  const cols = raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return cols.some((c) => c.name === col);
}

function applySchema(raw: Database.Database): void {
  // `coaches` d'abord : les trois tables scopées la référencent (FK).
  raw.exec(`
    CREATE TABLE IF NOT EXISTS coaches (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      is_admin INTEGER NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1,
      password_hash TEXT NOT NULL,
      mfa_required INTEGER NOT NULL DEFAULT 0,
      totp_secret TEXT,
      mcp_api_key_hash TEXT,
      mcp_key_created_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS athletes (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL REFERENCES coaches(id) ON DELETE CASCADE,
      real_name TEXT NOT NULL,
      alias TEXT NOT NULL,
      opaque_code TEXT NOT NULL,
      coach_notes TEXT,
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS platform_connections (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL REFERENCES coaches(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      label TEXT NOT NULL,
      credentials_ciphertext TEXT NOT NULL,
      last_sync_at INTEGER,
      last_sync_error TEXT,
      /* RÉVOCATION (auto-service, Garmin SSO) : horodatage de la révocation
         par l'ATHLÈTE (page /garmin-revoke). NULL = non révoqué. La
         connexion PERSISTE (le compte reste visible ROUGE « Révoqué » dans
         l'UI) mais la refresh_token est JETÉE au repos (re-chiffrage vide)
         → plus aucune donnée ne transite. Le « Supprimer » (suppression de
         la fiche/connexion) reste le purge total. */
      revoked_at INTEGER,
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS platform_accounts (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES platform_connections(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      external_name TEXT NOT NULL,
      source TEXT NOT NULL,
      last_synced_at INTEGER,
      last_check_at INTEGER,
      last_check_ok INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_platform_accounts_connection ON platform_accounts(connection_id);

    CREATE TABLE IF NOT EXISTS athlete_links (
      id TEXT PRIMARY KEY,
      athlete_id TEXT NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
      source TEXT NOT NULL,
      platform_account_id TEXT NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
      linked_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_athlete_link_source_account
      ON athlete_links(athlete_id, source, platform_account_id);

    /* Pas de tables workouts / metrics : les séances et métriques ne sont
       PAS persistées — la lecture est LIVE (directe de la plateforme, derrière
       src/privacy/filter.ts). Sur une base existante, ces tables peuvent
       rester à l'état vrac (jamais créées ici ; HALex n'a pas de moteur de
       migrations et ne les supprime pas) — aucune requête n'y touche plus. */

    CREATE TABLE IF NOT EXISTS field_exposure_policies (
      id TEXT PRIMARY KEY,
      coach_id TEXT NOT NULL REFERENCES coaches(id) ON DELETE CASCADE,
      scope TEXT NOT NULL,
      athlete_id TEXT,
      source TEXT NOT NULL,
      field_key TEXT NOT NULL,
      is_exposed INTEGER NOT NULL,
      acknowledged_at INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS passthrough_audit (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      athlete_id TEXT,
      method TEXT NOT NULL,
      path TEXT NOT NULL,
      status INTEGER,
      ok INTEGER NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_passthrough_audit_created ON passthrough_audit(created_at);

    /* Liens temporaires Garmin SSO (mode « sans mot de passe ») : le coach
       génère un code à usage unique, l'athlète l'ouvre et saisit ses
       credentials Garmin. code_hash = SHA-256 du code — le PLAINTEXT est
       JAMAIS stocké (recherche par hachage, comme la clé MCP). Scopé
       TRANSITIVEMENT : athlete_id → athletes (scopé au coach). */
    CREATE TABLE IF NOT EXISTS garmin_invites (
      id TEXT PRIMARY KEY,
      athlete_id TEXT NOT NULL REFERENCES athletes(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      expires_at INTEGER NOT NULL DEFAULT 0,
      consumed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_garmin_invites_athlete ON garmin_invites(athlete_id);

    /* Liens de RÉVOCATION Garmin SSO (auto-service) : l'ATHLÈTE ouvre
       la page /garmin-revoke (sans session) et révoque l'accès à SON compte
       Garmin. Effet : la connexion est MARQUÉE (revoked_at) et sa
       refresh_token est JETÉE au repos (re-chiffrage vide) → plus aucune
       donnée ne transite ; le compte reste visible ROUGE « Révoqué » dans
       l'UI (pas de suppression — le « Supprimer » reste le purge total).
       1 code par connexion (index unique) ; code_hash = SHA-256 (le
       plaintext est JAMAIS stocké — affiché une fois à la génération).
       ON DELETE CASCADE : le purge total « Supprimer » élimine le lien. */
    CREATE TABLE IF NOT EXISTS garmin_revokes (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES platform_connections(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_garmin_revokes_connection ON garmin_revokes(connection_id);
  `);

  // Indexes MULTI-COACH — posées UNIQUEMENT si `coach_id` existe déjà
  // (garde défensive : les tables du schéma ci-dessus l'ont toujours sur
  // une base fraîche — le garde-fou évite un index orphelin si une table
  // hypothétique sans la colonne était rencontrée. Pas d'erreur, pas
  // d'index orphelin).
  if (hasColumnLocal(raw, "athletes", "coach_id")) {
    raw.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_athlete_coach_opaque ON athletes (coach_id, opaque_code);
      CREATE INDEX IF NOT EXISTS idx_athletes_coach ON athletes (coach_id);
      CREATE INDEX IF NOT EXISTS idx_platform_connections_coach ON platform_connections (coach_id);
    `);
  }
  if (hasColumnLocal(raw, "field_exposure_policies", "coach_id")) {
    raw.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_coach_scope_source_field
        ON field_exposure_policies (coach_id, scope, athlete_id, source, field_key);
    `);
  }

  // HALex n'a pas de moteur de migrations : les tables existantes ne sont
  // pas retouchées par `CREATE TABLE IF NOT EXISTS`. Migrations a posteriori :
  // `ALTER TABLE` idempotent.
  //
  // Notion « page publique » retirée : aucune source (Nolio API v2 comprise)
  // n'expose d'URL de compte partageable — la colonne `public_url` des bases
  // existantes est purgée.
  const accountCols = raw.prepare("PRAGMA table_info(platform_accounts)").all() as { name: string }[];
  if (accountCols.some((c) => c.name === "public_url")) {
    raw.exec("ALTER TABLE platform_accounts DROP COLUMN public_url");
  }
  // Statut de vérification d'un compte lié (« le compte fonctionne-t-il
  // toujours ? ») : `last_check_at` (horodatage), `last_check_ok` (1 = compte
  // toujours présent, 0 = plus présent, NULL = jamais vérifié). Initialisé
  // d'office à la liaison ; rafraîchi par la passe unique du sync. Le
  // CREATE TABLE ci-dessus les porte sur les bases fraîches — ce garde couvre
  // les bases existantes (mêmes colonnes, même idempotence).
  if (!accountCols.some((c) => c.name === "last_check_at")) {
    raw.exec("ALTER TABLE platform_accounts ADD COLUMN last_check_at INTEGER");
  }
  if (!accountCols.some((c) => c.name === "last_check_ok")) {
    raw.exec("ALTER TABLE platform_accounts ADD COLUMN last_check_ok INTEGER");
  }

  // État de RÉVOCATION (auto-service, Garmin SSO) : `revoked_at` sur
  // `platform_connections` — horodatage de la révocation par l'athlète.
  // NULL = non révoqué. Le CREATE TABLE ci-dessus le porte sur les bases
  // fraîches ; ce garde couvre les bases existantes (même idempotence).
  const connCols = raw.prepare("PRAGMA table_info(platform_connections)").all() as { name: string }[];
  if (!connCols.some((c) => c.name === "revoked_at")) {
    raw.exec("ALTER TABLE platform_connections ADD COLUMN revoked_at INTEGER");
  }

  // `workouts` / `metrics` : tables MORTES de la version antérieure (la lecture
  // est LIVE — plus aucune copie locale). Purge unique au démarrage si elles
  // subsistent : `DROP TABLE` idempotent, même mécanisme que la purge de
  // `public_url` ci-dessus (les données restent sur la plateforme, relues en
  // direct au besoin).
  for (const legacyTable of ["workouts", "metrics"]) {
    const legacy = raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(legacyTable) as { name: string } | undefined;
    if (legacy) raw.exec(`DROP TABLE ${legacyTable}`);
  }

  // Invariant : une surcharge « athlete » est toujours rattachée à un
  // athlète. Nettoie les orphelines (`athlete_id IS NULL` dans le scope
  // athlète) qu'une ancienne latence client (POST /privacy sans `athlete_id`,
  // écarté en silence par le parse Zod) a pu créer — sans effet sur les
  // surcharges réelles.
  raw.exec(`DELETE FROM field_exposure_policies WHERE scope = 'athlete' AND athlete_id IS NULL`);
}

export { schema };

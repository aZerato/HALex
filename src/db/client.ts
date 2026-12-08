import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle, type BetterSQLite3Database } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";

/**
 * Ouverture du fichier SQLite local + création idempotente des tables.
 *
 * HALex v3 est un agrégateur : le schéma est appliqué directement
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
  const raw = new Database(dbPath);
  raw.pragma("journal_mode = WAL");
  raw.pragma("foreign_keys = ON");
  applySchema(raw);
  const db = drizzle(raw, { schema });
  return { db, raw };
}

function applySchema(raw: Database.Database): void {
  raw.exec(`
    CREATE TABLE IF NOT EXISTS athletes (
      id TEXT PRIMARY KEY,
      real_name TEXT NOT NULL,
      alias TEXT NOT NULL,
      opaque_code TEXT NOT NULL UNIQUE,
      coach_notes TEXT,
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS platform_connections (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      label TEXT NOT NULL,
      credentials_ciphertext TEXT NOT NULL,
      last_sync_at INTEGER,
      last_sync_error TEXT,
      created_at INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS platform_accounts (
      id TEXT PRIMARY KEY,
      connection_id TEXT NOT NULL REFERENCES platform_connections(id) ON DELETE CASCADE,
      external_id TEXT NOT NULL,
      external_name TEXT NOT NULL,
      source TEXT NOT NULL,
      last_synced_at INTEGER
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

    CREATE TABLE IF NOT EXISTS workouts (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      platform_account_id TEXT NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
      external_workout_id TEXT,
      date TEXT NOT NULL,
      title TEXT NOT NULL,
      summary_json TEXT NOT NULL,
      detail_json TEXT,
      comments TEXT,
      duration_min INTEGER,
      recorded_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_workout_source_ext
      ON workouts(source, external_workout_id, platform_account_id);
    CREATE INDEX IF NOT EXISTS idx_workouts_account_date ON workouts(platform_account_id, date);

    CREATE TABLE IF NOT EXISTS metrics (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      platform_account_id TEXT NOT NULL REFERENCES platform_accounts(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      values_json TEXT NOT NULL,
      recorded_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_metrics_account_date ON metrics(platform_account_id, date);

    CREATE TABLE IF NOT EXISTS field_exposure_policies (
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      athlete_id TEXT,
      source TEXT NOT NULL,
      field_key TEXT NOT NULL,
      is_exposed INTEGER NOT NULL,
      acknowledged_at INTEGER,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS uq_policy_scope_source_field
      ON field_exposure_policies(scope, athlete_id, source, field_key);
  `);
}

export { schema };

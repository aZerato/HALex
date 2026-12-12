import type Database from "better-sqlite3";
import crypto from "node:crypto";
import { hashPassword, type PasswordRecord } from "../auth/password.js";

/**
 * Bootstrap des comptes — version fraîche UNIQUEMENT.
 *
 * HALex n'a pas de moteur de migrations : le schéma est appliqué
 * idempottement par `applySchema` (cf `db/client.ts`). Ce module porte LA
 * seule opération non idempotente : le bootstrap du 1er ADMIN — idempotent
 * (`coaches` non vide ⇒ ne fait rien).
 *
 * Version fraîche : PAS de migration legacy, PAS de « coach héritier ». Le
 * déploiement démarre sur un admin PUR (gère les coachs, AUCUNE donnée à
 * lui : `mfa_required = 0`, PAS de clé MCP, PAS de TOTP). Les coachs sont
 * créés PAR L'ADMIN (`CoachService.create`) : chacun reçoit SA clé MCP +
 * SON TOTP, générés et retournés UNE SEULE FOIS.
 */

/**
 * Crée le 1er admin (pur). Le mot de passe est scrypt (`saltHex:hashHex`).
 * L'admin n'a PAS de MFA (`mfa_required = 0`, `totp_secret = NULL`) et PAS
 * de clé MCP (`mcp_api_key_hash = NULL`) : il gère les comptes, il n'a
 * AUCUNE donnée à lui. Retourne l'`id`.
 */
export function createAdmin(
  raw: Database.Database,
  opts: { username: string; displayName: string; password: string },
): string {
  const id = crypto.randomUUID();
  const { salt, hash } = hashPassword(opts.password) as PasswordRecord;
  const now = Date.now();
  raw
    .prepare(
      `INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, mfa_required, totp_secret, mcp_api_key_hash, mcp_key_created_at, created_at, updated_at)
       VALUES (?, ?, ?, 1, 1, ?, 0, NULL, NULL, NULL, ?, ?)`,
    )
    .run(id, opts.username, opts.displayName, `${salt}:${hash}`, now, now);
  return id;
}

/**
 * Bootstrap (IDEMPOTENT) — appelé au démarrage par les DEUX entrées (app web
 * `app.ts` et MCP STDIO `mcp-stdio.ts`).
 *
 *  - `coaches` non vide : NE FAIT RIEN (les comptes vivent dans la base).
 *  - `coaches` vide (1er lancement) : `HALEX_ADMIN_USERNAME` +
 *    `HALEX_ADMIN_PASSWORD` sont REQUIS — sinon refus de démarrage.
 *
 * Retourne l'`id` du 1er admin.
 */
export function bootstrapIfFresh(
  raw: Database.Database,
  cfg: { adminUser?: string; adminPass?: string },
): string {
  const existing = (raw.prepare("SELECT COUNT(*) AS c FROM coaches").get() as { c: number }).c;
  if (existing > 0) {
    const admin = raw
      .prepare("SELECT id FROM coaches WHERE is_admin = 1 ORDER BY created_at LIMIT 1")
      .get() as { id: string } | undefined;
    return admin?.id ?? "";
  }
  if (!cfg.adminUser || !cfg.adminPass) {
    throw new Error(
      "Premier lancement : HALEX_ADMIN_USERNAME et HALEX_ADMIN_PASSWORD sont requis " +
        "(bootstrap du 1er admin — cf. docs/architecture.md). Après le 1er lancement, " +
        "les comptes vivent dans la base et ces env ne sont plus lus.",
    );
  }
  return createAdmin(raw, {
    username: cfg.adminUser,
    displayName: cfg.adminUser,
    password: cfg.adminPass,
  });
}

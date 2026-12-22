import crypto from "node:crypto";
import type { Db } from "./db/client.js";
import { hashPassword, verifyPassword } from "./auth/password.js";
import { generateTotpSecret, verifyTotp } from "./auth/totp.js";
import { encryptJson, decryptJson, deriveKey } from "./crypto/vault.js";
import { seedCoachGlobalDefaults } from "./privacy/policy-service.js";

/**
 * Service des comptes — le cœur du multi-tenant.
 *
 * L'ADMIN (pur, `is_admin=1`) gère ici les coachs : création (clé MCP + OTP
 * générés une seule fois), réinitialisations (clé MCP, OTP, mot de passe),
 * activer/supprimer. Les secrets sont gérés comme il se doit :
 *  - mot de passe : scrypt (`auth/password.ts`) ;
 *  - OTP : secret base32 CHIFFRÉ (vault AES-256-GCM) ;
 *  - clé MCP : HACHÉE (SHA-256) — le plaintext n'est JAMAIS stocké.
 */

export interface CoachView {
  id: string;
  username: string;
  displayName: string;
  isAdmin: boolean;
  isActive: boolean;
  /** Le login exige-t-il le code TOTP ? */
  mfaRequired: boolean;
  /** Une clé MCP est-elle enregistrée ? */
  hasMcpKey: boolean;
  /** Horodatage de la clé MCP courante (UI « Ma sécurité »), null si aucune. */
  mcpKeyCreatedAt: number | null;
  /** Compteurs (l'admin voit la CHARGE, jamais les données). */
  athleteCount: number;
  connectionCount: number;
}

export interface CoachRow {
  id: string;
  username: string;
  display_name: string;
  is_admin: 0 | 1;
  is_active: 0 | 1;
  password_hash: string;
  mfa_required: 0 | 1;
  totp_secret: string | null;
  mcp_api_key_hash: string | null;
  mcp_key_created_at: number | null;
}

function toView(r: CoachRow, raw: import("better-sqlite3").Database): CoachView {
  const athletes = raw
    .prepare("SELECT COUNT(*) AS c FROM athletes WHERE coach_id = ?")
    .get(r.id) as { c: number };
  const connections = raw
    .prepare("SELECT COUNT(*) AS c FROM platform_connections WHERE coach_id = ?")
    .get(r.id) as { c: number };
  return {
    id: r.id,
    username: r.username,
    displayName: r.display_name,
    isAdmin: r.is_admin === 1,
    isActive: r.is_active === 1,
    mfaRequired: r.mfa_required === 1,
    hasMcpKey: !!r.mcp_api_key_hash,
    mcpKeyCreatedAt: r.mcp_key_created_at ?? null,
    athleteCount: athletes.c,
    connectionCount: connections.c,
  };
}

function rowToView(db: Db, r: CoachRow): CoachView {
  return toView(r, db.raw);
}

/** Colonnes d'une ligne coach (secrets compris — jamais de API bruts). */
const COACH_COLS =
  "id, username, display_name, is_admin, is_active, password_hash, mfa_required, totp_secret, mcp_api_key_hash, mcp_key_created_at";

export class CoachService {
  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
  ) {}

  // ------------------------------------------------------------------ lecture

  listCoaches(): CoachView[] {
    const rows = this.db.raw
      .prepare(`SELECT ${COACH_COLS} FROM coaches ORDER BY is_admin DESC, username`)
      .all() as CoachRow[];
    return rows.map((r) => rowToView(this.db, r));
  }

  /** Charge une ligne coach (secrets compris) — interne, jamais de API. */
  private load(id: string): CoachRow | undefined {
    return this.db.raw
      .prepare(`SELECT ${COACH_COLS} FROM coaches WHERE id = ?`)
      .get(id) as CoachRow | undefined;
  }

  getById(id: string): CoachView | undefined {
    const r = this.load(id);
    return r ? rowToView(this.db, r) : undefined;
  }

  /** Lookup par username (insensible à la casse) — pour le login. */
  lookupByUsername(username: string): CoachRow | undefined {
    return this.db.raw
      .prepare(`SELECT ${COACH_COLS} FROM coaches WHERE LOWER(username) = LOWER(?)`)
      .get(username) as CoachRow | undefined;
  }

  /** Lookup par clé MCP (SHA-256) — le plaintext n'est JAMAIS stocké. */
  lookupByMcpKey(key: string): CoachRow | undefined {
    const h = crypto.createHash("sha256").update(key).digest("hex");
    return this.db.raw
      .prepare(`SELECT ${COACH_COLS} FROM coaches WHERE mcp_api_key_hash = ?`)
      .get(h) as CoachRow | undefined;
  }

  /** Coachs ACTIFS (sélection du MCP STDIO : implicite si 1 seul). */
  listActiveCoaches(): CoachRow[] {
    return this.db.raw
      .prepare(`SELECT ${COACH_COLS} FROM coaches WHERE is_active = 1 ORDER BY username`)
      .all() as CoachRow[];
  }

  /** Nombre de coachs ACTIFS (pour la garde « dernier admin »). */
  countActiveAdmins(): number {
    return (
      this.db.raw.prepare("SELECT COUNT(*) AS c FROM coaches WHERE is_admin = 1 AND is_active = 1").get() as { c: number }
    ).c;
  }

  // ------------------------------------------------------------------ écriture

  /**
   * Crée un coach. `mfaRequired` ⇒ un secret TOTP est généré (chiffré) et
   * retourné UNE SEULE FOIS. Une clé MCP est TOUJOURS générée (hachée) et
   * retournée UNE SEULE FOIS. Le mot de passe est celui fourni par l'admin.
   */
  create(input: {
    username: string;
    displayName: string;
    password: string;
    isAdmin: boolean;
    mfaRequired: boolean;
  }): { coach: CoachView; mcpApiKey: string; totpSecret?: string; totpUri?: string } {
    const exists = this.lookupByUsername(input.username);
    if (exists) throw new Error(`L'identifiant « ${input.username} » est déjà pris.`);

    const mcpApiKey = crypto.randomBytes(32).toString("hex");
    const mcpHash = crypto.createHash("sha256").update(mcpApiKey).digest("hex");

    let totpSecret: string | undefined;
    let totpUri: string | undefined;
    let totpCiphertext: string | null = null;
    if (input.mfaRequired) {
      totpSecret = generateTotpSecret();
      totpUri = totpUriFor(input.username, totpSecret);
      totpCiphertext = encryptJson(totpSecret, deriveKey(this.masterKey));
    }

    const { salt, hash } = hashPassword(input.password);
    const id = crypto.randomUUID();
    const now = Date.now();
    this.db.raw
      .prepare(
        `INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, mfa_required, totp_secret, mcp_api_key_hash, mcp_key_created_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.username,
        input.displayName,
        input.isAdmin ? 1 : 0,
        `${salt}:${hash}`,
        input.mfaRequired ? 1 : 0,
        totpCiphertext,
        mcpHash,
        now,
        now,
        now,
      );
    // SA politique globale (manifestes) : standard exposés, sensibles
    // masqués par défaut — jamais de fuite par omission.
    seedCoachGlobalDefaults(this.db.raw, id);
    const r = this.load(id)!;
    return { coach: rowToView(this.db, r), mcpApiKey, totpSecret, totpUri };
  }

  /**
   * Réinitialise la clé MCP : une NOUVELLE clé est générée (l'ancienne est
   * immédiatement morte), retournée UNE SEULE FOIS.
   */
  resetMcpKey(coachId: string): { mcpApiKey: string } {
    const r = this.load(coachId);
    if (!r) throw new Error("Coach introuvable.");
    const mcpApiKey = crypto.randomBytes(32).toString("hex");
    const mcpHash = crypto.createHash("sha256").update(mcpApiKey).digest("hex");
    this.db.raw
      .prepare("UPDATE coaches SET mcp_api_key_hash = ?, mcp_key_created_at = ?, updated_at = ? WHERE id = ?")
      .run(mcpHash, Date.now(), Date.now(), coachId);
    return { mcpApiKey };
  }

  /**
   * (Ré)active le MFA : un NOUVEAU secret TOTP est généré (chiffré), retourné
   * UNE SEULE FOIS (+ URI `otpauth://`). Le coach rescanne son appli.
   */
  resetTotp(coachId: string): { totpSecret: string; totpUri: string } {
    const r = this.load(coachId);
    if (!r) throw new Error("Coach introuvable.");
    const totpSecret = generateTotpSecret();
    const totpUri = totpUriFor(r.username, totpSecret);
    const totpCiphertext = encryptJson(totpSecret, deriveKey(this.masterKey));
    this.db.raw
      .prepare("UPDATE coaches SET mfa_required = 1, totp_secret = ?, updated_at = ? WHERE id = ?")
      .run(totpCiphertext, Date.now(), coachId);
    return { totpSecret, totpUri };
  }

  /** Pose un nouveau mot de passe (scrypt). L'ancien est invalidé. */
  resetPassword(coachId: string, newPassword: string): void {
    const r = this.load(coachId);
    if (!r) throw new Error("Coach introuvable.");
    const { salt, hash } = hashPassword(newPassword);
    this.db.raw
      .prepare("UPDATE coaches SET password_hash = ?, updated_at = ? WHERE id = ?")
      .run(`${salt}:${hash}`, Date.now(), coachId);
  }

  /**
   * Changement de mot de passe AUTO-SERVICE (« Ma sécurité ») : le mot de
   * passe ACTUEL doit être exact (scrypt) — pas de distinction « compte
   * inconnu » / « mdp faux » au-delà du 400 unique.
   */
  changePassword(coachId: string, current: string, next: string): void {
    const r = this.load(coachId);
    if (!r) throw new Error("Compte introuvable.");
    if (!verifyPassword(current, r.password_hash)) throw new Error("Mot de passe actuel incorrect.");
    const { salt, hash } = hashPassword(next);
    this.db.raw
      .prepare("UPDATE coaches SET password_hash = ?, updated_at = ? WHERE id = ?")
      .run(`${salt}:${hash}`, Date.now(), coachId);
  }

  /** Active / désactive un coach (pas de suppression de données). */
  setActive(coachId: string, active: boolean, allowLastAdmin: boolean): void {
    const r = this.load(coachId);
    if (!r) throw new Error("Coach introuvable.");
    if (!active && r.is_admin === 1 && allowLastAdmin && this.countActiveAdmins() <= 1) {
      throw new Error("Impossible de désactiver le dernier admin actif.");
    }
    this.db.raw
      .prepare("UPDATE coaches SET is_active = ?, updated_at = ? WHERE id = ?")
      .run(active ? 1 : 0, Date.now(), coachId);
  }

  /**
   * Supprime un coach (CASCADE : ses athlètes, connexions, politiques).
   * Garde : pas le dernier admin actif.
   */
  deleteCoach(coachId: string, allowLastAdmin: boolean): void {
    const r = this.load(coachId);
    if (!r) throw new Error("Coach introuvable.");
    if (r.is_admin === 1 && allowLastAdmin && this.countActiveAdmins() <= 1) {
      throw new Error("Impossible de supprimer le dernier admin actif.");
    }
    // La FK `athletes.coach_id` / `platform_connections.coach_id` /
    // `field_exposure_policies.coach_id` est `ON DELETE CASCADE` : tout suit.
    this.db.raw.prepare("DELETE FROM coaches WHERE id = ?").run(coachId);
  }

  /**
   * Login complet : username + mot de passe (scrypt) + TOTP (si requis).
   * Message d'échec UNIQUE (pas de distinction « mdp » / « code ») — le 401
   * est posé par l'app. Retourne `null` si refus, sinon la `SessionData`.
   */
  verifyLogin(
    username: string,
    password: string,
    totp: string,
  ): { coachId: string; isAdmin: boolean; username: string } | null {
    const r = this.lookupByUsername(username);
    if (!r || r.is_active !== 1) return null;
    if (!verifyPassword(password, r.password_hash)) return null;
    if (r.mfa_required === 1) {
      if (!r.totp_secret) return null;
      const secret = decryptJson(r.totp_secret, deriveKey(this.masterKey));
      if (!verifyTotp(secret, totp)) return null;
    }
    return { coachId: r.id, isAdmin: r.is_admin === 1, username: r.username };
  }
}

function totpUriFor(username: string, secret: string): string {
  return `otpauth://totp/HALex:${username}?secret=${secret}&digits=6&period=30&algorithm=SHA1&issuer=HALex`;
}

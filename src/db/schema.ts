import {
  sqliteTable,
  integer,
  text,
  uniqueIndex,
  index,
} from "drizzle-orm/sqlite-core";

/**
 * Schéma Drizzle SQLite — HALex.
 *
 * Principe de séparation des zones :
 * - ZONE 1 (cœur privé) : tables `coaches`, `athletes`, `athlete_links`,
 *   `platform_connections`, `platform_accounts`,
 *   `field_exposure_policies`. Toute donnée identifiante (noms réels, IDs
 *   externes, tokens) reste ici.
 * - Pas de tables de séances/métriques : la lecture est LIVE (directe de la
 *   plateforme, derrière `privacy/filter.ts`) — les copies locales n'existent
 *   plus (les tables `workouts`/`metrics` des bases existantes ne sont ni
 *   créées ni supprimées : aucune requête n'y touche).
 * - ZONE 2 (exposée) : ne consomme que le résultat filtré par
 *   `privacy/filter.ts` (pseudonymisation `ATH-XXX` + champs autorisés
 *   uniquement).
 *
 * MULTI-COACH : chaque `coach` (ligne de `coaches`) porte SON référentiel —
 *   `athletes.coach_id`, `platform_connections.coach_id`,
 *   `field_exposure_policies.coach_id` sont les seules colonnes de tenancy
 *   explicites ; le reste (`platform_accounts`, `athlete_links`) est scopé
 *   TRANSITIVEMENT par FK (pas de colonne à double-maintenir). `opaque_code`
 *   est UNIQUE PAR COACH : chaque coach repart de `ATH-001` sur SON
 *   référentiel.
 */

/**
 * Comptes — le cœur du multi-tenant.
 *
 * - `is_admin = 1` : admin PUR — gère les coachs (clé MCP, OTP, mdp,
 *   activer/supprimer) ; n'a AUCUNE donnée athlète/connexion à lui
 *   (aucune `athlete`/`platform_connection` ne pointe sur lui).
 * - `is_admin = 0` : coach — ses connexions Nolio/TH, ses athlètes, ses
 *   politiques de confidentialité, SA clé MCP, SON OTP.
 *
 * Secrets :
 * - `password_hash` : `saltHex:hashHex` (scrypt) — cf `auth/password.ts`.
 * - `totp_secret` : secret base32 CHIFFRÉ (vault AES-256-GCM, même format
 *   `v1:` que les credentials plateformes) — NULL = pas de MFA.
 * - `mcp_api_key_hash` : SHA-256 de la clé MCP — le PLAINTEXT n'est JAMAIS
 *   stocké (lookup par hachage, comparaison en temps constant).
 */
export const coaches = sqliteTable("coaches", {
  id: text("id").primaryKey(), // UUID
  username: text("username").notNull().unique(), // identifiant de login
  display_name: text("display_name").notNull(),
  is_admin: integer("is_admin")
    .notNull()
    .$type<0 | 1>(),
  is_active: integer("is_active")
    .notNull()
    .$type<0 | 1>(),
  // `saltHex:hashHex` (scrypt) — cf src/auth/password.ts.
  password_hash: text("password_hash").notNull(),
  // 1 = le login exige le code TOTP ; 0 = mot de passe seul.
  mfa_required: integer("mfa_required")
    .notNull()
    .$type<0 | 1>(),
  // Ciphertext AES-256-GCM du secret base32 (NULL = pas de MFA).
  totp_secret: text("totp_secret"),
  // SHA-256 (hex) de la clé MCP — jamais le plaintext. NULL = pas de clé.
  mcp_api_key_hash: text("mcp_api_key_hash"),
  mcp_key_created_at: integer("mcp_key_created_at"),
  created_at: integer("created_at").notNull(),
  updated_at: integer("updated_at").notNull(),
});

export const athletes = sqliteTable(
  "athletes",
  {
    id: text("id").primaryKey(), // UUID v4
    // Tenancy : le coach qui porte cette fiche.
    coach_id: text("coach_id")
      .notNull()
      .references(() => coaches.id, { onDelete: "cascade" }),
    // --- Zone 1 : identité réelle (jamais exposée en Zone 2) ---
    real_name: text("real_name").notNull(),
    // --- Pseudonymisation ---
    alias: text("alias").notNull(), // ex. "Faucon"
    // UNIQUE PAR COACH (cf uq_athlete_coach_opaque) : chaque coach a SON
    // ATH-001, SON ATH-002, …
    opaque_code: text("opaque_code").notNull(),
    // --- Notes privées coach (jamais transmises au MCP) ---
    coach_notes: text("coach_notes"),
    created_at: integer("created_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_athlete_coach_opaque").on(t.coach_id, t.opaque_code),
    index("idx_athletes_coach").on(t.coach_id),
  ],
);

/**
 * Association d'un compte externe (Nolio / TrainHeroic) à un athlète HALex.
 * La provenance (`source`) est conservée : on n'unifie pas les séances
 * dans un blob indifférenciable, chaque séance garde sa source native.
 * Scopé TRANSITIVEMENT : `athlete_id` → `athletes` (scopé),
 * `platform_account_id` → `platform_accounts` (scopé).
 */
export const athleteLinks = sqliteTable(
  "athlete_links",
  {
    id: text("id").primaryKey(), // UUID
    athlete_id: text("athlete_id")
      .notNull()
      .references(() => athletes.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // "nolio" | "trainheroic" | ...
    platform_account_id: text("platform_account_id")
      .notNull()
      .references(() => platformAccounts.id, { onDelete: "cascade" }),
    linked_at: integer("linked_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_athlete_link_source_account").on(t.athlete_id, t.source, t.platform_account_id),
  ],
);

/**
 * Connexion chiffrée d'un compte de plateforme (Zone 1 uniquement).
 * `credentials_ciphertext` : AES-256-GCM de l'objet d'identifiants (jamais en clair).
 * `coach_id` : le coach qui a configuré cette connexion (sa Nolio / TH).
 */
export const platformConnections = sqliteTable(
  "platform_connections",
  {
    id: text("id").primaryKey(), // UUID
    coach_id: text("coach_id")
      .notNull()
      .references(() => coaches.id, { onDelete: "cascade" }),
    source: text("source").notNull(), // "nolio" | "trainheroic"
    label: text("label").notNull(), // libellé affiché dans l'UI
    credentials_ciphertext: text("credentials_ciphertext").notNull(),
    last_sync_at: integer("last_sync_at"), // Unix ts, null si jamais vérifié
    last_sync_error: text("last_sync_error"), // dernier message d'erreur (sans secret)
    // RÉVOCATION (auto-service, Garmin SSO) : horodatage de la révocation par
    // l'athlète (`/garmin-revoke/<code>`). NULL = non révoqué. La connexion
    // PERSISTE (le compte reste visible ROUGE « Révoqué » dans l'UI) mais la
    // `refresh_token` est JETÉE au repos (re-chiffrage vide) → plus aucune
    // donnée ne transite. Le « Supprimer » reste le purge total.
    revoked_at: integer("revoked_at"),
    created_at: text("created_at").notNull(),
  },
  (t) => [index("idx_platform_connections_coach").on(t.coach_id)],
);

/**
 * Compte d'athlète tel que retourné par une plateforme lors de la vérification.
 * `external_id` : identifiant externe brut — ZONE 1, jamais exposé.
 * Scopé TRANSITIVEMENT via `connection_id` → `platform_connections` (scopé).
 */
export const platformAccounts = sqliteTable(
  "platform_accounts",
  {
    id: text("id").primaryKey(), // UUID
    connection_id: text("connection_id")
      .notNull()
      .references(() => platformConnections.id, { onDelete: "cascade" }),
    external_id: text("external_id").notNull(), // ex. id Nolio / id TrainHeroic
    external_name: text("external_name").notNull(), // nom brut retourné par la plateforme
    source: text("source").notNull(),
    last_synced_at: integer("last_synced_at"),
    last_check_at: integer("last_check_at"), // Unix ts, null si jamais vérifié
    last_check_ok: integer("last_check_ok"), // 1 = présent / 0 = absent / null = jamais
  },
  (t) => [uniqueIndex("idx_platform_accounts_connection").on(t.connection_id)],
);

/**
 * Registre de gouvernance champ par champ — SCOPÉ PAR COACH.
 * - `scope = 'global'` : la politique globale DE CE COACH (ses athlètes).
 * - `scope = 'athlete'` : surcharge par athlète (`athlete_id` = UUID HALex).
 *
 * `is_exposed` : 0 = masqué (défaut pour tout champ `sensitive_hidden_by_default`),
 *               1 = exposé après avertissement explicitement confirmé par le coach.
 *
 * `field_key` : clé canonique du manifeste (ex. `metrics.hrv_rmssd`, `workouts.detail`).
 */
export const fieldExposurePolicies = sqliteTable(
  "field_exposure_policies",
  {
    id: text("id").primaryKey(), // UUID
    coach_id: text("coach_id")
      .notNull()
      .references(() => coaches.id, { onDelete: "cascade" }),
    scope: text("scope").notNull(), // "global" | "athlete"
    athlete_id: text("athlete_id"), // UUID si scope = athlete, sinon NULL
    source: text("source").notNull(), // "nolio" | "trainheroic" | "all"
    field_key: text("field_key").notNull(),
    is_exposed: integer("is_exposed")
      .notNull()
      .$type<0 | 1>(),
    // Horodatage de la confirmation du coach sur l'avertissement pour les champs sensibles.
    acknowledged_at: integer("acknowledged_at"),
    updated_at: integer("updated_at").notNull(),
  },
  (t) => [
    uniqueIndex("uq_policy_coach_scope_source_field").on(t.coach_id, t.scope, t.athlete_id, t.source, t.field_key),
  ],
);

/**
 * Liens temporaires Garmin SSO (mode « sans mot de passe ») : le coach génère
 * un code à usage unique, l'athlète l'ouvre (`/garmin-link/<code>`) et y
 * saisit ses credentials Garmin. `code_hash` : SHA-256 du code — le
 * PLAINTEXT n'est JAMAIS stocké (recherche par hachage). `attempts` :
 * 3 échecs de credentials = lien verrouillé. `consumed_at` : usage unique
 * (NULL = actif). Scopé TRANSITIVEMENT : `athlete_id` → `athletes` (scopé
 * au coach).
 */
export const garminInvites = sqliteTable(
  "garmin_invites",
  {
    id: text("id").primaryKey(), // UUID
    athlete_id: text("athlete_id")
      .notNull()
      .references(() => athletes.id, { onDelete: "cascade" }),
    code_hash: text("code_hash").notNull(), // SHA-256 hex du code
    attempts: integer("attempts")
      .notNull()
      .default(0),
    created_at: integer("created_at").notNull(),
    expires_at: integer("expires_at").notNull(),
    // NULL = actif ; horodatage de consommation (usage unique).
    consumed_at: integer("consumed_at"),
  },
  (t) => [index("idx_garmin_invites_athlete").on(t.athlete_id)],
);

/**
 * Liens de RÉVOCATION Garmin SSO (auto-service) : l'athlète ouvre
 * `/garmin-revoke/<code>` (sans session HALex) et révoque l'accès à SON
 * compte Garmin. Effet : la connexion est MARQUÉE `revoked_at` et sa
 * `refresh_token` est JETÉE au repos (re-chiffrage vide) → plus aucune donnée
 * ne transite ; le compte reste visible ROUGE « Révoqué » dans l'UI (pas de
 * suppression — le « Supprimer » reste le purge total). 1 code par connexion
 * (`uq_garmin_revokes_connection`) ; `code_hash` : SHA-256 du code — le
 * PLAINTEXT n'est JAMAIS stocké (affiché une fois à la génération).
 * `connection_id` → `platform_connections` (ON DELETE CASCADE : la purge
 * totale « Supprimer » élimine le lien).
 */
export const garminRevokes = sqliteTable(
  "garmin_revokes",
  {
    id: text("id").primaryKey(), // UUID
    connection_id: text("connection_id")
      .notNull()
      .references(() => platformConnections.id, { onDelete: "cascade" }),
    code_hash: text("code_hash").notNull(), // SHA-256 hex du code
    created_at: integer("created_at").notNull(),
  },
  (t) => [index("uq_garmin_revokes_connection").on(t.connection_id)],
);

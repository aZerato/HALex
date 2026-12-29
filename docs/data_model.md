# Modèle de Données — HALex

## 1. Principes de Conception

* **Base unique locale :** toutes les données résident dans un fichier SQLite unique (`data/halex.db`), piloté par **Drizzle ORM** et `better-sqlite3` (`src/db/client.ts`). Le schéma est appliqué de façon idempotente (`CREATE TABLE IF NOT EXISTS`), sans moteur de migrations externe.
* **Deux zones, une seule base :** la séparation entre le cœur privé (Zone 1) et l'exposition anonymisée (Zone 2) est assurée au-dessus de la base par le pare-feu (`src/privacy/filter.ts`). La Zone 2 ne lit jamais les tables brutes : elle consomme uniquement des résultats filtrés (pseudonymisation + liste blanche).
* **Provenance préservée :** chaque séance et chaque métrique conserve sa source native (`"nolio"`, `"trainheroic"`, `"garmin"`, `"quickcoach"`, etc.) via `athlete_links` → `platform_accounts`.
* **Identifiants chiffrés :** `platform_connections.credentials_ciphertext` et `coaches.totp_secret` contiennent uniquement le texte chiffré AES-256-GCM (préfixe `v1:`), jamais de valeur en clair (`src/crypto/vault.ts`).
* **Multi-coach isolé :** un déploiement héberge plusieurs coachs totalement étanches (chacun dispose de son référentiel `ATH-XXX`, de ses connexions, de ses politiques, de sa clé MCP et de son OTP). La colonne `coach_id` (`ON DELETE CASCADE` vers `coaches`) isole directement `athletes`, `platform_connections` et `field_exposure_policies` ; les autres tables (`platform_accounts`, `athlete_links`) héritent de cette isolation par clé étrangère. `opaque_code` est unique **par coach** : chaque coach repart de `ATH-001`. L'administrateur (`is_admin = 1`) ne possède aucune donnée métier.

---

## 2. Schéma Relationnel

### `coaches` — Comptes (cœur du multi-tenant)
* `id` — `TEXT PK` (UUID)
* `username` — `TEXT NOT NULL UNIQUE` — identifiant de connexion (insensible à la casse)
* `display_name` — `TEXT NOT NULL` — nom d'affichage
* `is_admin` — `INTEGER` (`0`/`1`) — administrateur pur (gère les comptes coachs, sans aucune donnée athlète ni connexion). Un coach classique a `is_admin = 0`.
* `is_active` — `INTEGER` (`0`/`1`) — un compte désactivé bloque la connexion UI, la clé MCP et la sélection en mode STDIO.
* `password_hash` — `TEXT NOT NULL` — `saltHex:hashHex` (`scrypt`, `node:crypto`, voir `src/auth/password.ts`).
* `mfa_required` — `INTEGER` (`0`/`1`) — indique si la connexion exige un code TOTP.
* `totp_secret` — `TEXT NULL` — secret base32 chiffré (AES-256-GCM, format `v1:`) ; `NULL` si la MFA est désactivée.
* `mcp_api_key_hash` — `TEXT NULL` — empreinte **SHA-256** de la clé MCP Bearer (la clé en clair n'est jamais stockée).
* `mcp_key_created_at` — `INTEGER` — horodatage de création de la clé courante.
* `created_at` / `updated_at` — `INTEGER`

### `athletes` — Référentiel privé (Zone 1)
* `id` — `TEXT PK` (UUID)
* `coach_id` — `FK` → `coaches.id` (`ON DELETE CASCADE`)
* `real_name` — `TEXT NOT NULL` — nom réel (jamais exposé)
* `alias` — `TEXT NOT NULL` — pseudonyme IA (ex. `Faucon`)
* `opaque_code` — `TEXT NOT NULL` — code séquentiel `ATH-001`, `ATH-002`… unique par coach (index `uq_athlete_coach_opaque` sur `(coach_id, opaque_code)` ; généré via `MAX(SUBSTR(opaque_code, 5)) + 1` dans le référentiel du coach)
* `coach_notes` — `TEXT` — notes privées du coach (jamais transmises au MCP)
* `created_at` — `INTEGER` (timestamp Unix)

### `platform_connections` — Connexions chiffrées (Zone 1)
* `id` — `TEXT PK` (UUID)
* `coach_id` — `FK` → `coaches.id` (`ON DELETE CASCADE`)
* `source` — `TEXT` — identifiant du connecteur (`nolio`, `trainheroic`, `garmin`, `quickcoach`)
* `label` — `TEXT` — libellé affiché dans l'interface
* `credentials_ciphertext` — `TEXT NOT NULL` — identifiants chiffrés en AES-256-GCM
* `last_sync_at` — `INTEGER` — horodatage de la dernière vérification
* `last_sync_error` — `TEXT` — dernier message d'erreur (sans secret)
* `revoked_at` — `INTEGER NULL` — **révocation auto-service** (Garmin SSO) : horodatage posé par l'**athlète** via `/garmin-revoke/<code>` ; `NULL` = non révoqué. La connexion **persiste** (compte au statut « Révoqué » dans l'UI) mais la `refresh_token` est **supprimée définitivement au repos** (le champ chiffré est ré-encodé vide) et le cache « live » est purgé → plus aucune donnée ne transite (les lectures en direct filtrent `revoked_at IS NULL` ; le sync saute la connexion). Cf. [garmin.md](features/garmin.md) § 1quinquies.
* `created_at` — `INTEGER`

### `platform_accounts` — Comptes externes découverts (Zone 1)
* `id` — `TEXT PK` (UUID interne)
* `connection_id` — `FK` → `platform_connections.id` (`ON DELETE CASCADE`)
* `external_id` — `TEXT` — identifiant externe brut (jamais exposé)
* `external_name` — `TEXT` — nom brut retourné par la plateforme
* `source` — `TEXT`
* `last_synced_at` — `INTEGER`
* `last_check_at` — `INTEGER` — horodatage de la dernière vérification du compte (initialisée d'office à la liaison ; rafraîchie par la passe unique du sync), `NULL` si jamais vérifiée
* `last_check_ok` — `INTEGER` — `1` = présent côté plateforme, `0` = introuvable (pastille d'état dans l'UI Coach)

### `athlete_links` — Association `ATH-XXX` ↔ compte plateforme
* `id` — `TEXT PK` (UUID)
* `athlete_id` — `FK` → `athletes.id` (`ON DELETE CASCADE`)
* `source` — `TEXT` — plateforme d'origine
* `platform_account_id` — `FK` → `platform_accounts.id` (`ON DELETE CASCADE`)
* `linked_at` — `INTEGER`
* `UNIQUE (athlete_id, source, platform_account_id)` — un compte externe ne peut être rattaché qu'à un seul athlète (index `uq_athlete_link_source_account`)

### `garmin_invites` — Liens temporaires Garmin SSO « sans mot de passe » (Zone 1)
* `id` — `TEXT PK` (UUID)
* `athlete_id` — `FK` → `athletes.id` (`ON DELETE CASCADE`) — la fiche à rattacher (scopé transitivement au coach)
* `code_hash` — `TEXT NOT NULL` — **SHA-256** du code à usage unique (le code en clair n'est **jamais** stocké — recherche par hachage, comme la clé MCP)
* `attempts` — `INTEGER NOT NULL` (défaut `0`) — 3 échecs de credentials = lien **verrouillé**
* `created_at` / `expires_at` — `INTEGER` — TTL **30 min**
* `consumed_at` — `INTEGER NULL` — `NULL` = actif ; horodatage de **consommation** (usage unique : une 2ᵉ POST sur un lien consommé est `404`)
* Un lien valide le flux SSO d'office (e-mail + mot de passe saisis par l'**athlète** dans sa page publique, sans session) ; après la 1ʳᵉ connexion réussie, HALex **jette** l'e-mail + le mot de passe — seule la `refresh_token` DI persiste (chiffrée dans `platform_connections.credentials_ciphertext`, cf. [garmin.md](features/garmin.md) § 1quater).

### `garmin_revokes` — Liens de révocation auto-service (Zone 1)
* `id` — `TEXT PK` (UUID)
* `connection_id` — `FK` → `platform_connections.id` (`ON DELETE CASCADE`) — **1 code par connexion** (`UNIQUE`, index `uq_garmin_revokes_connection`) : régénérer **remplace** l'ancien
* `code_hash` — `TEXT NOT NULL` — **SHA-256** du code (le code en clair n'est **jamais** stocké — affiché une fois à la génération, recherche par hachage)
* `created_at` — `INTEGER`
* L'**athlète** ouvre la page publique sans session (`/garmin-revoke/<code>`) et révoque l'accès à SON compte Garmin : la connexion est **marquée** `revoked_at` (pas de suppression — compte au statut « Révoqué »), sa `refresh_token` est **supprimée définitivement au repos** et le cache « live » est purgé → **plus aucune donnée ne transite**. Idempotence : 2ᵉ POST = succès ; une fois révoquée, plus de lien à générer (`409`). Le « Supprimer » (purge total) cascade sur la table. Cf. [garmin.md](features/garmin.md) § 1quinquies.

### Absence de tables `workouts` / `metrics` (lecture en direct)
Les séances et les métriques ne sont **pas persistées** en base : elles sont lues en direct par le pare-feu (`src/privacy/filter.ts`) lors de chaque requête Zone 2 (résolution du compte lié → déchiffrement des identifiants en Zone 1 → `fetchWorkouts` / `fetchMetrics` → application de la politique et épurement).

### `field_exposure_policies` — Gouvernance champ par champ
* `id` — `TEXT PK` (UUID)
* `coach_id` — `FK` → `coaches.id` (`ON DELETE CASCADE`) — la portée `global` s'applique uniquement aux athlètes de ce coach
* `scope` — `TEXT` — `global` | `athlete`
* `athlete_id` — `TEXT` — UUID HALex si `scope = 'athlete'`, sinon `NULL`
* `source` — `TEXT` — plateforme concernée
* `field_key` — `TEXT` — clé canonique du manifeste (ex. `metrics.hrv_rmssd`, `workouts.comments`)
* `is_exposed` — `INTEGER` (`0`/`1`) — `0` = masqué, `1` = exposé
* `acknowledged_at` — `INTEGER` — horodatage d'acceptation de l'avertissement par le coach
* `updated_at` — `INTEGER`
* `UNIQUE (coach_id, scope, athlete_id, source, field_key)`

**Règles d'évaluation :**
1. Une règle `scope = 'athlete'` prévaut sur la règle `global`.
2. Un champ `hard_blocked` retourne toujours `0`, même si une ligne `is_exposed = 1` existait en base (double vérification par le filtre).
3. Passer un champ `sensitive_hidden_by_default` à `1` sans acquittement (`acknowledged`) est refusé par `PolicyService.setExposure` (`SensitiveFieldError`).

**Initialisation par coach :** à la création d'un coach, `seedCoachGlobalDefaults(raw, coachId)` (`src/privacy/policy-service.ts`) insère de façon idempotente les règles `global` manquantes pour chaque connecteur (`standard` → `1`, tout le reste → `0`), sans jamais écraser les choix existants.

### `passthrough_audit` — Traçabilité du passthrough natif (Zone 1)
* `id` — `TEXT PK` (UUID)
* `source` — `TEXT`
* `athlete_id` — `TEXT NULL` — UUID interne de l'athlète ciblé (`NULL` = compte propre du coach)
* `method` — `TEXT` — `GET` | `POST` | `PATCH` | `DELETE`
* `path` — `TEXT` — chemin d'API appelé (tronqué à 500 caractères)
* `status` — `INTEGER` — statut HTTP retourné par la plateforme
* `ok` — `INTEGER` (`0`/`1`)
* `created_at` — `INTEGER`
* Index `idx_passthrough_audit_created` sur `created_at`

Journal d'audit sans clé étrangère ni cascade. Ni le corps de la requête ni la réponse ne sont conservés en base.

---

## 3. Classes de Champs (manifestes des connecteurs)

| Clé | Classe | Règle |
| --- | --- | --- |
| `identity.real_name` | `hard_blocked` | Nom réel — non exportable |
| `identity.external_ids` | `hard_blocked` | IDs externes — non exportables |
| `location.gps_stream` | `hard_blocked` | Traces GPS — non exportables |
| `credentials.api_tokens` | `hard_blocked` | Secrets — non exportables |
| `workouts.summary`, `workouts.detail` | `standard` | Exposés par défaut |
| `workouts.comments` | `sensitive_hidden_by_default` | Texte libre (risque santé / identité) |
| `metrics.hrv_rmssd`, `resting_hr`, `sleep_quality`, `sleep`, `fatigue`, `body_battery`, `body_weight`, `free_text` | `sensitive_hidden_by_default` | Données de santé — masquées par défaut (Loi 25, RGPD, HIPAA, etc.) |
| `metrics.rpe` | `standard` | Effort perçu |
| `metrics.steps`, `metrics.calories`, `metrics.stress` | `standard` | Pas / calories / stress quotidiens (Garmin) |

Les manifestes sont définis dans `src/connectors/nolio/connector.ts`, `src/connectors/trainheroic/connector.ts`, `src/connectors/garmin/connector.ts` et `src/connectors/quickcoach/connector.ts`. Les blocages structurels communs sont centralisés dans `HARD_BLOCKED_ALWAYS` (`src/connectors/contract.ts`).

---

## 4. Flux de Vérification et Lecture en direct

1. `POST /api/v1/connections` — chiffre (AES-256-GCM) et enregistre les identifiants dans `platform_connections`.
2. `POST /api/v1/connections/:id/sync` — `SyncOrchestrator` (`src/sync/orchestrator.ts`) déchiffre les identifiants en Zone 1 et met à jour les comptes découverts dans `platform_accounts` (sans copier de séances ni de métriques). Toute erreur (réseau, auth, quota) est consignée dans `last_sync_error`.
3. `POST /api/v1/athletes/:id/links` — rattache un compte externe à `ATH-XXX` (l'index unique empêche qu'un même compte soit lié à plusieurs athlètes).
4. **Lecture en direct (MCP / API)** — le pare-feu interroge directement la plateforme pour le compte lié, sans copie locale ni synchronisation préalable. Chaque requête entraîne donc un appel réseau vers la plateforme.

---

## 5. Comptes et Bootstrap

`src/db/migrate.ts` gère l'unique opération hors `CREATE TABLE IF NOT EXISTS` :

* **Premier lancement (`coaches` vide) :** `HALEX_ADMIN_USERNAME` et `HALEX_ADMIN_PASSWORD` sont requis (le démarrage est refusé sinon). Le compte administrateur créé n'a aucune donnée métier (`mfa_required = 0`, `totp_secret = NULL`, `mcp_api_key_hash = NULL`).
* **Création de coachs :** `CoachService.create` (API admin) génère la clé MCP (stockée en SHA-256) et le secret TOTP (chiffré), les affiche **une seule fois**, puis initialise les politiques par défaut via `seedCoachGlobalDefaults`.
* **Idempotence :** dès que la table `coaches` contient un compte, le bootstrap ne s'exécute plus (les variables d'environnement de bootstrap ne sont plus lues et peuvent être retirées du `.env`).
* **Suppression :** `DELETE FROM coaches` déclenche la suppression en cascade de ses `athletes`, `platform_connections`, `field_exposure_policies` (et, transitivement, de ses comptes et liens). Un garde-fou interdit la suppression ou la désactivation du dernier administrateur actif.

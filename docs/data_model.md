# Modèle de Données — HALex

## 1. Principes de Conception
* **Base unique locale :** toutes les données résident dans un fichier SQLite unique
  (`data/halex.db`), piloté par **Drizzle ORM** + `better-sqlite3`
  (`src/db/client.ts`). Le schéma est appliqué idempotamment
  (`CREATE TABLE IF NOT EXISTS`) — aucun moteur de migrations externe.
* **Deux zones, une seule base :** la séparation Private Core / exposition
  anonymisée est appliquée **au-dessus** de la base, par le pare-feu
  (`src/privacy/filter.ts`). La Zone 2 ne lit jamais les tables brutes :
  elle ne consomme que les résultats filtrés (pseudonymisation + allowlist).
* **Source préservée :** aucune unification en blob indifférenciable. Chaque
  séance et chaque métrique conserve sa provenance native (`source` =
  `"nolio"`, `"trainheroic"`, …) via `athlete_links` → `platform_accounts`.
* **Identifiants chiffrés :** `platform_connections.credentials_ciphertext`
  contient uniquement le ciphertext AES-256-GCM (préfixe `v1:`) — jamais le
  plaintext (voir `src/crypto/vault.ts`).
* **Multi-coach (tenancy) :** un déploiement héberge plusieurs coachs
  **entièrement isolés** — chacun porte son référentiel `ATH-XXX`, ses
  connexions, ses politiques, SA clé MCP et SON OTP. La colonne `coach_id`
  (FK `ON DELETE CASCADE` vers `coaches`) scope directement `athletes`,
  `platform_connections` et `field_exposure_policies` ; le reste
  (`platform_accounts`, `athlete_links`) est scopé
  **transitivement** par les FK (pas de colonne à double-maintenir).
  `opaque_code` est UNIQUE **par coach** : chaque coach repart de `ATH-001`
  sur SON référentiel. L'admin (`is_admin = 1`) est **pur** : aucune ligne
  `athlete` / `platform_connection` ne pointe sur lui.

---

## 2. Schéma Relationnel

### `coaches` — Comptes (le cœur du multi-tenant)
* `id` — TEXT PK (UUID)
* `username` — TEXT NOT NULL UNIQUE — identifiant de login (insensible à la
  casse au lookup)
* `display_name` — TEXT NOT NULL — nom d'affichage
* `is_admin` — INTEGER (0/1) — **admin pur** : gère les coachs (clé MCP,
  OTP, mot de passe, activer/supprimer) ; **aucune** donnée
  athlète/connexion à lui (structurellement : aucune FK ne pointe sur
  lui). Le compte « coach » classique a `is_admin = 0`.
* `is_active` — INTEGER (0/1) — compte désactivé = login refusé, clé MCP
  refusée, STDIO non sélectionnable.
* `password_hash` — TEXT NOT NULL — `saltHex:hashHex` (scrypt, natif
  `node:crypto` — cf `src/auth/password.ts`).
* `mfa_required` — INTEGER (0/1) — le login exige-t-il le code TOTP.
* `totp_secret` — TEXT NULL — secret base32 **chiffré** (vault AES-256-GCM,
  même format `v1:` que les credentials plateformes) ; NULL = pas de MFA.
* `mcp_api_key_hash` — TEXT NULL — **SHA-256** de la clé MCP Bearer ; le
  **plaintext n'est JAMAIS stocké** (lookup par hachage).
* `mcp_key_created_at` — INTEGER — horodatage de la clé courante (UI).
* `created_at` / `updated_at` — INTEGER.

### `athletes` — Référentiel privé (Zone 1)
* `id` — TEXT PK (UUID)
* `coach_id` — FK → `coaches.id` (ON DELETE CASCADE) — le coach qui porte
  cette fiche (tenancy)
* `real_name` — TEXT NOT NULL — nom réel (Zone 1 uniquement, jamais exposé)
* `alias` — TEXT NOT NULL — pseudo IA (ex. `Faucon`)
* `opaque_code` — TEXT NOT NULL — code opaque séquentiel `ATH-001`,
  `ATH-002`… **UNIQUE PAR COACH** (index `uq_athlete_coach_opaque` sur
  (`coach_id`, `opaque_code`) ; généré `MAX(SUBSTR(opaque_code, 5)) + 1`
  **dans le référentiel du coach**) — chaque coach repart de SON `ATH-001`
* `coach_notes` — TEXT — notes privées du coach (jamais transmises au MCP)
* `created_at` — INTEGER (Unix ts)

### `platform_connections` — Connexions chiffrées (Zone 1)
* `id` — TEXT PK (UUID)
* `coach_id` — FK → `coaches.id` (ON DELETE CASCADE) — le coach qui a
  configuré cette connexion (sa Nolio / sa TH)
* `source` — TEXT — id du connecteur dans le registre (`nolio`, `trainheroic`)
* `label` — TEXT — libellé affiché dans l'UI
* `credentials_ciphertext` — TEXT NOT NULL — AES-256-GCM des identifiants
* `last_sync_at` — INTEGER — horodatage de la dernière vérification
* `last_sync_error` — TEXT — dernier message d'erreur (sans secret)
* `created_at` — INTEGER

### `platform_accounts` — Comptes plateforme (Zone 1)
* `id` — TEXT PK (UUID interne)
* `connection_id` — FK → `platform_connections.id` (ON DELETE CASCADE) —
  scopé **transitivement** au coach par la connexion (pas de colonne
  `coach_id` à double-maintenir)
* `external_id` — TEXT — identifiant externe brut (Zone 1, jamais exposé)
* `external_name` — TEXT — nom brut retourné par la plateforme (Zone 1)
* `source` — TEXT
* `last_synced_at` — INTEGER
* `last_check_at` — INTEGER — horodatage de la dernière vérification du
  compte (« le compte fonctionne-t-il toujours ? » —
  `POST /api/v1/accounts/:id/check`), NULL si jamais vérifié
* `last_check_ok` — INTEGER — 1 = le compte est **toujours présent** côté
  plateforme sous ces identifiants, 0 = plus présent, NULL = jamais
  vérifié — c'est la pastille verte/rouge de l'UI Coach

### `athlete_links` — Association ATH-XXX ↔ compte
* `id` — TEXT PK (UUID)
* `athlete_id` — FK → `athletes.id` (CASCADE) — scopé transitivement au
  coach
* `source` — TEXT — plateforme d'origine du compte lié
* `platform_account_id` — FK → `platform_accounts.id` (CASCADE) — scopé
  transitivement au coach
* `linked_at` — INTEGER
* UNIQUE (`athlete_id`, `source`, `platform_account_id`)

### — Pas de tables `workouts` / `metrics` (lecture LIVE)
Les SÉANCES et les MÉTRIQUES ne sont **PAS persistées** en base : elles ne
vivent que sur la plateforme et sont lues **en direct** (LIVE) par le
pare-feu (`src/privacy/filter.ts`) au moment de la requête Zone 2 —
résolution du compte lié (via `athlete_links` → `platform_accounts`) →
credentials déchiffrés (Zone 1) → `fetchWorkouts` / `fetchMetrics` du
connecteur → façonnage + politique + épurement. Sur une base existante,
les tables `workouts` / `metrics` d'une version antérieure peuvent subsister
: HALex ne les crée plus (pas de moteur de migrations) et les **purge au
démarrage** si elles subsistent (`DROP TABLE` idempotent — même mécanisme
que la purge de `public_url`) ; AUCUNE requête n'y touche.

### `field_exposure_policies` — Registre de gouvernance champ par champ
* `id` — TEXT PK (UUID)
* `coach_id` — FK → `coaches.id` (ON DELETE CASCADE) — **SCOPÉ PAR COACH** :
  la `scope = 'global'` est la politique globale **de ce coach** (ses
  athlètes) ; un `PolicyService` est construit pour UN `coachId` — il ne
  voit que les lignes de ce coach
* `scope` — TEXT — `global` | `athlete`
* `athlete_id` — TEXT — UUID HALex si `scope = 'athlete'`, sinon NULL
* `source` — TEXT — source du champ
* `field_key` — TEXT — clé canonique du manifeste
  (ex. `metrics.hrv_rmssd`, `workouts.comments`)
* `is_exposed` — INTEGER (0/1) — `0` = masqué ; `1` = exposé
* `acknowledged_at` — INTEGER — acquittement de l'avertissement (audit de la confirmation du coach)
* `updated_at` — INTEGER
* UNIQUE (`coach_id`, `scope`, `athlete_id`, `source`, `field_key`)

**Règles d'évaluation (effective state) :**
1. Une ligne `scope = 'athlete'` l'emporte sur le `global`.
2. `hard_blocked` → toujours `0`, même si une ligne `is_exposed = 1` erronée
   existait (le filtre re-vérifie la classification).
3. Passage de `sensitive_hidden_by_default` à `1` sans `acknowledged` → refusé
   par `PolicyService.setExposure` (`SensitiveFieldError`).

**Graine initiale (par coach) :** `seedCoachGlobalDefaults(raw, coachId)`
(`src/privacy/policy-service.ts`) crée, **pour ce coach**, les lignes
`global` de chaque manifeste de connecteur — `standard` → 1, tout le reste
→ 0 (confidentialité par défaut). **Idempotent et non destructif** : seules
les lignes MANQUANTES sont créées ; l'état du coach (ses toggles) n'est
jamais réinitialisé. C'est appelé à la **création** d'un coach (API admin).

### `passthrough_audit` — Traçabilité du passthrough natif (Zone 1)
* `id` — TEXT PK (UUID)
* `source` — TEXT — source de la requête
* `athlete_id` — TEXT NULL — UUID interne de l'athlète ciblé
  (`NULL` = compte propre du coach)
* `method` — TEXT — `GET|POST|PATCH|DELETE`
* `path` — TEXT — chemin de l'API (tronqué à 500)
* `status` — INTEGER — statut HTTP de la plateforme
* `ok` — INTEGER (0/1)
* `created_at` — INTEGER
* index `idx_passthrough_audit_created` sur `created_at`

Journal d'audit, pas un référentiel : pas de FK, pas de cascade. Le **corps**
de la requête n'est jamais conservé (il peut porter du texte libre) ; la
réponse non plus (épurée avant Zone 2, jamais persistée).

---

## 3. Classes de Champs (manifestes des connecteurs)
| Clé | Classe | Règle |
| --- | --- | --- |
| `identity.real_name` | `hard_blocked` | Nom réel — inexportable structurellement |
| `identity.external_ids` | `hard_blocked` | IDs externes — inexportables |
| `location.gps_stream` | `hard_blocked` | Traces GPS — inexportables |
| `credentials.api_tokens` | `hard_blocked` | Secrets — inexportables |
| `workouts.summary`, `workouts.detail` | `standard` | Exposés par défaut |
| `workouts.comments` | `sensitive_hidden_by_default` | Texte libre (santé/identité) |
| `metrics.hrv_rmssd` / `resting_hr` / `sleep_quality` / `fatigue` / `body_weight` / `free_text` | `sensitive_hidden_by_default` | Données de santé — masquées par défaut (le genre de données couvertes par des lois de protection des données : Loi 25 (Québec), RGPD, HIPAA, …) |
| `metrics.rpe` | `standard` | Effort perçu |

Manifestes par connecteur : `src/connectors/nolio/connector.ts` et
`src/connectors/trainheroic/connector.ts`. Blocs structurels communs :
`HARD_BLOCKED_ALWAYS` dans `src/connectors/contract.ts`.

---

## 4. Flux de Vérification + Lecture LIVE
1. `POST /api/v1/connections` → identifiants chiffrés (AES-256-GCM) dans
   `platform_connections`.
2. `POST /api/v1/connections/:id/sync` → « vérification » :
   `SyncOrchestrator` (`src/sync/orchestrator.ts`) déchiffre les identifiants
   (Zone 1 uniquement) et **upsert les comptes découverts**
   (`platform_accounts`) — AUCUNE donnée de séances/métriques n'est copiée.
   C'est la liste des comptes que les identifiants donnent droit à voir ;
   l'échec (réseau, auth, quota) est tracé dans `last_sync_error`.
3. `POST /api/v1/athletes/:id/links` → rattache un compte à `ATH-XXX`
   (un compte = un seul athlète, l'index `uq_athlete_link_source_account`
   empêche le double rattachement).
4. **Lecture LIVE** (MCP / API) : le pare-feu lit les séances/métriques
   **en direct** de la plateforme pour le compte lié — pas de synchro
   préalable, pas de copie locale. Chaque lecture = un aller-retour
   plateforme réel (le coût assumé du choix live).

L'idempotence est garantie par les index uniques : une re-vérification
met à jour, ne duplique pas.

---

## 5. Comptes & Bootstrap (version fraîche)

`src/db/migrate.ts` porte LA seule opération qui n'est PAS couverte par le
simple `CREATE TABLE IF NOT EXISTS` :

* **Bootstrap (1er lancement, `coaches` vide) :** `HALEX_ADMIN_USERNAME` +
  `HALEX_ADMIN_PASSWORD` sont **requis** (sinon refus de démarrage — pas de
  mode dev). Crée le 1er **admin** (pur : `mfa_required = 0`,
  `totp_secret = NULL`, `mcp_api_key_hash = NULL` — AUCUNE donnée à lui).
* **Coachs créés par l'admin :** `CoachService.create` (API admin) génère
  SA clé MCP (hachée SHA-256) + SON TOTP (chiffré vault), retournés
  **UNE SEULE FOIS**, et appelle `seedCoachGlobalDefaults`.

**Idempotent** : `coaches` non vide ⇒ NE FAIT RIEN (les comptes vivent dans
la base ; les env de bootstrap ne sont PLUS lus et peuvent être retirés du
`.env` après le 1er lancement).

Full version fraîche : **PAS** de migration legacy, PAS de « coach
héritier » — les anciennes variables `HALEX_FIRST_COACH_USERNAME` /
`HALEX_UI_PASSWORD` / `HALEX_UI_TOTP_SECRET` / `HALEX_MCP_API_KEY`
n'existent plus.

Suppression d'un coach = `DELETE FROM coaches` → **CASCADE** SQLite sur
ses `athletes`, `platform_connections`, `field_exposure_policies` (et
transitivement comptes/liens). Garde : pas de suppression ni
désactivation du **dernier admin actif**.

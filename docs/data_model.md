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
* **Identifiants chiffrés au repos :** `platform_connections.credentials_ciphertext`
  contient uniquement le ciphertext AES-256-GCM (préfixe `v1:`) — jamais le
  plaintext (voir `src/crypto/vault.ts`).

---

## 2. Schéma Relationnel

### `athletes` — Référentiel privé (Zone 1)
* `id` — TEXT PK (UUID)
* `real_name` — TEXT NOT NULL — nom réel (Zone 1 uniquement, jamais exposé)
* `alias` — TEXT NOT NULL — pseudo IA (ex. `Faucon`)
* `opaque_code` — TEXT NOT NULL UNIQUE — code opaque séquentiel `ATH-001`, `ATH-002`…
  (géné : `MAX(SUBSTR(opaque_code, 5)) + 1`)
* `coach_notes` — TEXT — notes privées du coach (jamais transmises au MCP)
* `created_at` — INTEGER (Unix ts)

### `platform_connections` — Connexions chiffrées (Zone 1)
* `id` — TEXT PK (UUID)
* `source` — TEXT — id du connecteur dans le registre (`nolio`, `trainheroic`)
* `label` — TEXT — libellé affiché dans l'UI
* `credentials_ciphertext` — TEXT NOT NULL — AES-256-GCM des identifiants
* `last_sync_at` — INTEGER — horodatage de la dernière synchronisation
* `last_sync_error` — TEXT — dernier message d'erreur (sans secret)
* `created_at` — INTEGER

### `platform_accounts` — Comptes plateforme (Zone 1)
* `id` — TEXT PK (UUID interne)
* `connection_id` — FK → `platform_connections.id` (ON DELETE CASCADE)
* `external_id` — TEXT — identifiant externe brut (Zone 1, jamais exposé)
* `external_name` — TEXT — nom brut retourné par la plateforme (Zone 1)
* `source` — TEXT
* `last_synced_at` — INTEGER

### `athlete_links` — Association ATH-XXX ↔ compte
* `id` — TEXT PK (UUID)
* `athlete_id` — FK → `athletes.id` (CASCADE)
* `source` — TEXT — plateforme d'origine du compte lié
* `platform_account_id` — FK → `platform_accounts.id` (CASCADE)
* `linked_at` — INTEGER
* UNIQUE (`athlete_id`, `source`, `platform_account_id`)

### `workouts` — Séances normalisées (provenance conservée)
* `id` — TEXT PK (UUID interne HALex)
* `source` — TEXT — `"nolio"`, `"trainheroic"`, …
* `platform_account_id` — FK → `platform_accounts.id` (CASCADE)
* `external_workout_id` — TEXT — id brut plateforme (**Zone 1**, supprimé
  par le filtre avant Zone 2)
* `date` — TEXT `YYYY-MM-DD`
* `title` — TEXT
* `summary_json` — TEXT NOT NULL — JSON normalisé
  (ex. `{"type":"run","distance_km":12.4,"pace":"5'10/km"}` ou
  `{"type":"strength","main_lift":"Squats"}`)
* `detail_json` — TEXT — détail série par série (optionnel)
* `comments` — TEXT — commentaire libre de l'athlète (**sensible**, masqué
  par défaut ; jamais fusionné dans `summary_json` pour ne pas fuiter via un
  champ standard)
* `duration_min` — INTEGER
* `recorded_at` — INTEGER
* UNIQUE (`source`, `external_workout_id`, `platform_account_id`)

### `metrics` — Métriques quotidiennes / readiness par source
* `id` — TEXT PK (UUID)
* `source` — TEXT
* `platform_account_id` — FK → `platform_accounts.id` (CASCADE)
* `date` — TEXT `YYYY-MM-DD`
* `values_json` — TEXT NOT NULL — JSON de valeurs brutes indexé par clés du
  manifeste : `hrv_rmssd`, `resting_hr`, `sleep_quality`, `fatigue`, `rpe`,
  `body_weight`, `free_text`, …
* `recorded_at` — INTEGER

### `field_exposure_policies` — Registre de gouvernance champ par champ
* `id` — TEXT PK (UUID)
* `scope` — TEXT — `global` | `athlete`
* `athlete_id` — TEXT — UUID HALex si `scope = 'athlete'`, sinon NULL
* `source` — TEXT — source du champ
* `field_key` — TEXT — clé canonique du manifeste
  (ex. `metrics.hrv_rmssd`, `workouts.comments`)
* `is_exposed` — INTEGER (0/1) — `0` = masqué ; `1` = exposé
* `acknowledged_at` — INTEGER — acquittement de l'avertissement (audit de la confirmation du coach)
* `updated_at` — INTEGER
* UNIQUE (`scope`, `athlete_id`, `source`, `field_key`)

**Règles d'évaluation (effective state) :**
1. Une ligne `scope = 'athlete'` l'emporte sur le `global`.
2. `hard_blocked` → toujours `0`, même si une ligne `is_exposed = 1` erronée
   existait (le filtre re-vérifie la classification).
3. Passage de `sensitive_hidden_by_default` à `1` sans `acknowledged` → refusé
   par `PolicyService.setExposure` (`SensitiveFieldError`).

**Graine initiale :** `PolicyService.seedGlobalDefaults()` crée, à chaque
démarrage, les lignes `global` de chaque manifeste de connecteur —
`standard` → 1, tout le reste → 0 (confidentialité par défaut).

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

## 4. Flux de Synchronisation
1. `POST /api/v1/connections` → identifiants chiffrés (AES-256-GCM) dans
   `platform_connections`.
2. `POST /api/v1/connections/:id/sync` → `SyncOrchestrator`
   (`src/sync/orchestrator.ts`) : déchiffre (Zone 1 uniquement), upsert
   `platform_accounts`, puis `workouts` / `metrics` par compte **lié**
   (fenêtre glissante 90 j par défaut).
3. `POST /api/v1/athletes/:id/links` → rattache un compte synchronisé à
   `ATH-XXX` (un compte = un seul athlète, la FK `uq_athlete_link_source_account`
   empêche le double rattachement).

L'idempotence est garantie par les index uniques : une re-synchronisation
met à jour, ne duplique pas.

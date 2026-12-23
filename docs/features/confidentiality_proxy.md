# Feature Spec : Connecteurs & Pare-feu de Confidentialité (`src/connectors` + `src/privacy`)

## 1. Contrat `PlatformConnector` (`src/connectors/contract.ts`)

Un connecteur est déclaratif et expose :
* `id` / `label` — identifiant stable de source (`"nolio"`, `"trainheroic"`, `"garmin"`).
* `authSchema` — liste des champs d'authentification (`apiKey`, `password`, `text`), utilisée pour générer le formulaire dynamique de `/connections`.
* `fieldManifest` — catalogue des champs produits et leur classe de confidentialité (voir §2).
* `listAccounts(creds)` — comptes ou athlètes visibles pour la liaison. C'est aussi la **passe de vérification unique** : le fait que la plateforme y réponde prouve que les credentials fonctionnent (pas de verbe « tester » séparé) ; la création de connexion et le bouton « Vérifier maintenant » l'exécutent, et elle rafraîchit le statut des comptes liés (`last_check_at` / `last_check_ok`).
* `fetchWorkouts(creds, account, window)` — séances brutes en Zone 1 (incluant les séances planifiées dans la fenêtre demandée).
* `fetchMetrics(creds, account, window)` — métriques brutes en Zone 1.
* `planWorkout?(creds, account, plan)` — écriture optionnelle, accessible uniquement via `halex_plan_workout` ou `Planner` (`src/planner.ts`). Le `Planner` résout `ATH-XXX` vers les comptes liés en Zone 1, déchiffre les identifiants et ne remonte en Zone 2 que l'alias, le code opaque et un résumé sans identifiant externe ni nom réel. Un connecteur non compatible renvoie un refus explicite.
  * **TEXTE** : nom de sport, durée, distance, RPE, description (ex. Nolio, bloc texte TrainHeroic).
  * **STRUCTURÉE** : exercices de la bibliothèque avec séries, répétitions, charges, RPE et supersets (TrainHeroic uniquement).
* `searchLibrary?(creds, query, limit)` — recherche dans la bibliothèque d'exercices du compte (y compris les exercices ajoutés par le coach sur TrainHeroic), utilisée avant une planification structurée (`halex_search_exercises`). Chaque `ExerciseMatch` porte `hasVideo` (`true` si l'exercice a une vidéo de démonstration) et les résultats sont classés « version avec vidéo d'abord » (tri stable) : un même exercice en standard (vidéo) ET en custom (sans vidéo) est proposé dans sa version avec vidéo en premier.
* `history?(creds, account, query)` — lecture LIVE optionnelle au-delà de la fenêtre de `halex_get_workouts`, discriminée par `kind` (`exercise`, `records`, `analytics`) avec fenêtre optionnelle. Les données brutes sont façonnées par `src/history.ts` (scopé par coach) puis épurées par `src/privacy/scrub.ts` avant la Zone 2.
* `passthroughCall?(creds, account, req)` — exécution brute vers l'API native de la plateforme (ex. Nolio `POST /planned/trainings/`, `PATCH`/`DELETE`, `GET /sports/`). Retourne la réponse brute + `meta` (`metricKeyById`) sans filtrage : l'épuration est assurée par le gateway et `src/privacy/scrub.ts`. `sensitiveIdPrefixes` (ex. `["usr_"]`) indique les préfixes d'identifiants d'athlète à réécrire vers `ATH-XXX`.

### Registre extensible (`src/connectors/registry.ts`)
Ajouter une source consiste à créer `src/connectors/<source>/connector.ts` et à l'enregistrer dans le registre, sans modifier les autres points d'entrée.

### Mode brouillon (sandbox en mémoire)
* **Activation :** les variables `HALEX_MOCK_NOLIO`, `HALEX_MOCK_TRAINHEROIC` et `HALEX_MOCK_GARMIN` font autorité par connecteur. Dès qu'au moins une clé est active, l'application et le MCP basculent sur la base dédiée `HALEX_MOCK_DB_PATH` (une bannière l'indique dans l'UI, et les connexions portent le tampon **BROUILLON** ou **OFFICIELLE**).
* **Comportement :** fausse API en mémoire (`src/connectors/mock.ts` + `mock-state.ts`), zéro réseau, état mutable et éphémère (réinitialisé au redémarrage à partir d'une graine déterministe). Les fixtures reproduisent le profil de chaque source (endurance + splits/HRV/sommeil pour Nolio ; blocs/exercices/supersets/RPE pour TrainHeroic ; activités GPS course/cyclisme + métriques quotidiennes pour Garmin).
* **Isolation :** hors mode brouillon, `mock://` est refusé (`400`). `npm run mock:reset` réinitialise l'instance brouillon sans toucher à la base réelle.

### 1bis. Nolio — API v2 (réelle)
* **Base & URL :** accepte la racine (`https://www.nolio.io`) ou le préfixe complet (`https://www.nolio.io/api/v2`) ; un champ vide retombe sur `https://www.nolio.io/api/v2`. Les routes exigent la barre finale.
* **Authentification :** Personal Access Token (`nolio_sk_…`) en `Authorization: Bearer <PAT>` (pas de flux OAuth).
* **Lectures :** `GET /me/`, `GET /me/athletes/`, `GET /real/trainings/` (`?athlete=usr_…` omis pour le compte propre), `GET /planned/trainings/` (filtrage de dates côté client), `GET /metrics/items/`, `GET /metrics/values/`, `GET /sports/`.
* **Écriture :** `POST /planned/trainings/` (`PlannedTrainingCreateRequest` avec `athletes: [usr_…]`, jamais `?athlete=` en création) ; renvoie `201 { id: ptrn_… }`.
* **Pagination & quotas :** keyset (`limit` max 100, `starting_after`, plafond 50 pages). Limites : 2 500 ops/h, 8 000/j ; `429` retenté deux fois en respectant `Retry-After` (plafonné à 60 s).
* **Erreurs & métriques :** enveloppe `{"error":{code,message}}` reformulée sans exposer de secret. Chaque `item` (`mti_…`) est mappé vers une clé canonique du manifeste ; tout item inconnu est écarté.

### 1ter. TrainHeroic — API (réelle, SDK officiel)
* **SDK :** utilise `@trainheroic-unofficial/js` directement, sans backend intermédiaire.
* **Authentification :** e-mail + mot de passe (`POST /auth` → `session-token`, re-login automatique sur 401/403). Client SDK mis en cache par identifiants (jamais de secret dans la clé de cache ; chiffrement au repos via `HALEX_MASTER_KEY`).
* **Comptes :** roster coach (`/v5/athletes`) avec repli sur le compte personnel (`GET /user/simple`).
* **Lectures :** séances via `/3.0/coach/athlete/programworkout/range/{athleteId}` (repli sur `/3.0/athlete/programworkout/range` uniquement sur `4xx`, jamais sur `5xx`). `presentAthleteWorkouts` fusionne prescrit et réalisé.
* **Historique (`history`) :**
  * `exercise` : `fetchExerciseHistoryDetail` (titre résolu via `fetchExerciseHistoryList`) ;
  * `records` : `fetchWorkingMaxes` + `fetchAthleteMainLiftPRs` ;
  * `analytics` : `queryAnalytics` par athlète.
* **Champs :** `metrics.rpe` ; pas de flux quotidien `free_text` ni `body_weight` (les notes libres de l'athlète relèvent de `workouts.comments`).
* **Écriture & dry-run :** passthrough non implémenté. `planWorkout` publie via `buildSession` + `publish` en mode **TEXTE** ou **STRUCTURÉE** (validation des unités contre la bibliothèque avant toute écriture). `dryRun` valide sans écrire et retourne un aperçu (`preview`) sans identifiant externe.

### 1quater. Garmin (source `garmin` — TROIS formes d'auth, EXCLUSIVES par athlète)

**Trois formes d'authentification, UNE source (`garmin`) — 1 mode par athlète** (2ᵉ liaison Garmin sur la même fiche = `409`) :
* **Mode « clé API » (implémenté) — CLÉ API par athlète, LECTURE SEULE.** Chaque athlète client fournit SA clé API Garmin Personal (partage de suivi) ; HALex ne stocke JAMAIS le e-mail/mot de passe Garmin, uniquement la clé (révocable), chiffrée au repos par le vault. **1 clé = 1 compte** : pas d'énumération de comptes (contrairement à Nolio) — le compte unique = une clé, lié par le coach à un `ATH-XXX` (création en une étape **sur la fiche de l'athlète** — voir `docs/features/coach_ui.md` ; la carte de l'écran Connexions n'est qu'un rappel + raccourci). `planWorkout`/`passthroughCall` : refus explicites (« la clé API est en lecture seule »).
* **Mode « SSO » (implémenté) — e-mail + mot de passe de l'ATHLÈTE, rattachés à sa fiche.** Lecture (**pleine parité** avec le mode clé : séances **réalisées** (activités) + séances **planifiées** (agenda daté) + métriques quotidiennes — tous les modes lisent les MÊMES services `connectapi`) + **écriture** (planification) sur le compte Garmin Connect de l'athlète. L'e-mail + le mot de passe **transitent** à la création (mémoire uniquement) puis sont **JETÉS** après la vérification d'office : **seule la `refresh_token` DI persiste** (chiffrée AES-256-GCM) — la session tient du **rafraîchissement silencieux** du DI (pas de re-login, survit aux redémarrages), identique au mode lien. Le flux d'auth est le **SSO mobile Garmin** (non documenté, **fragile** — Cloudflare/2FA/captcha/429, aucun SLA) : page sign-in (pose les cookies) → login mobile (cookies + `Referer`/`Origin`) → `serviceTicketId` → **échange DI** (`diauth.garmin.com/di-oauth2-service/oauth/token`, chaque `DI_CLIENT_ID` à tour) → `access_token`/`refresh_token`. Le compte unique est `externalId = "self"` (libellé « Compte Garmin (SSO) ») — c'est le compte du login, rattaché à la fiche. Écriture : `planWorkout` (template `POST /workout-service/workout` puis agenda `POST /workout-service/schedule/{workoutId}`, via le **chemin opaque standard** ATH-XXX) + `passthroughCall` (Bearer `https://connectapi.garmin.com/…`, réponse épurée avant Zone 2). `dryRun` honoré côté HALex (l'API n'a pas de `dry_run` natif : la preview est construite sans rien écrire). La planification STRUCTURÉE (`exercises`) est refusée (forme TEXTE uniquement) ; pas de `history`, pas de `searchLibrary`. Voir `docs/features/garmin.md` §1ter (risques).
* **Mode « SSO — sans mot de passe » (implémenté) — via lien temporaire.** L'**athlète** saisit **SON** e-mail + mot de passe dans une **page publique sans session** (`GET/POST /garmin-link/<code>` — code à usage unique : SHA-256 stocké, TTL 30 min, 3 tentatives) ; HALex exécute le flux SSO d'office (login + échange DI) puis **jette l'e-mail + le mot de passe** : **seule la `refresh_token` DI persiste** (chiffrée AES-256-GCM) — **plus aucun secret de niveau compte n'est tenu**. Lecture + écriture **identiques au SSO** (mêmes services `connectapi`, `planWorkout`/`passthroughCall` via le chemin opaque ATH-XXX, refus sans `athleteId`) ; le mode est **dérivé de la forme des credentials** (`refresh_token` sans `api_key`/`username`) ; le refresh est **silencieux** (`grant_type=refresh_token`, résolu en mémoire par `resolveLiveCredentials` — jamais persisté ; la `refresh_token` est **re-chiffrée** si le serveur DI la rotationne). À l'échec du refresh (mdp Garmin changé/révocation) : pas de repli — nouveau lien temporaire. La **page publique est EN/FR** : auto-détection `Accept-Language` + **option** sur la page (sélecteur Auto/English/Français persisté `halex-ui-lang` — **la même clé que l'UI coach** : une langue par navigateur ; `src/public-i18n.ts`) ; les réponses **serveur** des POST publics restent en **français**. Voir `docs/features/garmin.md` §1quater.
* **Révocation auto-service (implémenté) — l'ATHLÈTE coupe SON accès, sans le coach.** Le coach génère le **lien** (bouton « **Révoquer…** » du sous-bloc Garmin de la fiche, `POST /api/v1/athletes/:id/garmin-revoke` — **1 code par connexion vivante** : régénérer **remplace** l'ancien, `409` si déjà révoquée ou mode **clé API** ; le **code n'est JAMAIS stocké en clair** — SHA-256, `garmin_revokes`) ; l'athlète l'ouvre **SANS session HALex** (`POST /garmin-revoke/<code>` — idempotent). Effet : la connexion **persiste** (compte **ROUGE « Révoqué »** dans l'UI — `linked_accounts.revoked = 1`, pas de suppression) mais la **`refresh_token` est JETÉE au repos** (`credentials_ciphertext` re-chiffrée **vide**) et le **cache « live » est purgé** (`clearLiveTokens`) → **plus aucune donnée ne transite** : les lectures LIVE (`filter.ts` / `history.ts` / `planner.ts` / `passthrough.ts`) **filtrent `revoked_at IS NULL`** (pas d'appel réseau, pas d'erreur, résultat **vide**), le sync **saute** la connexion (`{ revoked: true }`). La page publique ne montre que le **pseudo `ATH-XXX`** (jamais le nom réel) ; la page « déjà révoqué » tant que `revoked_at` est posé. La **page publique est EN/FR** (même mécanique que la page temp-link : auto-détection `Accept-Language` + option sur la page persistée `halex-ui-lang`, `src/public-i18n.ts`). Pour **tuer** la `refresh_token` côté Garmin (fuite) : l'athlète change son mdp Garmin (pas d'API de révocation documentée). Le « Supprimer » reste le purge total. Voir `docs/features/garmin.md` §1quinquies.

**Contrat d'auth (vérifié) :**
* **Échange de token :** `POST /personalapitoken-service/personal-api/personal-api-key/token` avec `Authorization: ApiKey <clé>` → le corps est un **JWT nu** (texte, pas du JSON), valide ~24 h, **pas de refresh token** ; l'échange est la passe de vérification (clé valide = JWT échangé).
* **Appels de données :** `Authorization: Bearer <token>` + en-tête `Accept` wildcard (le `application/json` → HTTP 406).
* **Quota :** ~100 req/min ; un `429` porte `retryInSeconds` (honoré + retent, attente plafonnée à 30 s).
* **Jour vide :** 204 / `null` / `[]` — interprété comme une liste vide.
* **Plafonds de plage (catégorie officielle) :** `steps`/`stress` ≤ 28 j, `hydration`/`sleep`/`bodyBattery` ≤ 31 j, `weight` ≤ 180 j, `dailysummaries` ≤ 1 an (366 j), recherche d'activités `limit` ≤ 200 (≥ 250 → 500). Les fenêtres sont plafonnées par endpoint.

**Lectures :**
* **Séances :** `GET /activitylist-service/activities/search/activities?startDate&endDate&sortBy=startLocal&sortOrder=asc&start&limit` (pagination par offset, `limit` 100).
* **Métriques quotidiennes (agrégat par date) :** `/usersummary-service/v2/dailysummaries` (pas/calories/stress/Body Battery/FC repos), `/hrv-service/hrv/daily/{from}/{to}` (`lastNightAvg`), `/sleep-service/sleep/dailySleepSummariesByDate` (score global `sleepScores.overall.value`), `/weight-service/weight/all/{from}/{to}` (DTO en **grammes** → kg).
* **Profil (best-effort, nom d'affichage) :** `/userprofile-service/userprofile/settings` — jamais de PII persistée au-delà du nom.

**Portée par mode :** l'API Personal (mode clé) est 100 % GET — `planWorkout`/`passthroughCall` y sont **refusés** (« la clé API est en lecture seule ») ; le mode SSO les porte (template + agenda, passthrough Bearer — réponse épurée par `src/privacy/scrub.ts` avant Zone 2, refus sans `athleteId` : pas de « compte propre » Garmin). `history`/`searchLibrary` : inimplémentés pour tous les modes (« Source sans historique »).

**GPS / PII :** les DTO d'activité portent `startLatitude`/`startLongitude` — ils sont structurellement exclus du `summary` (`hard_blocked`, jamais recopiés). Le manifeste Garmin : `workouts.summary`/`workouts.detail` + `metrics.steps`/`metrics.calories`/`metrics.stress` = `standard` ; `metrics.hrv_rmssd`/`metrics.resting_hr`/`metrics.sleep`/`metrics.body_battery`/`metrics.body_weight` = `sensitive_hidden_by_default` (masqués par défaut, Loi 25).

**Brouillon :** `HALEX_MOCK_GARMIN` — fausse API en mémoire, zéro réseau, **1 compte `self`** par connexion (pas d'état mock partagé entre plusieurs connexions) : mode clé = fixtures déterministes (activités GPS course/cyclisme **sans coordonnées** + métriques quotidiennes) ; mode SSO = le compte `self` du login « existe » (pas de SSO réel), `planWorkout` écrit dans l'état partagé (visible à la lecture LIVE suivante), `passthroughCall` lit/écrit l'état.

---

## 2. Règles de Confidentialité par Défaut

Mécaniques génériques de protection des données (compatibles avec des cadres comme la Loi 25 au Québec, le RGPD ou HIPAA, sans dépendre d'un texte unique) :

* **`hard_blocked` :** identité (nom réel, e-mail, DOB, adresse, téléphone), GPS, secrets. Inexportables structurellement, même si une politique erronée indique `is_exposed = 1`.
* **`sensitive_hidden_by_default` :** commentaires libres, notes santé/douleur, poids, HRV, FC au repos, sommeil. Masqués par défaut (`is_exposed = 0`) ; déblocage uniquement avec confirmation explicite (`acknowledged: true`, horodatée dans `acknowledged_at`).
* **`standard` :** exposés par défaut (résumés de séances, RPE).
* **Métriques (`halex_get_metrics`) :** ne retourne que les clés autorisées. Si aucune n'est active, renvoie une liste vide accompagnée d'une note distinguant l'absence de données côté plateforme du masquage par politique.
* **Tenancy :** `PolicyService` est instancié pour un `coach_id`. `seedCoachGlobalDefaults` (idempotent et non destructif) initialise les règles globales à la création du coach.

---

## 3. Parcours Opt-in (Modale d'Avertissement)

1. Dans l'UI, passer un champ sensible de `OFF` à `ON` ouvre une modale d'avertissement obligatoire.
2. `POST /api/v1/privacy` n'accepte `is_exposed = 1` sur un champ sensible qu'avec `acknowledged = true` (sinon `SensitiveFieldError` / `requiresAcknowledgement`).
3. `PolicyService.setExposure` rejette toute tentative d'exposer un champ `hard_blocked`.
4. `acknowledged_at` est conservé pour traçabilité.

---

## 4. Pare-feu (`src/privacy/filter.ts`) — Frontière Zone 1 → Zone 2

* **Isolation par coach :** `PrivacyFilter` est construit pour un `coach_id` (session UI, clé Bearer MCP HTTP, ou `HALEX_MCP_COACH` en STDIO). Tout code `ATH-XXX` absent du périmètre du coach est traité comme inconnu.
* **Filtrage systématique :** s'applique à toutes les sorties (MCP, API REST, prévisualisation). Supprime `external_workout_id`, `external_id`, `external_name`, `rawAthleteLabel`, GPS et secrets.
* **`summaryOnly` (défaut `true`) :** omet le détail série par série pour préserver le contexte LLM.
* **Prévisualisation métriques :** distingue explicitement l'absence de valeurs retournées par la plateforme du masquage par politique.
* **Passthrough (`src/privacy/scrub.ts`) :** épuration JSON récursive et non mutative :
  * masque les clés `hard_blocked` (identité, GPS, secrets) ;
  * réécrit les identifiants d'athlète (`usr_…`) vers `ATH-XXX` + pseudo (priorité au premier lien si multi-fiches, sinon `[compte externe non lié]`), en adaptant le nom uniquement pour les références d'athlète ;
  * applique la politique effective aux valeurs de métriques connues du manifeste ;
  * tronque les réponses dépassant 120 000 caractères avec un aperçu et des conseils de pagination.
* **Imposition de la cible (`src/passthrough.ts`) :** force `params.athlete` / `body.athletes` sur le compte lié (ou les retire pour le compte propre) et interdit `body.group` sur un `ATH-XXX` ou `athletes` sur le compte propre.
* **Audit :** journalise chaque appel dans `passthrough_audit` sans jamais stocker le corps de la requête.

---

## 5. Surface API Privée (Zone 1 — `127.0.0.1`)

Toutes les routes `/api/v1/*` sont scopées au `coach_id` de session ; `/api/v1/admin/*` est réservé aux administrateurs (`403` sinon).

* `GET/POST /api/v1/connections` — création chiffrée et liste (secrets masqués `••••`). La **création** déclenche la vérification d'office (passe unique) et remonte le résultat dans la réponse (`check: { ok, accounts }` ou `{ ok: false, error }`).
* `POST /api/v1/connections/:id/sync` — la passe de vérification unique (upsert des comptes découverts + rafraîchissement du statut des comptes liés : présent dans la liste fraîche = 1, absent = 0), sans copie de séances/métriques. Retourne `{ ok: false, error }` (HTTP 200) en cas d'échec applicatif/réseau.
* `DELETE /api/v1/connections/:id` — suppression avec cascade SQLite (modale de confirmation côté UI).
* `GET /api/v1/links/available` — comptes découverts non rattachés à un `ATH-XXX`.
* `GET /api/v1/connections/:id/accounts` — comptes découverts d'une connexion.
* `GET/POST /api/v1/athletes` — gestion du référentiel privé et génération de `ATH-XXX`.
* `POST /api/v1/athletes/:id/links` — liaison d'un compte découvert à un athlète (initialise le statut du compte d'office : `last_check_ok = 1`, `last_check_at` = horodatage, zéro appel réseau).
* `GET/POST /api/v1/privacy` — lecture/mise à jour (`scope=global|athlete`). En lecture `athlete`, retourne l'état effectif de tous les champs avec `effectiveScope`. En écriture `athlete`, exige `athlete_id` (refus sinon) ; repasser un champ à `OFF` ne demande pas d'acquittement.
* `GET /api/v1/preview` — aperçu exact du payload anonymisé produit pour le MCP.

# Feature Spec : Connecteurs & Pare-feu de Confidentialité (`src/connectors` + `src/privacy`)

## 1. Contrat `PlatformConnector` (`src/connectors/contract.ts`)
Un connecteur est *déclaratif* et implémente :
* `id` / `label` — identifiant stable de source (`"nolio"`, `"trainheroic"`).
* `authSchema` — liste des champs d'authentification (`apiKey`, `password`,
  `text`) : elle génère le **formulaire dynamique** de l'écran
  `/connections` de l'UI Coach.
* `fieldManifest` — l'ensemble des champs produits et leur classification
  (cf. §3).
* `testConnection(creds)` — vérification sans side-effect lourd.
* `listAccounts(creds)` — comptes/athlètes visibles pour la liaison.
* `fetchWorkouts(creds, account, window)` — séances brutes (Zone 1) ; la
  fenêtre est celle du lecteur (pare-feu) : le **futur** (séances
  **planifiées**) est lisible sur la même lecture que le passé.
* `fetchMetrics(creds, account, window)` — métriques brutes (Zone 1).
* `planWorkout?(creds, account, plan)` — **écriture optionnelle** :
  planifier une séance sur la plateforme. Elle n'est atteignable que
  depuis l'outil MCP `halex_plan_workout` (exception documentée — voir
  `mcp.md` §3.5) ou la synthèse du `Planner` (`src/planner.ts`). Le
  `Planner` résout l'opaque `ATH-XXX` vers les comptes **liés** (Zone 1),
  déchiffre les credentials (Zone 1) et ne remonte en Zone 2 que
  l'opaque + le pseudo + le récapitulatif de la demande : jamais
  d'identifiant externe, jamais de nom réel. Un connecteur sans
  implémentation renvoie un motif de refus explicite (« source sans
  écriture »). Deux formes de `plan` : **TEXTE** (`sportName` +
  distance/durée/RPE/description — Nolio, bloc texte TrainHeroic) et
  **STRUCTURÉE** (`exercises` : exercices de la bibliothèque,
  séries/reps/poids/RPE/supersets — TrainHeroic uniquement).
* `searchLibrary?(creds, query, limit)` — **bibliothèque d'exercices**
  (lecture, optionnelle) : la bibliothèque du compte de la plateforme
  (TrainHeroic : `ExerciseLibrary.search` du SDK — **y compris les
  exercices ajoutés par le coach**). Sert l'étape « fait le lien » nom →
  `exerciseId` avant une planification STRUCTURÉE (outil MCP
  `halex_search_exercises`, voir `mcp.md`). Un connecteur sans
  implémentation renvoie un motif de refus explicite (« source sans
  bibliothèque »).
* `history?(creds, account, query)` — **historique d'entraînement**
  (lecture LIVE, optionnelle) : lit l'historique complet d'un compte
  **au-delà de la fenêtre lue par `halex_get_workouts`** — par exercice,
  records, rapports — via l'API native de la plateforme. Sert l'outil MCP
  `halex_get_training_history` (voir `mcp.md`). Le `query` est une union
  discriminée par `kind` (`exercise` / `records` / `analytics`) ; la
  fenêtre (`startDate`/`endDate`) est optionnelle. Les **séances** ne sont
  pas un kind : `halex_get_workouts` les lit en direct. Le
  connecteur renvoie la donnée **brute** (Zone 1) — c'est le lecteur
  `src/history.ts` (scopé par coach) qui la **façonne** (whitelist de
  champs sportifs, politique par champ sur les notes) puis **épure**
  (`src/privacy/scrub.ts`) avant Zone 2. Un connecteur sans implémentation
  renvoie un motif de refus explicite (« source sans historique » — ex.
  Nolio).
* `passthroughCall?(creds, account, req)` — **passthrough natif**
  (optionnel) : exécute une requête **brute** de l'API plateforme —
  TOUTES les fonctionnalités de l'API sont atteignables (ex. Nolio :
  `POST /planned/trainings/` avec la structure `workout` complète,
  `PATCH`/`DELETE` sur `ptrn_…`, `GET /sports/`, …). Le connecteur
  renvoie la réponse **brute** (Zone 1) + `meta` (`metricKeyById` :
  catalogue d'items → clés canoniques, pour la politique par champ). Le
  connecteur ne fait AUCUN filtrage : c'est l'épureur
  (`src/privacy/scrub.ts`) que le gateway appelle **avant** Zone 2.
  `sensitiveIdPrefixes` (ex. `["usr_"]` pour Nolio) déclare les
  préfixes des ids d'athlète que l'épureur ré-écrit vers l'opaque.

**Registre extensible** (`src/connectors/registry.ts`) : ajouter une source =
créer `src/connectors/<source>/connector.ts` et l'enregistrer — aucun autre
point d'entrée à modifier.

**Mode brouillon** (clés par connecteur `HALEX_MOCK_NOLIO` /
`HALEX_MOCK_TRAINHEROIC` — autorité UNIQUE) : fausse API **en mémoire**
(`src/connectors/mock.ts` + `mock-state.ts`), zéro réseau — développement et
tests sans comptes. L'état est **gable** : une écriture d'agent
(`halex_plan_workout`, ou passthrough `POST`/`DELETE` Nolio) modifie la
fausse API ; la lecture LIVE suivante la voit (le POST mock renvoie
l'id de l'événement créé, lisible Zone 2, pour le `DELETE` suivant).
**Éphémère** : rien n'est persisté — un redémarrage re-sème les fixtures
déterministes (graine = hash de l'identifiant du compte) et les ajouts
disparaissent. La fausse API TrainHeroic reproduit les objets du DTO
`trainheroic-unofficial` (blocs → exercices référencés par `id` de
bibliothèque, `primaryUnit`/`secondaryUnit`). Les fixtures reproduisent le
profil de chaque source : Nolio (endurance) = courses avec distance,
allure, splits par km, RPE et commentaires libres ; TrainHeroic
(strength) = séances en 2–3 blocs (4–5 exercices, leaderboard, bloc
condition text-only) ; métriques par source = celles du manifeste
(HRV/FC repos/sommeil/fatigue/poids pour Nolio, rpe/poids/notes pour
TH — les champs sensibles restent masqués par défaut). **Deux
instances** : au moins une clé ON ⇒ l'app ET le MCP opèrent sur
l'instance brouillon dédiée (`HALEX_MOCK_DB_PATH`, sandbox) ; sinon sur
`HALEX_DB_PATH` (réelle) — les artefacts de brouillon (connexions
`mock://…` « Activer le brouillon », comptes, fiches, séances) ne
polluent JAMAIS l'instance réelle. `mock://` reste refusé (400) à la
création hors brouillon ; `npm run mock:reset` ré-initialise l'instance
brouillon au besoin (base vide + fixtures re-semés au redémarrage).
L'UI affiche une bande « instance brouillon » et marque les connexions
BROUILLON / OFFICIELLE.

### 2bis. Nolio — API v2 (réelle)
* **Base & normalisation :** `base_url` acceptée telle quelle — racine
  d'hôte (`https://www.nolio.io`) ou préfixe complet
  (`https://www.nolio.io/api/v2[/]`) ; un **champ vide** (le formulaire UI
  envoie `""`) retombe sur l'URL de référence
  (`https://www.nolio.io/api/v2`). Le connecteur produit toujours
  `<host>/api/v2<chemin>`. Les routes exigent la **barre finale**.
* **Auth :** Personal Access Token (`nolio_sk_…`) en
  `Authorization: Bearer <PAT>` (pas de client_id/secret OAuth — l'API
  refuse le flux OAuth par `403 pat_required`).
* **Routes lues :** `GET /me/` (identité du coach), `GET /me/athletes/`
  (athlètes coachés, drapeau `has_api_access`), `GET /real/trainings/`
  (paramètre `?athlete=usr_…` pour un athlète géré, **omis** pour le compte
  propre) **+ `GET /planned/trainings/`** (les séances **planifiées** — le
  « futur » — lues LIVE par le pare-feu, mêmes `?athlete=`/`date_from`/
  `date_to` ; filtre de dates **côté client**), `GET /metrics/items/` +
  `GET /metrics/values/` (valeurs quotidiennes), `GET /sports/` (catalogue
  global, pour résoudre le `sport: spt_…` à l'écriture).
* **Écriture :** `POST /planned/trainings/` — corps
  `PlannedTrainingCreateRequest` : `name`, `date_start` (YYYY-MM-DD),
  `sport` (`spt_…`), `athletes: [usr_…]` (jamais `?athlete=` sur un
  create), `duration:{value,unit:min|h}`, `distance:{value,unit:km}`,
  `time` (HH:MM), `rpe` (0-10), `description`. Le compte propre n'est nommé
  par aucune liste. Réponse `201 {id: ptrn_…}`.
* **Pagination :** keyset — `limit` (max 100) + `starting_after` (id de la
  dernière ligne) + `has_more` ; le connecteur parcourt toutes les pages
  (plafond 50).
* **Enveloppe d'erreur :** `{"error":{code,message}}` (codes
  `permission_denied`, `missing_scope`, `athlete_api_access_denied`,
  `coach_access_not_granted`, `team_scope_forbidden`, `bad_request`,
  `validation_error`, `throttled`, `pat_required`, `wrong_api_version`) —
  reformulée en message lisible, **sans jamais propager de secret**.
* **Quotas :** 2 500 ops/h, 8 000/j ; un `429 throttled` est retenté en
  honorant `Retry-After` (2 retents, attente plafonnée à 60 s).
* **Métriques :** chaque `item` (`mti_…`) est résolu vers une **clé
  canonique du manifeste** (`hrv_rmssd`, `resting_hr`, `sleep_quality`,
  `fatigue`, `body_weight`, `rpe`) par nom/clé ; un item inconnu est
  écarté (confidentialité par défaut : jamais de clé inattendue exposée).

### 2ter. TrainHeroic — API (réelle, SDK officiel)
* **SDK, pas de backend :** les appels passent par le SDK officiel
  `@trainheroic-unofficial/js` (même monorepo que le DTO du brouillon) —
  pas de backend intermédiaire, pas de client HTTP maison. HALex n'ajoute
  que **l'anonymisation** par-dessus (ATH-XXX, gouvernance, pare-feu).
* **Auth :** **e-mail + mot de passe** — TrainHeroic ne délivre **pas**
  de clé API : `POST /auth` → `session_id` (en-tête `session-token`),
  sessions ~1–2 h, **re-login automatique** sur 401/403 (pas de refresh
  token). Le client SDK est mis en cache par (e-mail, mot de passe) — le
  secret n'est jamais en clé de cache, et `HALEX_MASTER_KEY` chiffre les
  credentials au repos comme toute autre source.
* **Comptes à lier :** `/v5/athletes` (roster coach — `fetchCoachRoster`) ;
  compte **personnel** non coach → repli sur l'utilisateur lui-même
  (`GET /user/simple`).
* **Lectures :** historique d'un athlète de roster via
  `/3.0/coach/athlete/programworkout/range/{athleteId}`
  (`fetchCoachAthleteWorkouts`), repli sur l'historique propre
  (`/3.0/athlete/programworkout/range`) sur **4xx** ; sur **5xx** l'erreur
  remonte (jamais de mélange de comptes). `presentAthleteWorkouts` fond
  la copie prescrite et la copie enregistrée en une vue : blocs →
  exercices (`prescribed`/`performed`, unités), `rpe`, notes.
* **Historique (LIVE, au-delà de la fenêtre lue par `halex_get_workouts`)**
  : `history` (contrat) — lecture live via le SDK, servie par l'outil
  `halex_get_training_history` et façonnée/épurée par `src/history.ts`
  (scopé par coach). (Les **séances** ne sont pas un kind :
  `halex_get_workouts` les lit en direct via `fetchWorkouts`.)
  - `exercise` : l'historique d'**un exercice**
    (`fetchExerciseHistoryDetail` — occurrences séries/charges/1RM +
    PRs) ; le titre est résolu dans la liste d'exercices
    (`fetchExerciseHistoryList`) car le `ExerciseHistoryDetail` SDK ne
    porte pas de `title` ;
  - `records` : `fetchWorkingMaxes` + `fetchAthleteMainLiftPRs`
    (working max + PR / 1RM des levées principales) ;
  - `analytics` : `queryAnalytics` **par athlète** (`readiness-athlete`,
    `training-summary-athlete`, `lift-1rm-history`, `working-max-history`).
* **Champs réels :** `metrics.rpe` (RPE de séance) ; **pas** de flux
  quotidien `free_text` ni `body_weight` (non produits sur le chemin réel
  — le texte libre de l'athlète passe par `workouts.comments` = notes de
  séance + notes par exercice, sensible masqué par défaut ; le `detail`
  n'emporte que du structurel et des notes **coach**).
* **Écriture :** passthrough non implémenté (refus explicite) ;
  `planWorkout` **câblée** sur la source réelle : le calendrier
  « coach-writable » de l'athlète lié — même écriture que l'app web TH
  (`buildSession` + `publish` du SDK), en **deux formes** :
  - **TEXTE** (pas d'`exercises`) : un bloc 100 % libre (titre + note
    sport · durée · distance · RPE · départ + description) ;
  - **STRUCTURÉE** (`exercises`) : blocs d'exercices de la
    **bibliothèque** (ids résolus via `searchLibrary` —
    `halex_search_exercises`), séries/reps/poids par série, RPE, et
    `superset` (même libellé = un bloc). Les unités sont **validées
    contre la bibliothèque AVANT toute écriture** : échec = rien d'écrit
    (le brouillon partiel est abandonné). Nolio **n'a pas** d'écriture
    structurée (refus explicite, pas de bibliothèque).
   **Dry-run** (`dryRun`) : le connecteur **valide sans rien écrire** —
   Nolio : `dry_run` de l'API (corps validé sans création) ; TrainHeroic :
   `resolveExerciseUnits` contre la bibliothèque (lève avant d'écrire si
   invalide), sans `buildSession`. Renvoie la `preview` de ce qui serait
   créé (+ `advisories` pour le structuré TH) — jamais d'id externe.
  Le brouillon reste le chemin de test (état éphémère, zéro réseau).

---

## 2. Règles de Confidentialité par Défaut
* **Fondement** : ces règles sont des mécaniques **génériques** de protection
  des données personnelles — HALex les applique sans dépendre d'un cadre
  légal précis. Elles aident le coach à respecter le genre de lois qui
  encadrent la divulgation de données de santé/identifiantes : la
  **Loi 25 (Québec)**, le **RGPD** (UE), l'**HIPAA** (États-Unis), … sont
  des **exemples** de cadres qui convergent vers le même objectif —
  confidentialité par défaut, pseudonymisation, traçabilité des
  débloquages.
* `hard_blocked` (nom réel, e-mail, DOB, adresse, GPS lat/lng, tokens) :
  **inexportables structurellement** — le filtre les supprime même si une
  politique erronée indique `is_exposed = 1`, et
  `PolicyService.setExposure` les refuse à l'API.
* `sensitive_hidden_by_default` (commentaires libres, notes santé/douleur,
  poids, HRV/FC au repos/sommeil) : **`is_exposed = 0` par défaut** ; le
  coach peut les exposer uniquement après confirmation explicite
  (`acknowledged: true`), horodatée dans `acknowledged_at` (audit).
* `standard` : exposés par défaut (résumés de séances, RPE).
* `halex_get_metrics` ne retourne **que** les clés autorisées ; si aucun
  champ métrique n'est activé : liste vide + note explicite —
  « masquées par la politique » si la plateforme a retourné des valeurs,
  « aucune valeur retournée par la plateforme » sinon.
* **Scopé par coach (multi-coach) :** la `scope='global'` est la politique
  globale **de ce coach** ; `seedCoachGlobalDefaults` (idempotent, non
  destructif) la sème à la **création** du coach (API admin) — standard
  exposés, sensibles masqués par défaut. Un `PolicyService` est construit
  pour UN `coachId`.

## 3. Parcours Opt-in (Modale d'Avertissement)
1. UI Coach : le passage `OFF → ON` d'un champ sensible ouvre une **modale
   obligatoire** (données de santé / identité) — clic de confirmation
   requis.
2. L'API `POST /api/v1/privacy` accepte `is_exposed = 1` **uniquement** avec
   `acknowledged = true` pour un champ `sensitive_hidden_by_default`
   (sinon `SensitiveFieldError` / réponse `requiresAcknowledgement`).
3. `PolicyService.setExposure` refuse toute exposition d'un `hard_blocked`.
4. Le registre conserve `acknowledged_at` (traçabilité).

## 4. Pare-feu (`src/privacy/filter.ts`) — Frontière Zone 1 → Zone 2
* **Scopé par coach (multi-coach) :** `PrivacyFilter` est **construit pour
  un `coach_id`** (il porte son propre `PolicyService`) — il ne voit que
  les fiches / politiques DE CE coach. La clé Bearer du coach A (MCP
  HTTP), la session de B (UI), ou `HALEX_MCP_COACH` (STDIO) déterminent
  ce `coach_id` : la clé de A ne voit que les `ATH-XXX` de A, un code
  absent du référentiel du coach est « inconnu » (pas de fuite).
* **Tous** les payloads sortants (MCP, API REST, prévisualisation
  « Ce que voit l'IA ») passent par `PrivacyFilter`.
* Pseudonymisation : l'agent ne voit que `ATH-XXX` + pseudo ; un code
  inconnu renvoie une erreur sans révéler d'identité.
* Suppression systématique : `external_workout_id`, `external_id`,
  `external_name`, `rawAthleteLabel`, GPS, secrets.
* `summaryOnly` (défaut `true`) : le détail série par série est omis pour
  économiser le contexte LLM, même si `workouts.detail` est exposé.
* `workouts.comments` et `metrics.*` ne franchissent que si la politique
  effective (surcharge athlète → global) l'autorise.
* Prévisualisation métriques — le vide renvoyé distingue **deux causes** :
  - **aucune valeur retournée par la plateforme** pour l'athlète (aucun
    compte lié, ou fenêtre vide) → message « Aucune valeur métrique
    retournée par la plateforme » (le masquage n'est pas invoqué, ce
    serait trompeur) ;
  - des valeurs retournées mais aucune autorisée par la politique →
    message « … masquées par la politique de confidentialité (masquage par défaut) ».
* **Passthrough natif** (`halex_platform_call`) — la réponse **brute** de
  la plateforme passe par l'épureur (`src/privacy/scrub.ts`), JSON
  récursif, jamais mutatif :
  - masquage **systématique** des clés `hard_blocked` : identité
    (e-mail, prénoms/noms, DOB, adresse, téléphone), GPS
    (`lat`/`lng`/`coordinates`/`track`/`polyline`/`trace`), secrets
    (`token`/`api_key`/`access_token`/`refresh_token`/`client_secret`/
    `password`/`secret`) ;
  - **références d'athlète** : un id `usr_…` (préfixe déclaré dans
    `sensitiveIdPrefixes`) devient `ATH-XXX` + pseudo si le compte est
    lié (**1er lien prioritaire** si le compte est rattaché à plusieurs
    fiches), sinon le placeholder `[compte externe non lié]` — id d'objet
    **et** chaînes brutes (les réponses échoisent `athletes: ["usr_…"]`) ;
    le `name` d'une référence d'athlète → pseudo/masqué, le `name` d'une
    autre ressource (séance, sport, groupe) est conservé ;
  - **valeurs de métriques** : l'id `item` est résolu vers la clé
    canonique (`meta.metricKeyById`) et la valeur est nulle si la politique
    effective (surcharge athlète → global) ne l'expose pas ; un item
    inconnu du manifeste passe (la gouvernance ne porte que sur les clés
    déclarées) ;
  - **plafond de contexte** : réponse > 120 000 caractères → tronquée
    avec note + aperçu (affiner : `limit`, dates, `starting_after`).
* **Imposition de la cible** (gateway `src/passthrough.ts`) : l'agent ne
  nomme jamais un compte — `params.athlete` forcé à l'id externe du
  compte lié (retiré pour le compte propre) ; `body.athletes` forcé à
  `[<id lié>]` pour un ATH-XXX ; `body.group` refusé pour un ATH-XXX
  (réservé au compte propre) ; `athletes` refusé depuis le compte propre.
* **Audit du passthrough** : chaque appel est tracé dans
  `passthrough_audit` (source, UUID interne de l'athlète, méthode,
  chemin, statut — **jamais le corps**, qui peut porter du texte libre).

## 5. Surface API Privée (Zone 1 — `127.0.0.1` uniquement)
* **Scopée au coach de session (multi-coach) :** chaque route `/api/v1/*`
  ne touche que les lignes du `coach_id` de la session courante (la
  session cookie porte `{ coachId, isAdmin }`). Les routes
  `/api/v1/admin/*` sont **réservées à l'admin** (403 sinon) et gèrent les
  comptes — jamais de donnée athlète.
* `GET/POST /api/v1/connections` — créer (chiffré) / lister les connexions
  (les credentials reviennent masqués `••••`).
* `POST /api/v1/connections/:id/test|sync` — tester la connexion /
  la **vérifier** (les identifiants fonctionnent + upsert des comptes
  découverts — AUCUNE donnée de séances/métriques n'est copiée : les
  lectures sont LIVE, derrière le pare-feu). Les deux renvoient
  `{ ok: false, error }` (HTTP 200) en cas d'échec — jamais un 500 opaque :
  le message lisible (réseau, auth, quota) remonte à l'UI.
* `DELETE /api/v1/connections/:id` — supprimer une connexion : cascade
  SQLite (`ON DELETE CASCADE`) qui vide ses comptes et liens ; l'UI propose
  une modale de confirmation.
* `GET /api/v1/links/available` — comptes **découverts mais non liés** à
  aucun `ATH-XXX` (porte d'entrée de la liaison ; alimente l'écran
  référentiel, « comptes trouvés » en premier).
* `GET /api/v1/connections/:id/accounts` — comptes **découverts** (IDs
  internes + libellé) pour la liaison.
* `POST /api/v1/accounts/:id/check` — **vérification d'un compte lié** :
  « le compte fonctionne-t-il toujours ? » — Zone 1 uniquement :
  `listAccounts` du connecteur, l'id externe lié doit **encore être listé**
  par la plateforme sous ces identifiants. Le résultat est tracé sur
  `platform_accounts` (`last_check_at` / `last_check_ok`) : c'est la
  pastille verte/rouge de l'UI Coach (`{ ok: true, present }`). En cas
  d'échec connecteur (réseau, auth, quota) : `{ ok: false, error }` — le
  statut stocké n'est **pas** écrasé (l'échec de transport n'est pas un
  « compte absent »).
* `GET/POST /api/v1/athletes` — référentiel privé (nom réel + `ATH-XXX` auto).
* `POST /api/v1/athletes/:id/links` — rattacher un compte découvert.
* `GET/POST /api/v1/privacy` — lire / changer la politique
  (`scope=global|athlete`). En lecture, `scope=athlete` renvoie l'état
  **effectif de TOUS les champs** de toutes les sources (la surcharge
  athlète l'emporte s'il y en a une, sinon le défaut global — jamais une
  liste partielle), avec `effectiveScope` qui indique la provenance
  (« athlete » = surcharge explicite, « global » = hérité). En écriture,
  `scope=athlete` **exige** `athlete_id` (refus `409`/`400` sinon) : une
  surcharge sans athlète serait une ligne orpheline (`athlete_id NULL`) que
  la lecture ignorerait silencieusement — le serveur refuse donc de bruyant.
  L'interrupteur est bidirectionnel : exposer **et** re-masquer une surcharge
  persiste l'état (le passage `OFF` ne demande pas d'acquittement).
* `GET /api/v1/preview` — prévisualisation exacte du payload anonymisé
  retourné par le MCP (même pare-feu).

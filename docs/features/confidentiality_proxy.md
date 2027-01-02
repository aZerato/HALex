# Feature Spec : Connecteurs & Pare-feu de Confidentialité (`src/connectors` + `src/privacy`)

## 1. Contrat `PlatformConnector` (`src/connectors/contract.ts`)

Un connecteur est déclaratif et expose :
* `id` / `label` — identifiant stable de source (`"nolio"`, `"trainheroic"`, `"garmin"`, `"quickcoach"`).
* `authSchema` — liste des champs d'authentification (`apiKey`, `password`, `text`), utilisée pour générer le formulaire dynamique de `/connections`.
* `fieldManifest` — catalogue des champs produits et leur classe de confidentialité (voir §2).
* `listAccounts(creds)` — comptes ou athlètes visibles pour la liaison. C'est aussi la **passe de vérification unique** : le fait que la plateforme y réponde prouve que les credentials fonctionnent (pas de verbe « tester » séparé) ; la création de connexion et le bouton « Vérifier maintenant » l'exécutent, et elle rafraîchit le statut des comptes liés (`last_check_at` / `last_check_ok`).
* `fetchWorkouts(creds, account, window)` — séances brutes en Zone 1 (incluant les séances planifiées dans la fenêtre demandée).
* `fetchMetrics(creds, account, window)` — métriques brutes en Zone 1.
* `planWorkout?(creds, account, plan)` — écriture optionnelle, accessible uniquement via `halex_plan_workout` ou `Planner` (`src/planner.ts`). Le `Planner` résout `ATH-XXX` vers les comptes liés en Zone 1, déchiffre les identifiants et ne remonte en Zone 2 que l'alias, le code opaque et un résumé sans identifiant externe ni nom réel. Un connecteur non compatible renvoie un refus explicite.
  * **forme texte** : nom de sport, durée, distance, RPE, description (ex. Nolio, bloc texte TrainHeroic).
  * **forme structurée** : exercices de la bibliothèque avec séries, répétitions, charges, RPE et supersets — **TrainHeroic, Garmin, Nolio et QuickCoach** ; chaque exercice porte sa **référence de source** (`exerciseId` TH / `garminExercise` Garmin / `nolioExerciseId` Nolio / `quickcoachExerciseId` QuickCoach) et est **validé contre le catalogue/bibliothèque avant écriture** (échec = rien d'écrit).
* `searchLibrary?(creds, query, limit)` — recherche dans la bibliothèque d'exercices de la source, utilisée avant une planification structurée (`halex_search_exercises`). Chaque source renvoie sa **référence propre** : `exerciseId` (TrainHeroic — y compris les exercices ajoutés par le coach ; `hasVideo` « version avec vidéo d'abord ») / `garminExercise: { category, exerciseName }` (Garmin — **catalogue embarqué** statique, recherche nom + groupe musculaire) / `nolioExerciseId` (`exf_…`, nom uniquement) / `quickcoachExerciseId` (QuickCoach — l'`_id` Mongo de l'exercice, **bibliothèque du coach**, nom uniquement).
* `history?(creds, account, query)` — lecture en direct optionnelle au-delà de la fenêtre de `halex_get_workouts`, discriminée par `kind` (`exercise`, `records`, `analytics`) avec fenêtre optionnelle. Les données brutes sont façonnées par `src/history.ts` (scopé par coach) puis épurées par `src/privacy/scrub.ts` avant la Zone 2.
* `passthroughCall?(creds, account, req)` — exécution brute vers l'API native de la plateforme (ex. Nolio `POST /planned/trainings/`, `PATCH`/`DELETE`, `GET /sports/`). Retourne la réponse brute + `meta` (`metricKeyById`) : l'épuration est assurée par le gateway et `src/privacy/scrub.ts` ; le connecteur **Nolio** applique la portée par athlète sur les lignes de listes (l'API réelle ne garantit pas `?athlete=`). `sensitiveIdPrefixes` (ex. `["usr_"]`) indique les préfixes d'identifiants d'athlète à réécrire vers `ATH-XXX`.

### Registre extensible (`src/connectors/registry.ts`)
Ajouter une source consiste à créer `src/connectors/<source>/connector.ts` et à l'enregistrer dans le registre, sans modifier les autres points d'entrée.

### Mode brouillon (sandbox en mémoire)

Fausse API en mémoire, zéro réseau, état éphémère — source unique : [mock.md](mock.md) (activation `HALEX_MOCK_*` par connecteur, base dédiée `HALEX_MOCK_DB_PATH`, bannière + tampons **BROUILLON**/**OFFICIELLE**, `mock://` refusé hors brouillon, `mock:reset`).

### 1bis. Nolio — API v2 (réelle)
* **Base & URL :** accepte la racine (`https://www.nolio.io`) ou le préfixe complet (`https://www.nolio.io/api/v2`) ; un champ vide retombe sur `https://www.nolio.io/api/v2`. Les routes exigent la barre finale.
* **Authentification :** Personal Access Token (`nolio_sk_…`) en `Authorization: Bearer <PAT>` (pas de flux OAuth).
* **Lectures :** `GET /me/`, `GET /me/athletes/`, `GET /real/trainings/` (`?athlete=usr_…` omis pour le compte propre), `GET /planned/trainings/` (filtrage de dates côté client), `GET /metrics/items/`, `GET /metrics/values/`, `GET /sports/`.
* **Écriture :** `POST /planned/trainings/` (`PlannedTrainingCreateRequest` avec `athletes: [usr_…]`, jamais `?athlete=` en création) ; le corps peut porter la **structure `workout`** (blocs `kind: "exercise"`, `exf_…`, séries/temps/poids/`rest`) et le drapeau **`dry_run: true`** (l'API valide le corps SANS l'écrire — le dry-run natif). Renvoie `201 { id: ptrn_… }`.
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
* **Écriture & dry-run :** passthrough non implémenté. `planWorkout` publie via `buildSession` + `publish` en **forme texte** ou **structurée** (validation des unités contre la bibliothèque avant toute écriture). `dryRun` valide sans écrire et retourne un aperçu (`preview`) sans identifiant externe.

### 1quater. Garmin (source `garmin` — TROIS formes d'auth, EXCLUSIVES par athlète)

**Source unique de vérité : [garmin.md](garmin.md)** (modes, sécurité, flux SSO, contrat technique, confidentialité, brouillon). Résumé par mode :

* **Mode « clé API » (implémenté) — clé API par athlète, lecture seule.** Chaque athlète client fournit SA clé API Garmin Personal (partage de suivi) ; HALex ne stocke jamais le e-mail/mot de passe Garmin, uniquement la clé (révocable), chiffrée au repos par le vault. **1 clé = 1 compte** : pas d'énumération de comptes (contrairement à Nolio) — le compte unique = une clé, lié par le coach à un `ATH-XXX` (création en une étape **sur la fiche de l'athlète** — voir [coach_ui.md](coach_ui.md) ; la carte de l'écran Connexions n'est qu'un rappel + raccourci). `planWorkout`/`passthroughCall` : refus explicites (« la clé API est en lecture seule »).
* **Mode « SSO » (implémenté) — e-mail + mot de passe de l'ATHLÈTE, rattachés à sa fiche.** Lecture (**pleine parité** avec le mode clé : activités + agenda daté + métriques quotidiennes — tous les modes lisent les mêmes services `connectapi`) + **écriture** (planification) sur le compte Garmin Connect de l'athlète. L'e-mail + le mot de passe **transitent** à la création (mémoire uniquement) puis sont **jetés** après la vérification d'office : **seule la `refresh_token` DI persiste** (chiffrée AES-256-GCM) — la session tient du **rafraîchissement silencieux** du DI (pas de re-login, survit aux redémarrages), identique au mode lien. Le flux d'auth est le **SSO mobile Garmin** (non documenté, **fragile** — Cloudflare/2FA/captcha/429, aucun SLA ; flux détaillé dans [garmin.md](garmin.md) §1ter). Le compte unique est `externalId = "self"` (libellé « Compte Garmin (SSO) ») — c'est le compte du login, rattaché à la fiche. Écriture : `planWorkout` (template `POST /workout-service/workout` puis agenda `POST /workout-service/schedule/{workoutId}`, via le **chemin standard** ATH-XXX) + `passthroughCall` (Bearer `https://connectapi.garmin.com/…`, réponse épurée avant Zone 2, refus sans `athleteId`) — pas de `dry_run` natif : `dryRun` honoré côté HALex. La **planification structurée** (`exercises`, force) est portée : template validé contre le **catalogue embarqué** avant écriture (échec = rien d'écrit) — cf. [garmin.md](garmin.md) §1sexies. Pas de `history` ; `searchLibrary` porté par les deux modes (catalogue embarqué, zéro réseau). Risques : [garmin.md](garmin.md) §1ter.
* **Mode « SSO — sans mot de passe » (implémenté) — via lien temporaire.** L'**athlète** saisit **SON** e-mail + mot de passe dans une **page publique sans session** (`GET/POST /garmin-link/<code>` — code à usage unique : SHA-256 stocké, TTL 30 min, 3 tentatives) ; HALex exécute le flux SSO d'office puis **jette l'e-mail + le mot de passe** : **seule la `refresh_token` DI persiste** — **plus aucun secret de niveau compte n'est tenu**. Lecture + écriture **identiques au SSO** ; le mode est **dérivé de la forme des credentials** (`refresh_token` sans `api_key`/`username`) ; le refresh est **silencieux** (résolu en mémoire par `resolveLiveCredentials` — jamais persisté ; la `refresh_token` est **ré-encodée** si le serveur DI la rotationne). À l'échec du refresh (mot de passe Garmin changé/révocation) : pas de repli — nouveau lien temporaire. La page publique est **EN/FR** (auto-détection `Accept-Language` + option sur la page persistée `halex-ui-lang` — la même clé que l'UI coach ; `src/public-i18n.ts`) ; les réponses **serveur** des POST publics restent en **français**. Voir [garmin.md](garmin.md) §1quater.
* **Révocation auto-service (implémenté) — l'ATHLÈTE coupe SON accès, sans le coach.** Le coach génère le **lien** (bouton « **Révoquer…** » du sous-bloc Garmin de la fiche, `POST /api/v1/athletes/:id/garmin-revoke` — **1 code par connexion vivante** : régénérer **remplace** l'ancien, `409` si déjà révoquée ou mode **clé API** ; le **code n'est jamais stocké en clair** — SHA-256, `garmin_revokes`) ; l'athlète l'ouvre **SANS session HALex** (`POST /garmin-revoke/<code>` — idempotent). Effet : la connexion **persiste** (compte au **statut « Révoqué »** dans l'UI, pas de suppression) mais la **`refresh_token` est supprimée définitivement au repos** et le **cache « live » est purgé** → **plus aucune donnée ne transite** : les lectures en direct **filtrent `revoked_at IS NULL`** (pas d'appel réseau, pas d'erreur, résultat **vide**), le sync **saute** la connexion (`{ revoked: true }`). La page publique ne montre que le **pseudo `ATH-XXX`** (jamais le nom réel). Pour **tuer** la `refresh_token` côté Garmin (fuite) : l'athlète change son mot de passe Garmin (pas d'API de révocation documentée). Le « Supprimer » reste le purge total. Voir [garmin.md](garmin.md) §1quinquies.

**Contrat technique (vérifié) :** échange de token (`POST /personalapitoken-service/personal-api/personal-api-key/token`, `Authorization: ApiKey <clé>` → **JWT nu** ~24 h, pas de refresh token — l'échange est la passe de vérification), appels de données (`Bearer <token>` + en-tête `Accept` wildcard, `application/json` → 406), quota (~100 req/min, `429` + `retryInSeconds` honoré), jour vide (204/`null`/`[]` = liste vide), plafonds de plage par endpoint, lectures (séances `activitylist-service`, métriques quotidiennes `dailysummaries`/`hrv-service`/`sleep-service`/`weight-service`, profil au mieux — jamais de PII persistée au-delà du nom) — cf. [garmin.md](garmin.md) §2.

**GPS / PII :** les DTO d'activité portent `startLatitude`/`startLongitude` — structurellement exclus du `summary` (`hard_blocked`, jamais recopiés). Manifeste : `workouts.summary`/`workouts.detail` + `metrics.steps`/`metrics.calories`/`metrics.stress` = `standard` ; `metrics.hrv_rmssd`/`metrics.resting_hr`/`metrics.sleep`/`metrics.body_battery`/`metrics.body_weight` = `sensitive_hidden_by_default` (masqués par défaut, Loi 25) — cf. [garmin.md](garmin.md) §3.

**Brouillon :** `HALEX_MOCK_GARMIN` — cf. [mock.md](mock.md) ; spécificité Garmin : **1 compte `self`** par connexion (pas d'état mock partagé entre plusieurs connexions) — cf. [garmin.md](garmin.md) §4.

### 1quinquies. QuickCoach (source `quickcoach` — API non-officielle, CAPTURE unique)

**Source unique de vérité : [quickcoach.md](quickcoach.md)** (positionnement, auth/lifecycle, contrat technique DDP/SockJS + REST ampt, confidentialité, brouillon). Résumé :

* **Fiche du COACH, pas de compte « self » :** la connexion est le compte **COACH** `app.quickcoach.fit` — les comptes découverts (`listAccounts` = DDP `getCoachClients`) sont les **clients** du coach, **chacun rattachable à une fiche `ATH-XXX`** (l'anonymisation, comme le roster Nolio/TrainHeroic — pas de « compte propre » unique ; pas de `athleteId` implicite).
* **Auth — capture unique du `autologin_token` :** le login QuickCoach est un **flux DDP** : le bouton **« Envoyer le code »** fait appeler `sendLogInCode` (code à usage unique **envoyé par e-mail** — jamais affiché) ; le coach colle le code et l'**Enregistrer** exécute `twoFactor.verifyCodeAndLogin` (le code a déjà été envoyé — **pas de double e-mail**), qui **pose le cookie `autologin_token`** dans le `Set-Cookie` de la réponse. HALex **capture** ce cookie, le chiffre (AES-256-GCM) et le persiste ; **l'e-mail + le code sont JETÉS** (il n'y a **pas de mot de passe** QuickCoach — le code EST le login ; la ligne est **re-chiffrée** sur `autologin_token` seul après la vérification d'office aboutie — identique au mode lien Garmin). Le **mode est dérivé de la forme des credentials persistés** : `email`+`code` = la forme **transitoire** (la capture) ; `autologin_token` seul = la forme **persistée**. **Resume** : `twoFactor.loginByAutoLoginToken(token)` (pas de re-login, survit aux redémarrages). **Plus fragile que Garmin** : pas de rafraîchissement — à l'expiration/révocation : **re-capture** (re-créer la connexion), pas de repli.
* **Lecture (DDP) :** `getCoachClientsWorkouts` (performances **datées** — `statusCompleteDate`) + `getExercisePerformanceCoach` (les `result` / `weight` par date). Les **plans** QuickCoach ne sont **pas datés** (`date` ignoré en écriture) ; seules les **performances réalisées** rentrent dans `fetchWorkouts`.
* **Écriture :** `planWorkout` **STRUCTURÉE uniquement** (`quickcoachExerciseId` requis par exercice — la forme texte est refusée) : validation contre la **bibliothèque du coach** (`getExercises`) **avant** écriture (échec = rien d'écrit, dry-run compris), puis `planCreate` + `planAssign` (REST ampt `POST /api/v1/plans/create` + `/api/v1/plans/assign`, **cookie `autologin_token`** — pas de `Authorization`/`Bearer`) sur le **client** rattaché à l'`ATH-XXX`. `dryRun` honoré **côté HALex** (pas de `dry_run` natif).
* **Bibliothèque :** `searchLibrary` = `getExercises` (la bibliothèque du compte, y compris les exercices ajoutés par le coach) — renvoie `{ title, quickcoachExerciseId }` (l'`_id` Mongo).
* **Plans (outils MCP) :** `listPlans` = `named_query_getPlanOverview { filters: { clientId } }` (le **statut** = `creationStatus` × `status` — 4 états) ; `deletePlan` = ampt `POST /api/v2/plans/delete` — l'écriture **destructive** du MCP `halex_delete_plan` (**3ᵉ écriture documentée**), validée par le **demandeur** sur le **titre exact** (un seul match, sinon rien n'est supprimé) — cf. [quickcoach.md](quickcoach.md) §1sexties.
* **Performance par exercice + retours du client (outils MCP, lecture) :** `performanceLogs` = `named_query_getExercisePerformanceLogs` (les **logs** de performance d'UN exercice — gouverné `metrics.result`/`metrics.weight`) ; `clientFeedback` = `named_query_getCoachQuestionnaire` (les questions du **coach** — `userId`) + `named_query_getClientCoachQuestionnarie` (les **réponses** du **client** — `answered: true`, 8 dernières, **typo live conservé**) — la **réponse** est gouvernée par `feedback.answers` (sensible, masquée par défaut) — cf. [quickcoach.md](quickcoach.md) §1septies.
* **`passthroughCall` : REFUSÉ** (pas d'API publique documentée — le plan de données est un DDP non documenté) : « Passthrough natif non implémenté pour « QuickCoach » : utilisez halex_get_workouts / halex_get_metrics ».
* **GPS / PII :** le DTO client porte `profile: { firstName, lastName, … }` — **seul le libellé** (prénom + nom) est tenu en Zone 1 comme `externalName` ; les autres champs du profil (e-mail, adresse, date de naissance…) sont **`hard_blocked`** (jamais recopiés vers le `summary`/`detail`). Pas de flux GPS (pas de coordonnées) — `location.gps_stream` reste `hard_blocked` structurellement. Le `autologin_token` est `hard_blocked` (`credentials.api_tokens`) — jamais exposé en Zone 2.
* **Manifeste :** `workouts.summary`/`workouts.detail` + `metrics.result` (le résultat de la dernière réponse — ex. « 4×5 ») + `metrics.weight` (la charge levée) = `standard` ; `workouts.comments` (commentaires libres de l'athlète) + `feedback.answers` (les **réponses** du client au questionnaire du coach — le « feedback », texte libre) = `sensitive_hidden_by_default` (masqués par défaut, Loi 25) — cf. [quickcoach.md](quickcoach.md) §3.
* **Brouillon :** `HALEX_MOCK_QUICKCOACH` — cf. [mock.md](mock.md) ; spécificité QuickCoach : **3 comptes par connexion** (1 `self` + 2 clients démo — le compte du COACH) — cf. [quickcoach.md](quickcoach.md) §4.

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
  * masque les clés `hard_blocked` (identité, GPS, secrets) — la liste porte les deux conventions de clés (snake_case Nolio/TrainHeroic, camelCase Garmin) **et toutes les variantes** de noms/ids de profil/URL de photos/n° de série des capteurs (`fullName`, `ownerFullName`, `userProfileId`, `garminGUID`, `photoUrl`, `serialNumber`, `registrationId`, …), **et une couche par motif** (formes identifiant/PII : `*Pk`, `*guid`, `*serial`, `profileImg*`/`*Photo*`, `*birth*`/`dob`, `*mail`, `*phone`) — « quel que soit le nom du champ », sans faux-positif sur la donnée métier (`activityName`, `workoutName`… ne matchent jamais) ; une clé absente traversait vers la Zone 2 (le bloc `author`, le profil social, les activités, les dispositifs) ;
  * masque **en entier** les blocs de profil de compte (le `author` Garmin : nom réel, images de profil) et ses ids (`ownerId`, `userProfilePk`, `ownerProfilePk`, `profileImgName*`) ;
  * masque les clés sensibles **par source** : sur Garmin, `weight`/`height`/`sleepDuration*` sont les données de santé du **compte** (Loi 25) — masquées pour cette source uniquement ; sur TrainHeroic/Nolio `weight` est la charge soulevée (donnée métier) et ne passe pas par ce blocage ;
  * **bloque par défaut les endpoints 100 % PII/identifiants** : `userprofile-service/*` (profil social, `user-settings` : date de naissance, sexe, poids, taille, sommeil) et `device-service/deviceregistration/*` (séries, `deviceId`, `registrationId`) — la réponse est masquée **en totalité** (aucun champ ne franchit, note lisible) ;
  * réécrit les identifiants d'athlète (`usr_…`) vers `ATH-XXX` + pseudo (priorité au premier lien si multi-fiches, sinon `[compte externe non lié]`), en adaptant le nom uniquement pour les références d'athlète ;
  * applique la politique effective aux valeurs de métriques connues du manifeste ;
  * tronque les réponses dépassant 120 000 caractères avec un aperçu et des conseils de pagination.
* **Portée par athlète (Nolio, côté client) :** l'API réelle ne GARANTIT PAS le filtre `?athlete=` sur les endpoints de liste (`GET /planned/trainings/`, `GET /real/trainings/`) — la MÊME page est retournée avec ou sans le paramètre. Le connecteur ne s'en fie donc pas au serveur : il ne conserve que les lignes qui **appartiennent** au compte ciblé — sous un `ATH-XXX`, jamais les séances d'un autre athlète (ni celles du coach propre) ; pour le compte propre, seules les lignes non affectées à un athlète du roster (`usr_…`) traversent.
* **Historique analytics (TrainHeroic) :** les rapports bruts portent les **colonnes d'identité** du scope (User Id, First Name, Last Name, e-mail) — `src/history.ts` les retire récursivement **avant** Zone 2 (l'épureur final reste en filet).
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
* `GET /api/v1/preview` — aperçu du payload anonymisé produit pour le MCP. La fenêtre d'affichage de l'UI est portée par `limit`/`offset` (enveloppe `{ data, total }` sur les vues à liste ; `limit=0` = payload intégral, contrat « aperçu exact » préservé pour un consommateur non-fenêtré).

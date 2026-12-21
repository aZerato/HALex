# Feature Spec : Garmin — Personal API (source `garmin`)

## 1. Positionnement

Garmin est la 3ᵉ source de HALex : le coach lit les **activités** (sports GPS : course, cyclisme, …) et les **métriques quotidiennes** (pas, calories, stress, HRV, sommeil, Body Battery, poids) du Garmin Connect d'un athlète, et — en mode SSO — **planifie** ses séances.

**UNE source (`garmin`), DEUX modes d'authentification, EXCLUSIFS par athlète** (1 mode par fiche : clé API **OU** SSO, pas les deux — la 2ᵉ liaison Garmin est refusée `409`) :

| Mode | Statut | Apport | Stocké dans HALex |
| --- | --- | --- | --- |
| **« clé API »** — par athlète (Personal API) | **Implémenté** | lecture seule des données de l'athlète | la clé API uniquement (révocable, chiffrée au repos) |
| **« SSO »** — e-mail + mot de passe de l'athlète, rattachés à sa fiche | **Implémenté** | lecture + **écriture** (planification) sur le compte de l'athlète | e-mail + mot de passe (chiffrés au repos AES-256-GCM, jamais réaffichés) |

### 1bis. Mode « clé API » (implémenté) — CLÉ API par athlète, LECTURE SEULE

* Chaque athlète client fournit **SA** clé API Garmin Personal (partage de suivi) : HALex ne stocke **JAMAIS** le e-mail/identifiant ni le mot de passe Garmin, uniquement la clé. La clé est **révocable à tout moment** par l'athlète dans son compte : l'athlète contrôle ce qui est partagé et peut révoquer à tout instant (modèle de confidentialité Loi 25 par défaut).
* **1 clé = 1 compte** : pas d'énumération de comptes (contrairement à Nolio `/me/athletes/` ou au roster TrainHeroic). Le compte unique découvert est le **PROPRE de la clé** (`externalId = "self"`, libellé « compte propre (propriétaire de la clé) ») ; le coach le rattache à la fiche `ATH-XXX` de l'athlète qui a fourni la clé.
* **Parcours (UI) :** la connexion se crée **sur la fiche de l'athlète** (écran 02) en **une étape**, via le bouton du MODE choisi : « Garmin · clé API — ajouter » ou « Garmin · SSO (e-mail + mdp) — ajouter ». Les deux rectangles sont **mutuellement exclusifs** : ils disparaissent tous deux dès que la fiche porte un lien Garmin (1 mode par athlète — l'autre option est masquée). Saisie des credentials du mode → création de la connexion (chiffrée) + vérification d'office (échange de token en mode clé, login SSO en mode SSO = la passe unique) + liaison automatique du compte unique à la fiche. En échec de vérification, la connexion orpheline est supprimée et l'erreur remontée (les credentials restent ressaisissables). La carte Garmin de l'écran 01 n'est qu'un **rappel** + raccourci « Ouvrir les fiches athlètes » (pas de connexion générique ici ; en brouillon, la saisie sur la fiche est pré-remplie `mock://garmin`). **Cycle de vie d'une connexion :** le **Délier** (fiche) libère le compte — il réapparaît en « non liés » et le libellé de la connexion est neutralisé **selon le mode** (`Garmin — clé API` ou `Garmin — SSO`, le compte n'est plus à personne ; au re-liage, il repasse au `Garmin — <alias>` de la fiche courante). Le **Supprimer** (liste « non liés ») purge définitivement la clé / le couple e-mail + mot de passe + le compte (`DELETE /api/v1/connections/:id`, aucune écriture plateforme) — indispensable car une clé Garmin **périt** et est révocable : un re-suivi exige de ressaisir les credentials du mode choisi sur la fiche.
* **Lecture SEULE (mode clé) :** l'API Personal est **100 % GET** — aucun endpoint d'écriture. Pour une connexion **clé API**, `planWorkout` et `passthroughCall` renvoient des **refus explicites** (« … la clé API est en lecture seule ») ; `history` et `searchLibrary` restent inimplémentés pour les deux modes (« Source sans historique »). `halex_plan_workout` ciblant une fiche au mode clé renvoie la ligne de refus dans `results[]` ; `halex_platform_call` avec `source: "garmin"` sans `athleteId` est refusé (pas de « compte propre » — nommer l'ATH-XXX) ; `halex_get_training_history` renvoie « Source sans historique ».
* **Vérification :** l'échange clé → JWT est la passe de vérification unique (`listAccounts`) ; le profil (`/userprofile/settings`) complète le nom d'affichage en best-effort (jamais de PII persistée au-delà du nom).

### 1ter. Mode SSO (implémenté) — e-mail + mot de passe de l'athlète, rattachés à sa fiche

* **Périmètre :** lecture + **écriture** sur le compte Garmin Connect **de l'athlète** (le login tenu est le sien). Le mode est rattaché à la fiche `ATH-XXX` comme le mode clé API : **1 mode par athlète** — la 2ᵉ connexion Garmin (l'autre mode) sur la même fiche est refusée `409` (« un seul mode par athlète ») ; l'UI masque l'autre bouton dès qu'un mode est lié. L'API n'a pas de notion coach/athlète : le compte unique découvert est toujours `externalId = "self"` (libellé « Compte Garmin (SSO) ») — c'est le compte du login, et c'est à la **fiche** qu'il est rattaché.
* **Pourquoi ce mode existe :** l'API Personal (clé) est 100 % GET — la seule porte d'**écriture** Garmin est le compte complet, accessible par les identifiants de l'athlète. Le flux d'auth est le **SSO mobile Garmin** (`src/connectors/garmin/sso.ts`, non officiel) :
  * **login mobile iOS** (porté de `python-garminconnect` 0.3.x) :
    1. page sign-in `GET {ssoBase}/mobile/sso/en_US/sign-in?clientId=GCM_IOS_DARK&service=…` → **pose les cookies de session** (`SESSION`, `__cf_bm`, …) — indispensable : un login sans eux est répondu **429/bloqué** (Cloudflare) ;
    2. attente **anti-WAF** (2–5 s, 0 en tests) : un GET→POST en rafale est flagué bot-like ;
    3. credentials `POST {ssoBase}/mobile/api/login?clientId=GCM_IOS_DARK&locale=en-US&service=…` — **AVEC les cookies** de l'étape 1 + `Referer`/`Origin` — corps JSON `{username, password, rememberMe:true, captchaToken:""}` → `responseStatus.type` (`SUCCESSFUL` → `serviceTicketId`, `MFA_REQUIRED`, `INVALID_USERNAME_PASSWORD`, `CAPTCHA_REQUIRED`) ; les cookies sont propagés par un **jar en mémoire** (undici ne les porte pas d'une requête à l'autre) ;
  * **échange DI** : `POST {diTokenUrl}` (`diauth.garmin.com/di-oauth2-service/oauth/token`) — `Authorization: Basic base64("<client_id>:")` + corps form `{client_id, service_ticket, grant_type, service_url}` ; **chaque `DI_CLIENT_ID` est essayé à tour** (`GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2` → `…_2024Q4` → `GARMIN_CONNECT_MOBILE_ANDROID_DI` → `GARMIN_CONNECT_MOBILE_IOS_DI`) jusqu'au `access_token`/`refresh_token` accepté ;
  * la **session est en mémoire** (`access_token`/`refresh_token`) : **aucun token n'est persisté** — re-login au redémarrage ou sur 401 ; les endpoints sont **injectables** (tests sur 127.0.0.1).
* **Écriture (mode SSO uniquement) :** `planWorkout` = construction du template `POST /workout-service/workout` (`workoutName`, `sportType` {`sportTypeId`,`sportTypeKey`,`displayOrder`}, `estimatedDurationInSecs`, `workoutSegments` avec `stepOrder` GLOBALE) puis, best-effort, `POST /workout-service/schedule/{workoutId}` `{date}` — via le **chemin opaque standard** `halex_plan_workout` → ATH-XXX → connexion SSO (jamais de « compte propre » : le passthrough sans `athleteId` est refusé). `passthroughCall` = requête native `Authorization: Bearer <access_token>` sur `https://connectapi.garmin.com/…` (réponse épurée par `src/privacy/scrub.ts` avant Zone 2). Pas de `dry_run` natif Garmin — le `dryRun` de `halex_plan_workout` est honoré **côté HALex** (validation + preview, rien d'écrit) ; la planification STRUCTURÉE (`exercises`) est refusée (seule la forme TEXTE — nom + sport + durée/distance — est portée).
* **Fragilité (risques assumés, à lire avant d'activer) :** le flux est **non documenté / non officiel** — il peut être bloqué par **Cloudflare** (200/HTML challenge), par **2FA/MFA** du compte, par captcha, par `429`/anti-bot ; les endpoints peuvent changer sans préavis (aucun SLA). Le mot de passe Garmin de l'athlète est **chiffré au repos** (AES-256-GCM, jamais réaffiché) mais reste un secret de niveau compte : à privilégier seulement si l'athlète accepte le suivi + planning Garmin, et à **révoquer** du côté Garmin en cas de fin de relation. La validation live est laissée à l'utilisateur final (pas d'exercice possible ici : pas de compte, Cloudflare/2FA) — couverts par les tests émulés (127.0.0.1) et le brouillon `mock://`.

---

## 2. Contrat technique (vérifié — Personal API)

* **Base :** `https://personal.connectapi.garmin.com` (mode clé) / `https://connectapi.garmin.com` (mode SSO, `Authorization: Bearer <access_token>`). Éditable via `base_url` de la connexion ; vide = l'URL de référence **du mode** (`effectiveBase`).
* **SSO mobile (mode SSO) :** page sign-in `GET {ssoBase}/mobile/sso/en_US/sign-in` (pose les cookies) → login `POST {ssoBase}/mobile/api/login?clientId=GCM_IOS_DARK&…` (cookies + `Referer`/`Origin`) → échange DI `POST {diTokenUrl}` (`diauth.garmin.com/di-oauth2-service/oauth/token`, chaque `DI_CLIENT_ID` à tour). Endpoints **injectables** via `base_url` (émulation 127.0.0.1) ; défauts en production dans `DEFAULT_SSO_ENDPOINTS` (`src/connectors/garmin/sso.ts`).
* **Écriture SSO :** template `POST /workout-service/workout` puis agenda `POST /workout-service/schedule/{workoutId}` `{date: YYYY-MM-DD}` ; sport ids `RUNNING=1, CYCLING=2, OTHER=3, SWIMMING=4, STRENGTH_TRAINING=5, CARDIO_TRAINING=6, HIIT=9, MULTI_SPORT=10, MOBILITY=11`.
* **Échange de token :** `POST /personalapitoken-service/personal-api/personal-api-key/token` avec `Authorization: ApiKey <clé>` → le corps est un **JWT nu** (texte, pas du JSON), valide ~24 h, **pas de refresh token**.
* **Appels de données :** `Authorization: Bearer <JWT>` + en-tête `Accept` wildcard **obligatoire** (`application/json` → HTTP 406).
* **Quota :** ~100 req/min ; un `429` porte `retryInSeconds` (honoré, 2 retents max, attente plafonnée à 30 s).
* **Jour vide :** 204 / `null` / `[]` — interprété comme une liste vide.
* **Plafonds de plage (catégorie officielle) :** `steps`/`stress` ≤ 28 j, `hydration`/`sleep`/`bodyBattery` ≤ 31 j, `weight` ≤ 364 j (le connecteur plafonne à 180 j), `dailysummaries` ≤ 1 an (366 j), recherche d'activités `limit` ≤ 200 (≥ 250 → 500). Les fenêtres sont plafonnées par endpoint.
* **Lectures (mode clé) :**
  * **Séances :** `GET /activitylist-service/activities/search/activities?startDate&endDate&sortBy=startLocal&sortOrder=asc&start&limit` (pagination par offset, `limit` 100).
  * **Métriques quotidiennes (agrégat par date) :** `/usersummary-service/v2/dailysummaries` (pas/calories/stress/Body Battery/FC repos), `/hrv-service/hrv/daily/{from}/{to}` (`lastNightAvg`), `/sleep-service/sleep/dailySleepSummariesByDate` (score global `sleepScores.overall.value`), `/weight-service/weight/all/{from}/{to}` (DTO en **grammes** → converti en kg).
* **Lectures (mode SSO) — pleine parité lecture avec le mode clé :** les **templates planifiés** `GET /workout-service/workouts?start=0&limit=100` ET les **métriques quotidiennes** (MÊMES services que le mode clé : `dailysummaries`/`hrv-service`/`sleep-service`/`weight-service`) — le **Bearer SSO** (`access_token`) les lit sur `connectapi.garmin.com`, exactement comme le JWT clé. La **gouvernance de champs** (manifeste, `sensitive_hidden_by_default` masqués par défaut, `hard_blocked` GPS/PII) s'applique **identiquement** en aval (Zone 2) : le mode SSO n'ajoute aucune fuite, il ouvre la **même** surface de lecture que la clé. (Le passthrough Bearer reste disponible pour les lectures/écritures brutes hors périmètre structuré.)
* **Absents de l'API** (ne JAMAIS promettre en docs/UI) : training status / readiness / ACWR / endurance / hill / race-predictor — l'API Personal n'expose que les endpoints ci-dessus.

---

## 3. Confidentialité (Loi 25)

* **GPS :** les DTO d'activité portent `startLatitude`/`startLongitude` — **structurellement** exclus du `summary` (`hard_blocked`, jamais recopiés) : aucune coordonnée ne quitte la Zone 1.
* **Manifeste** (`src/connectors/garmin/connector.ts`) :
  * `standard` (exposés par défaut) : `workouts.summary`, `workouts.detail`, `metrics.steps`, `metrics.calories`, `metrics.stress`.
  * `sensitive_hidden_by_default` (masqués par défaut, opt-in avec avertissement) : `metrics.hrv_rmssd`, `metrics.resting_hr`, `metrics.sleep`, `metrics.body_battery`, `metrics.body_weight`.
  * **Policy seeding par coach** (`seedCoachGlobalDefaults`, idempotent) : `standard` → `is_exposed = 1`, sensible → `0`.
* **Frontière :** tout payload sortant de la Zone 2 transite par `src/privacy/filter.ts` ; le **passthrough natif** (`halex_platform_call`) est porté **uniquement par le mode SSO** (requête Bearer vers `connectapi.garmin.com`, réponse épurée par `src/privacy/scrub.ts` avant Zone 2) — refusé pour le mode clé API et refusé **sans `athleteId`** (pas de « compte propre » Garmin : nommer l'ATH-XXX). Le GPS/PII restent `hard_blocked` **quel que soit le mode** : aucune coordonnée, aucun nom réel, aucune credential ne quitte la Zone 1.

---

## 4. Mode brouillon

`HALEX_MOCK_GARMIN=true` : fausse API en mémoire (zéro réseau), **1 compte `self`** par connexion (pas d'état mock partagé entre plusieurs connexions). Fixtures déterministes : activités GPS course/cyclisme (distance/durée/dénivelé, **sans coordonnées**) + métriques quotidiennes clés sur les clés du manifeste.

* **Mode clé :** lecture des fixtures (activités + métriques) ; `planWorkout`/`passthroughCall` refusés (lecture seule).
* **Mode SSO :** le compte `self` du login « existe » (pas de SSO réel — pas de réseau), `planWorkout` écrit la séance dans l'état partagé (visible à la **lecture LIVE** suivante), `passthroughCall` lit/écrit l'état (`/workout-service/workouts`, `POST /workout-service/workout`), et `fetchMetrics` lit les métriques du compte `self` (fixtures `garmin` : pas/calories/stress + sensibles masquées par défaut — **parité lecture** avec le mode clé).

Hors mode brouillon, `mock://` est refusé (`400`).

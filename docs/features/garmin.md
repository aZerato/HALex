# Feature Spec : Garmin — Personal API (source `garmin`)

## 1. Positionnement

Garmin est la 3ᵉ source de HALex : le coach lit les **activités** (sports GPS : course, cyclisme, …) et les **métriques quotidiennes** (pas, calories, stress, HRV, sommeil, Body Battery, poids) du Garmin Connect d'un athlète, via la **clé API de l'athlète**.

**UNE source (`garmin`), DEUX modes d'authentification :**

| Mode | Statut | Apport | Stocké dans HALex |
| --- | --- | --- | --- |
| **« suivi »** — CLÉ API par athlète | **Implémenté** | lecture seule des données de l'athlète | la clé API uniquement (révocable, chiffrée au repos) |
| **« compte personnel »** — identifiants du coach | dimensionné, **DÉFERRÉ** | lecture + écriture sur le compte du coach | identifiant + mot de passe (chiffrés au repos) |

### 1bis. Mode « suivi » (implémenté) — CLÉ API par athlète

* Chaque athlète client fournit **SA** clé API Garmin Personal (partage de suivi) : HALex ne stocke **JAMAIS** le e-mail/identifiant ni le mot de passe Garmin, uniquement la clé. La clé est **révocable à tout moment** par l'athlète dans son compte : l'athlète contrôle ce qui est partagé et peut révoquer à tout instant (modèle de confidentialité Loi 25 par défaut).
* **1 clé = 1 compte** : pas d'énumération de comptes (contrairement à Nolio `/me/athletes/` ou au roster TrainHeroic). Le compte unique découvert est le **PROPRE de la clé** (`externalId = "self"`, libellé « compte propre (propriétaire de la clé) ») ; le coach le rattache à la fiche `ATH-XXX` de l'athlète qui a fourni la clé.
* **Parcours (UI) :** la connexion se crée **sur la fiche de l'athlète** (écran 02, rectangle « Garmin · clé API personnelle — ajouter ») en **une étape** : saisie de la clé → création de la connexion (chiffrée) + vérification d'office (échange de token) + liaison automatique du compte unique à la fiche. En échec de vérification, la connexion orpheline est supprimée et l'erreur remontée (la clé reste ressaisissable). La carte Garmin de l'écran 01 n'est qu'un **rappel** + raccourci « Ouvrir les fiches athlètes » (pas de connexion générique ici ; en brouillon, la saisie sur la fiche est pré-remplie `mock://garmin`). **Cycle de vie d'une clé :** le **Délier** (fiche) libère le compte — il réapparaît en « non liés » et le libellé de la connexion est neutralisé (`Garmin — clé API`, le compte n'est plus à personne ; au re-liage, il repasse au `Garmin — <alias>` de la fiche courante). Le **Supprimer** (liste « non liés ») purge définitivement la clé + son compte (`DELETE /api/v1/connections/:id`, aucune écriture plateforme) — indispensable car une clé Garmin **périt** et est révocable : un re-suivi exige de ressaisir une clé sur la fiche.
* **Lecture SEULE :** l'API Personal est **100 % GET** — aucun endpoint d'écriture. Le connecteur n'implémente ni `planWorkout`, ni `passthroughCall`, ni `history`, ni `searchLibrary` : refus explicites en Zone 2 (« Écriture non implémentée pour cette source. » / « Passthrough natif non implémenté » / « Source sans historique »). La frontière **MCP lecture seule** est préservée : `halex_plan_workout` ciblant `garmin` renvoie une ligne de refus, `halex_platform_call` avec `source: "garmin"` est refusé, `halex_get_training_history` renvoie « Source sans historique ».
* **Vérification :** l'échange clé → JWT est la passe de vérification unique (`listAccounts`) ; le profil (`/userprofile/settings`) complète le nom d'affichage en best-effort (jamais de PII persistée au-delà du nom).

### 1ter. Mode « compte personnel » (dimensionné — DÉFERRÉ)

* **Périmètre :** lecture + écriture sur le compte Garmin Connect **du coach lui-même** (jamais sur un athlète — l'API n'expose pas de fonctionnalité coach/athlète ; le mode sert le suivi du coach, ex. ses propres courses).
* **Pourquoi différé :**
  * l'API Personal est 100 % GET : l'**écriture n'est pas possible** via l'API officielle ;
  * le chemin d'écriture passe par le **SSO mobile Garmin** (non documenté, non officiel : `sso.garmin.com/sso/mobile` + DI OAuth + MFA + auto-refresh) — **fragile** (peut être bloqué par Cloudflare, aucun SLA), et impliquerait de stocker l'identifiant + le mot de passe du coach ;
  * le coach dispose déjà de Nolio / TrainHeroic pour les écritures ; ce mode n'apporte rien pour les athlètes.
* **Si implémenté plus tard :** `authSchema` étendu (`username`/`password` + sélecteur de mode dans le formulaire), flux de login SSO mobile + rafraîchissement de session, portée d'écriture = compte propre uniquement (imposition par le gateway : aucune écriture pour un `ATH-XXX`).

---

## 2. Contrat technique (vérifié — Personal API)

* **Base :** `https://personal.connectapi.garmin.com` (éditable via `base_url` de la connexion ; vide = valeur par défaut).
* **Échange de token :** `POST /personalapitoken-service/personal-api/personal-api-key/token` avec `Authorization: ApiKey <clé>` → le corps est un **JWT nu** (texte, pas du JSON), valide ~24 h, **pas de refresh token**.
* **Appels de données :** `Authorization: Bearer <JWT>` + en-tête `Accept` wildcard **obligatoire** (`application/json` → HTTP 406).
* **Quota :** ~100 req/min ; un `429` porte `retryInSeconds` (honoré, 2 retents max, attente plafonnée à 30 s).
* **Jour vide :** 204 / `null` / `[]` — interprété comme une liste vide.
* **Plafonds de plage (catégorie officielle) :** `steps`/`stress` ≤ 28 j, `hydration`/`sleep`/`bodyBattery` ≤ 31 j, `weight` ≤ 364 j (le connecteur plafonne à 180 j), `dailysummaries` ≤ 1 an (366 j), recherche d'activités `limit` ≤ 200 (≥ 250 → 500). Les fenêtres sont plafonnées par endpoint.
* **Lectures :**
  * **Séances :** `GET /activitylist-service/activities/search/activities?startDate&endDate&sortBy=startLocal&sortOrder=asc&start&limit` (pagination par offset, `limit` 100).
  * **Métriques quotidiennes (agrégat par date) :** `/usersummary-service/v2/dailysummaries` (pas/calories/stress/Body Battery/FC repos), `/hrv-service/hrv/daily/{from}/{to}` (`lastNightAvg`), `/sleep-service/sleep/dailySleepSummariesByDate` (score global `sleepScores.overall.value`), `/weight-service/weight/all/{from}/{to}` (DTO en **grammes** → converti en kg).
* **Absents de l'API** (ne JAMAIS promettre en docs/UI) : training status / readiness / ACWR / endurance / hill / race-predictor — l'API Personal n'expose que les endpoints ci-dessus.

---

## 3. Confidentialité (Loi 25)

* **GPS :** les DTO d'activité portent `startLatitude`/`startLongitude` — **structurellement** exclus du `summary` (`hard_blocked`, jamais recopiés) : aucune coordonnée ne quitte la Zone 1.
* **Manifeste** (`src/connectors/garmin/connector.ts`) :
  * `standard` (exposés par défaut) : `workouts.summary`, `workouts.detail`, `metrics.steps`, `metrics.calories`, `metrics.stress`.
  * `sensitive_hidden_by_default` (masqués par défaut, opt-in avec avertissement) : `metrics.hrv_rmssd`, `metrics.resting_hr`, `metrics.sleep`, `metrics.body_battery`, `metrics.body_weight`.
  * **Policy seeding par coach** (`seedCoachGlobalDefaults`, idempotent) : `standard` → `is_exposed = 1`, sensible → `0`.
* **Frontière :** tout payload sortant de la Zone 2 transite par `src/privacy/filter.ts` ; le connecteur Garmin, lui, n'a **aucun** `passthroughCall` (l'API étant 100 % GET, il n'y a rien d'autorisable — le passthrough natif reste Nolio uniquement).

---

## 4. Mode brouillon

`HALEX_MOCK_GARMIN=true` : fausse API en mémoire (zéro réseau), **1 compte `self`** dérivé de la clé (le propre de la clé — pas d'état mock partagé entre plusieurs clés). Fixtures déterministes : activités GPS course/cyclisme (distance/durée/dénivelé, **sans coordonnées**) + métriques quotidiennes clés sur les clés du manifeste. Hors mode brouillon, `mock://` est refusé (`400`).

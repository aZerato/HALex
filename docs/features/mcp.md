# Feature Spec : Serveur MCP & API Anonymisée (Zone 2)

## 1. Objectif

Exposer à un agent IA (**Claude**, **Hermes Agent** ou un **LLM local**) des outils MCP simples et fiables permettant d'interroger les données sportives par pseudonyme (`ATH-042`) et par source (`nolio`, `trainheroic`, `garmin`, `quickcoach`, etc.), avec la garantie technique qu'aucune donnée non autorisée ne passe.

---

## 2. Modes de Transport

1. **MCP `STDIO` (`src/mcp-stdio.ts`) :**
   * Lancement direct en sous-processus par Claude Desktop, Hermes Agent ou OpenCode.
   * Aucun log sur `stdout` (`console.error` uniquement ; `stdout` est réservé aux trames JSON-RPC).
   * **Multi-coach :** le processus STDIO représente **un seul coach**, sélectionné via `HALEX_MCP_COACH=<username>` :
     * renseignée : utilise ce coach (refus s'il est introuvable ou désactivé) ;
     * absente avec un seul coach actif : sélection implicite ;
     * absente avec plusieurs coachs actifs : refus de démarrage avec message explicite.
   * Les instances pare-feu, planification et passthrough sont construites pour ce `coach_id`.

2. **MCP `Streamable HTTP` (`/mcp` sur Fastify) :**
   * Permet de connecter un agent distant sur réseau privé ou conteneur.
   * La **clé Bearer du coach** est toujours requise : elle identifie le coach (recherche par SHA-256, jamais stockée en clair) et isole strictement ses instances `PrivacyFilter`, `Planner` et `PassthroughGateway`.

---

## 3. Catalogue des Outils MCP

Le serveur est **lecture seule par conception**, à l'exception de **trois** écritures explicitement documentées :
* `halex_plan_workout` — planification ciblée avec corps normalisé ;
* `halex_platform_call` — passthrough natif vers l'API complète de la plateforme ;
* `halex_delete_plan` — suppression **destructive** d'un plan QuickCoach (source `quickcoach`), validée par le **demandeur** sur le **titre exact** (un seul match, sinon rien n'est supprimé).

Les trois respectent les mêmes garde-fous :
* elles ne ciblent que les comptes liés à l'identifiant opaque demandé (ou le compte propre du coach) — `?athlete=`, `body.athletes` et `body.group` sont imposés par `src/passthrough.ts` ;
* la résolution opaque → comptes et le déchiffrement des identifiants s'effectuent en Zone 1 ;
* les réponses ne contiennent jamais d'identifiant externe, de nom réel, de GPS ni de secret.

Toutes les autres écritures (politique de confidentialité, création de fiche, gestion des connexions) restent réservées à l'interface Coach et à l'API privée (`127.0.0.1`).

Chaque outil porte ses **annotations** de protocole (`readOnlyHint` / `destructiveHint` / `idempotentHint` / `openWorldHint`), alignées sur le comportement réel du handler :
* les 9 outils de lecture — `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true` ;
* `openWorldHint: true` pour ceux qui lisent en live les plateformes (`halex_get_workouts`, `halex_get_metrics`, `halex_get_training_history`, `halex_search_exercises`, `halex_list_plans`, `halex_get_exercise_performance`, `halex_get_client_feedback`) ; monde **fermé** (`openWorldHint: false`) pour `halex_list_athletes` et `halex_get_privacy_manifest` (registre local du coach) ;
* `halex_plan_workout` — `readOnlyHint: false`, `destructiveHint: false` (écriture **additive** : crée une séance, ne supprime ni n'écrase), `idempotentHint: false`, `openWorldHint: true` ;
* `halex_platform_call` — `readOnlyHint: false`, `destructiveHint: true` (méthodes arbitraires `POST`/`PATCH`/`DELETE`), `idempotentHint: false`, `openWorldHint: true` ;
* `halex_delete_plan` — `readOnlyHint: false`, `destructiveHint: true` (suppression **destructive** d'un plan QuickCoach), `idempotentHint: false`, `openWorldHint: true`.

### `halex_list_athletes`
* **Description :** liste les athlètes suivis sous leur code opaque, leur pseudo et leurs plateformes liées.
* **Entrées :** aucune.
* **Sortie (exemple) :**
  ```json
  [
    {
      "athleteId": "ATH-042",
      "alias": "Faucon",
      "linkedSources": ["nolio", "trainheroic"]
    }
  ]
  ```

### `halex_get_workouts`
* **Description :** récupère les séances d'un athlète sur une plage de dates, filtrables par plateforme.
* **Entrées :**
  * `athleteId` (`string`, ex. `"ATH-042"`)
  * `source` (`string`, optionnel, défaut `"all"` — ex. `"trainheroic"`, `"nolio"`, `"garmin"`, `"quickcoach"`, `"all"`)
  * `startDate` (`YYYY-MM-DD`)
  * `endDate` (`YYYY-MM-DD`)
  * `summaryOnly` (`boolean`, défaut `true` — omet le détail série par série pour économiser le contexte LLM)
* **Traitement (lecture en direct, sans synchronisation préalable) :**
  1. Résout `ATH-042` et ses comptes liés en Zone 1.
  2. Lit les séances en direct via `fetchWorkouts` en conservant la `source`.
  3. Applique `privacy/filter.ts` (suppression de `external_workout_id`, des PII et des champs masqués par `field_exposure_policies`).
  4. Marque `planned: true` les séances futures (`date >= aujourd'hui`, calculé dynamiquement sans colonne en base).
* **Connexion révoquée (auto-service) :** une connexion marquée `revoked_at` (l'athlète a révoqué l'accès à SON compte — [garmin.md](garmin.md) § 1quinquies) **n'est pas lue** : la lecture en direct revient **vide** (pas d'erreur, pas d'appel réseau) — le compte reste au statut « Révoqué » dans l'UI Coach, plus aucune donnée ne transite.

### `halex_get_metrics`
* **Description :** récupère les métriques quotidiennes / readiness d'un athlète par source.
* **Entrées :**
  * `athleteId` (`string`, ex. `"ATH-042"`)
  * `source` (`string`, optionnel, défaut `"all"`)
  * `days` (`number`, défaut `14`, max `90`)
* **Traitement (lecture en direct) :** ne retourne que les clés autorisées dans `field_exposure_policies`. Si aucun champ métrique n'est activé, retourne une liste vide accompagnée d'une note distinguant « masquées par la politique » et « aucune valeur retournée par la plateforme ».

### `halex_get_training_history`
* **Description :** lit en direct l'historique d'entraînement complet d'un compte TrainHeroic lié, au-delà de la fenêtre de `halex_get_workouts`.
* **Formes (`kind`) :**
  * `exercise` : historique complet d'un exercice (séries, charges, 1RM) — `exerciseId` requis ;
  * `records` : records personnels (working max + PR / 1RM des levées principales) ;
  * `analytics` : rapport par athlète — `metric` requis (`readiness-athlete`, `training-summary-athlete`, `lift-1rm-history`, `working-max-history`).
* **Entrées :** `athleteId`, `source` (`"trainheroic"`), `kind`, ainsi que selon la forme : `startDate`/`endDate` (optionnels), `exerciseId`, `metric`, `date`/`dateStart`/`dateEnd`.
* **Traitement (`src/history.ts`, scopé par coach) :** résolution Zone 1 → lecture en direct via le SDK → façonnage par liste blanche (aucun ID externe ni nom réel) → `analytics` : retrait **récursif** des colonnes d'identité du rapport brut (User Id, First/Last Name, e-mail) → politique par champ (`workouts.comments` pour les notes libres, `workouts.detail` pour le détail série par série) → épuration finale via `src/privacy/scrub.ts`.
* **Sortie :** `{ athleteId, alias, source, kind, ... }` ou une note explicite (source sans historique, compte non lié, fenêtre vide).
* **Refus explicite :** source sans historique (ex. Nolio), code opaque inconnu, ou athlète sans compte TrainHeroic lié.

### `halex_get_privacy_manifest`
* **Description :** indique quels champs sont actuellement autorisés ou masqués pour un athlète donné, afin d'éviter de redemander des données bloquées par le coach.
* **Entrées :** `athleteId` (`string`).

### `halex_search_exercises`
* **Description :** recherche floue dans la **bibliothèque d'exercices de la source demandée** pour associer un nom (ou un groupe musculaire) à la **référence de la source** avant une planification structurée.
* **Entrées :** `athleteId` (`string`), `source` (`"trainheroic"` défaut / `"garmin"` / `"nolio"` / `"quickcoach"`), `query` (`string`), `limit` (`number`, défaut `10`, max `25`).
* **Référence de source (spécifique à la source, les 4 sources ne partagent pas un id commun) :**
  * **TrainHeroic** (`source: "trainheroic"`, défaut) : `exerciseId` (numérique) — la bibliothèque du compte (y compris les exercices ajoutés par le coach). `units` (positionnelles, ex. `["reps", "lb"]`) + `hasVideo` (`true` si vidéo de démo) ; tri « version avec vidéo d'abord » (c'est celle à retenir).
  * **Garmin** (`source: "garmin"`) : `garminExercise: { category, exerciseName }` — les clés du **catalogue embarqué** (fichier statique du connecteur, zéro réseau). + `muscles` (libellés FR), `isBodyWeight`, `counterpart?`. Recherche par **nom ET groupe musculaire** (« quadriceps », « pectoraux », …).
  * **Nolio** (`source: "nolio"`) : `nolioExerciseId` (`exf_…`) — le catalogue `GET /library/exercises/` du compte. Recherche par **nom uniquement** (Nolio n'expose pas de groupes musculaires).
  * **QuickCoach** (`source: "quickcoach"`) : `quickcoachExerciseId` (l'`_id` Mongo de l'exercice) — la **bibliothèque du coach** (`getExercises`, y compris les exercices ajoutés par le coach). Recherche par **nom uniquement**.
* **Sortie :** `{ athleteId, alias, matches: [{ title, <référence de source>, … }] }`.
* **Refus explicite :** code opaque inconnu, ou absence de compte de la source liée.

### `halex_plan_workout` (écriture documentée)
* **Description :** planifie une séance sur les plateformes liées de l'athlète désigné.
* **Deux formes :**
  * **forme texte** (sans `exercises`) : `sportName` + durée/distance/RPE/description. `sportName` est requis sur Nolio (résolu vers `spt_…`) et optionnel sur TrainHeroic.
  * **forme structurée** (avec `exercises`) : **TrainHeroic, Garmin, Nolio et QuickCoach**. Chaque exercice porte sa **référence de source** (cf. `halex_search_exercises`) : `exerciseId` (TH) / `garminExercise` (Garmin) / `nolioExerciseId` (Nolio) / `quickcoachExerciseId` (QuickCoach) — **exclusif** (un seul par exercice). Séries, RPE, `superset` (TH), `rest` (Garmin/Nolio, secondes). Les **slots** d'une série sont **positionnels** : le slot primaire porte `reps` (répétitions, unité « reps ») **ou** `primary` + `primaryUnit` (**temps** « sec » / **distance** « m »/« mi »/… — `reps`/`primary` **mutuellement exclusifs**, `primaryUnit` **requis** avec `primary`) ; le slot secondaire porte `weight` (« lb » par défaut TH, « kg » Garmin/Nolio) — scalaire ou par série.
* **Entrées :** `athleteId`, `source` (`"nolio" | "trainheroic" | "garmin" | "quickcoach" | "all"`, défaut `"all"`), `name`, `date` (`YYYY-MM-DD`), `time` (`HH:MM`, optionnel), `sportName`, `durationMin`, `distanceKm`, `rpe` (0–10), `description`, `exercises` (optionnel), `dryRun` (optionnel).
* **TrainHeroic :** `exerciseId` requis par exercice ; validation des unités contre la bibliothèque avant écriture.
* **Garmin :** portée par le **mode SSO** de la fiche (e-mail + mot de passe, **ou** SSO « sans mot de passe » — lecture + écriture) : le **template de force** (musculation) est validé contre le **catalogue embarqué** avant écriture (échec = rien d'écrit), puis publié + ajouté à l'agenda (`POST /workout-service/workout` puis `/schedule/{id}`). Sport `strength_training`. Pour une fiche au **mode clé API** (100 % GET), `results[]` porte la ligne de **refus explicite** (« la clé API est en lecture seule ») — sans bloquer les autres sources. `dryRun` est honoré **côté HALex** (l'API n'a pas de `dry_run` natif) : `preview` + `advisories`, **rien d'écrit**.
* **Nolio :** `nolioExerciseId` (`exf_…`) requis par exercice + `sportName` (résolu vers `spt_…`) ; validation des ids contre le **catalogue** `GET /library/exercises/` avant écriture (échec = rien d'écrit). Corps `workout: [{ kind: "exercise", exercise, sets, reps, … }]`. `dryRun` = **`dry_run: true` natif** (l'API valide le corps sans l'écrire) : `preview` + `advisories`.
* **QuickCoach :** **STRUCTURÉE uniquement** — `quickcoachExerciseId` requis par exercice ; la **forme texte est refusée** (un plan QuickCoach est une liste d'exercices de la **bibliothèque du coach** — pas de sport/distance/RPE). Validation contre la bibliothèque (`getExercises`) **avant** écriture (échec = rien d'écrit) ; le `date` est **ignoré** (les plans QuickCoach ne sont **pas datés** — datés à la réalisation). Écriture : `planCreate` + `planAssign` (REST ampt, cookie `autologin_token`) sur le **client** rattaché à l'`ATH-XXX`. `dryRun` honoré **côté HALex** : validation + `preview`, **rien d'écrit**.
* **Traitement (`src/planner.ts`) :** résolution opaque → comptes liés et déchiffrement en Zone 1 → `planWorkout` (validation contre le catalogue/bibliothèque avant écriture pour le structuré — TH/Garmin/Nolio/QuickCoach). Avec `dryRun: true`, valide sans rien écrire et renvoie `preview` (+ `advisories` pour le structuré).
* **Sortie :** `{ athleteId, alias, results: [{ source, ok, message, dryRun?, preview?, advisories? }] }`. Une source en échec ne bloque pas les autres.

### `halex_platform_call` (passthrough natif — écriture documentée)
* **Principe :** l'agent compose la requête native de la plateforme ; `src/passthrough.ts` :
  1. résout `ATH-XXX` vers le compte lié (ou le compte propre du coach si `athleteId` est omis) ;
  2. impose la cible (`params.athlete` et `body.athletes` forcés pour un athlète ; `body.group` refusé pour un `ATH-XXX` ; `athletes` refusé depuis le compte propre) ;
  3. exécute la requête via `PlatformConnector.passthroughCall` ;
  4. épure la réponse avec `src/privacy/scrub.ts` (PII/GPS/secrets masqués, références d'athlètes réécrites vers l'opaque ou `[compte externe non lié]`, métriques filtrées, **endpoints 100 % PII bloqués par défaut** — profils Garmin / enregistrement des dispositifs : la réponse entière est masquée) ;
  5. journalise l'appel dans `passthrough_audit` (sans jamais stocker le corps).
* **Portée par athlète (Nolio) :** l'API réelle ne garantit pas le filtre `?athlete=` sur `GET /planned/trainings/` / `GET /real/trainings/` — le connecteur ne conserve que les lignes du compte ciblé : jamais les séances d'un autre athlète, ni celles du coach propre sous un `ATH-XXX`.
* **Entrées :** `source` (`"nolio" | "trainheroic" | "garmin" | "quickcoach"`), `athleteId` (optionnel), `method` (`"GET" | "POST" | "PATCH" | "DELETE"`), `path` (ex. `/planned/trainings/`), `params` (optionnel), `body` (JSON natif).
* **Sortie :** `{ source, target, status, data, privacy?: { masked } }`. Les réponses de plus de 120 000 caractères sont tronquées avec aperçu et recommandation d'affiner la requête.
* **Fonctionnalités natives Nolio API v2 :** `POST /planned/trainings/` avec structure `workout` complète (`step`, `repeat`, `exercise`, `superset`, `emom`, `for_time`, `amrap`, cibles `raw`/pace/watts/zone/metric/RPE), `PATCH`/`DELETE` (avec `If-Match`), `dry_run: true`, catalogues (`/sports/`, `/library/exercises/`, `/metrics/items/`), récurrence.
* **TrainHeroic :** passthrough non implémenté (pas d'API publique documentée — utiliser les outils dédiés via le SDK).
* **Garmin :** passthrough porté par le **mode SSO** de la fiche (e-mail + mot de passe, ou SSO « sans mot de passe » — même `access_token` DI résolu par refresh silencieux) — requête native `Authorization: Bearer <access_token>` sur `connectapi.garmin.com` (toutes les fonctionnalités du compte rattaché). Refus explicites : connexion au **mode clé API** (100 % GET) et `athleteId` omis (pas de « compte propre » Garmin — nommer l'ATH-XXX).
* **QuickCoach :** passthrough natif **REFUSÉ** (pas d'API publique documentée — le plan de données est un **DDP** sur SockJS et les écritures un REST « ampt » interne) : « Passthrough natif non implémenté pour « QuickCoach » : utilisez halex_get_workouts / halex_get_metrics ».

### `halex_list_plans` (lecture — QuickCoach)
* **Description :** liste les **plans** du client QuickCoach lié à l'athlète, avec leur **statut** (Brouillon / À venir / Sauté / Terminé). Sert à **choisir** un plan à supprimer via `halex_delete_plan`.
* **Entrées :** `athleteId`, `source` (`"quickcoach"`, défaut).
* **Statut :** le **modèle live** de l'app — `creationStatus` (`DRAFT`/`READY`) × `status` (`pending`/`skipped`/`done`) → les 4 états (`DRAFT` = Brouillon ; `READY`+`pending` = À venir ; `READY`+`skipped` = Sauté ; `READY`+`done` = Terminé). Le `status` est **absent** si la ligne ne le porte pas.
* **Sortie :** `{ athleteId, alias, plans: [{ planId, title, status? }] }` (le `planId` = l'`_id` plateforme, la **cible** de `halex_delete_plan` ; **jamais d'id externe**).
* **Refus explicite :** code opaque inconnu, ou source non liée à la fiche.

### `halex_delete_plan` (écriture **destructive** — QuickCoach)
* **Description :** **supprime** un plan du client QuickCoach lié à l'athlète. **Irréversible** : le plan est supprimé **chez le client**.
* **Validation (titre exact) :** l'outil **relit** d'abord le listing (`halex_list_plans`) et exige que le `title` transmis corresponde à **UN SEUL** plan exact — sinon **RIEN** n'est supprimé (zéro faute de frappe, zéro mauvais plan). Le `title` = le **titre exact** du plan issu du listing.
* **Entrées :** `athleteId`, `source` (`"quickcoach"`, défaut), `title` (le titre exact du plan).
* **Sortie :** `{ athleteId, alias, ok, title, message }`.
* **Annotations :** `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`, `openWorldHint: true`.

### `halex_get_exercise_performance` (lecture — QuickCoach)
* **Description :** lit l'**historique de performance** d'UN **exercice** du client QuickCoach (le **log de chaque réponse** : la `result` + la `weight` du 1ᵉʳ set), sur une fenêtre glissante.
* **Entrées :** `athleteId`, `source` (`"quickcoach"`, défaut), `exerciseId` (l'`_id` de l'exercice — la réf `quickcoachExerciseId` de `halex_search_exercises`), `days` (fenêtre, 1–90, défaut 90).
* **Gouvernance :** gouverné par les clés `metrics.result` / `metrics.weight` du manifeste (standard, exposées par défaut) : seul un champ autorisé franchit ; à l'absence d'exposition, liste vide + note.
* **Sortie :** `{ athleteId, source, logs: [{ date, result, weight }], maskedNote? }`.

### `halex_get_client_feedback` (lecture — **sensible** — QuickCoach)
* **Description :** lit les **retours du client** au questionnaire du COACH (les **réponses** du client, les 8 dernières).
* **Sensible (masqué par défaut — Loi 25) :** la clé `feedback.answers` doit être **exposée** (après avertissement explicite par le coach) — sinon liste vide + note explicite. La **question** (texte du coach) **n'est pas** sensible.
* **Entrées :** `athleteId`, `source` (`"quickcoach"`, défaut).
* **Sortie :** `{ athleteId, source, feedback: [{ date, question, answer }], maskedNote? }`.

---

## 4. Exemples d'Usage (Claude / Hermes)

* *« Liste mes athlètes disponibles et leurs sources connectées. »* → `halex_list_athletes`.
* *« Donne-moi les séances TrainHeroic de ATH-042 sur les 2 dernières semaines. »* → `halex_get_workouts(athleteId: "ATH-042", source: "trainheroic", ...)`.
* *« Compare la charge muscu (TrainHeroic) et le volume course (Nolio) de Faucon ce mois-ci. »* → `halex_get_workouts(athleteId: "ATH-042", source: "all", ...)`.
* *« Ajoute une sortie de 10 km d'endurance pour Faucon jeudi à 7 h, RPE 5. »* → `halex_plan_workout(athleteId: "ATH-042", source: "all", name: "Sortie 10 km endurance", date: <jeudi>, time: "07:00", sportName: "Course", distanceKm: 10, rpe: 5)`.
* *« Programme une séance de squat pour Faucon : 5 × 5 à 100/102.5/105, plus un superset gainage. »* → `halex_search_exercises` pour résoudre les `exerciseId`, validation de la proposition par le coach, puis `halex_plan_workout(..., source: "trainheroic", exercises: [...])`.
* *« Montre-moi d'abord ce que cette séance créerait. »* → même appel avec `dryRun: true`, puis resoumission sans `dryRun` après validation.
* *« Programme un intervalle 10' / 15' / 5' avec allure pour Faucon jeudi. »* → `halex_platform_call(source: "nolio", athleteId: "ATH-042", method: "POST", path: "/planned/trainings/", body: { name, date_start, sport, workout: [...] })` (avec `dry_run: true` possible pour valider sans écrire).
* *« Quels plans a Faucon sur QuickCoach, et dans quel état ? »* → `halex_list_plans(athleteId: "ATH-042", source: "quickcoach")`.
* *« Supprime le plan « Jambes — Force » de Faucon sur QuickCoach. »* → `halex_list_plans` pour le titre exact, puis `halex_delete_plan(athleteId: "ATH-042", source: "quickcoach", title: "Jambes — Force")` (un seul match exact, sinon rien n'est supprimé).
* *« Quelle a été l'évolution du développé couché de Faucon ces 30 jours ? »* → `halex_get_exercise_performance(athleteId: "ATH-042", source: "quickcoach", exerciseId: <quickcoachExerciseId>, days: 30)`.
* *« Qu'a répondu Faucon au questionnaire ? »* → `halex_get_client_feedback(athleteId: "ATH-042", source: "quickcoach")` (masqué par défaut — le coach doit exposer `feedback.answers` après avertissement).

---

## 5. Authentification — Clé MCP par Coach

En HTTP, `/mcp` exige toujours `Authorization: Bearer <clé>` sur toutes les trames (`POST` / `GET` / `DELETE`), sinon retourne `401` avec `WWW-Authenticate: Bearer`.
* La clé résout le `coach_id` via hachage **SHA-256** (comparaison en temps constant, jamais stockée en clair).
* Un compte désactivé est refusé (`401`).
* La clé du coach A n'expose que les `ATH-XXX` de A : tout autre code est traité comme inconnu sans fuite d'identité.
* Le mode STDIO n'utilise pas de clé Bearer (il s'appuie sur `HALEX_MCP_COACH`).
* **Origine et rotation :** générée et affichée une seule fois à la création du coach (`POST /api/v1/admin/coaches`), réinitialisable en auto-service (`POST /api/v1/auth/mcp-key`) ou par l'administrateur (`POST /api/v1/admin/coaches/:id/mcp-key`).

### Configuration côté Claude

URL publique : `https://<domaine>/halex/mcp` (préfixe `/halex` retiré par Caddy, TLS géré par Caddy ; voir [architecture.md](../architecture.md) §6).

**claude.ai (web)** — *bêta selon l'organisation* : *Customize → Connectors → Add custom connector* → **No sign-in** → section **Request headers** : `Authorization` = `Bearer <clé>`.

**Claude Desktop** (`claude_desktop_config.json`) :
```json
{
  "mcpServers": {
    "halex": {
      "url": "https://<domaine>/halex/mcp",
      "headers": { "Authorization": "Bearer <clé>" }
    }
  }
}
```
*(Supporte aussi `"${HALEX_MCP_KEY}"` avec un bloc `"env"` pour ne pas écrire le secret en clair dans la config.)*

**Claude Code (CLI)** :
```bash
claude mcp add --transport http --header "Authorization: Bearer <clé>" halex https://<domaine>/halex/mcp
```

**MCP SDK (TypeScript)** :
```ts
new StreamableHTTPClientTransport(new URL("https://<domaine>/halex/mcp"), {
  requestInit: { headers: { authorization: `Bearer ${key}` } },
});
```

**Variante STDIO (via Docker)** :
```bash
claude mcp add halex -- docker compose -f /chemin/projet/HALex/docker-compose.yml exec -T halex npm run mcp
```
*(L'option `-T` est indispensable pour désactiver le TTY et préserver le flux `stdin`.)*

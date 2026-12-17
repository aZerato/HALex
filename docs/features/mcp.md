# Feature Spec : Serveur MCP & API Anonymisée (Zone 2)

## 1. Objectif
Exposer au LLM (**Claude**, **Hermes Agent**, ou un **LLM local**) un ensemble d'outils MCP simples et fiables permettant d'interroger les données sportives par pseudo (`ATH-042`) et par source (`nolio`, `trainheroic`, etc.), avec la garantie technique qu'aucune donnée non autorisée ne franchit la frontière.

---

## 2. Modes de Transport Supportés
1. **MCP `STDIO` (`src/mcp-stdio.ts`) :**
   - Lancement direct en sous-processus par Claude Desktop, Hermes Agent ou OpenCode.
   - Aucun log sur `stdout` (`console.error` uniquement).
   - **Multi-coach : le processus STDIO REPRÉSENTE UN COACH** —
     `HALEX_MCP_COACH=<username>` (posée : ce coach, refus s'il est
     introuvable/désactivé ; absente + exactement 1 coach actif : sélection
     implicite ; absente + plusieurs coachs actifs : **refus de
     démarrage** avec message clair). Le pare-feu / la planification / le
     passthrough sont construits SCOPÉS à ce `coach_id` : l'agent ne voit
     que les `ATH-XXX` de ce coach.
2. **MCP `Streamable HTTP` (`/mcp` sur Fastify) :**
   - Optionnel pour connecter un agent distant sur réseau privé ou conteneur local.
   - La **clé Bearer du coach** est TOUJOURS requise : elle IDENTIFIE le
     coach (recherche par SHA-256 — le plaintext n'est jamais stocké) ;
     chaque session MCP reçoit des instances pare-feu/planification/
     passthrough **construites pour ce `coach_id`**.

---

## 3. Catalogue des Outils MCP
Le serveur est **lecture seule par conception**, à l'exception de **deux**
surfaces d'écriture explicitement documentées, conformément à la règle
AGENTS « read/query only unless explicitly documented otherwise » :
* `halex_plan_workout` (§3.5) — planification **ciblée** (corps normalisé) ;
* `halex_platform_call` (§3.6) — **passthrough natif** : HALex est juste là
  pour l'anonymisation, l'agent pilote l'API complète de la plateforme.

Les deux sont scellées de la même façon :
* elles ne ciblent que les comptes **liés** à l'opaque demandé (ou le compte
  propre du coach) — jamais de compte hors référentiel, jamais d'identifiant
  saisi par l'agent : `?athlete=`, `body.athletes`, `body.group` sont
  **imposés** par le gateway (`src/passthrough.ts`) ;
* la résolution opaque → comptes + le déchiffrement des credentials se font
  en Zone 1 (`src/planner.ts`, `src/passthrough.ts`) ;
* les réponses ne contiennent que l'opaque, le pseudo, le statut et la
  donnée **épurée** — **jamais** d'identifiant externe, de nom réel, de GPS
  ni de secret.
Toutes les autres écritures (suppression de données, changement de
politique, création de fiche, gestion des connexions) restent hors MCP :
elles ne passent que par l'UI Coach / API privée `127.0.0.1`.

### `halex_list_athletes`
- **Description :** Liste les athlètes suivis sous leur identifiant opaque et leur pseudo, ainsi que les plateformes reliées.
- **Entrées :** aucune.
- **Sortie exemple :**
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
- **Description :** Récupère les séances d'un athlète sur une plage de dates, filtrables par plateforme d'origine.
- **Entrées :**
  - `athleteId` (`string`, ex. `"ATH-042"`)
  - `source` (`string`, optionnel, défaut `"all"` — ex. `"trainheroic"`, `"nolio"`, `"all"`)
  - `startDate` (`YYYY-MM-DD`)
  - `endDate` (`YYYY-MM-DD`)
  - `summaryOnly` (`boolean`, défaut `true` — omet le détail série par série pour économiser le contexte LLM)
- **Traitement :** **lecture LIVE** (AUCUNE synchro préalable — la donnée
  vit sur la plateforme) :
  1. Résout `ATH-042` en interne (Zone 1) + les comptes liés de chaque
     source.
  2. Lit les séances **en direct** de la plateforme (Zone 1 →
     `fetchWorkouts` du connecteur) en conservant `source`
     (`"trainheroic"` ou `"nolio"`).
  3. Applique `privacy/filter.ts` : supprime `external_workout_id`, tout PII
     et tout champ non autorisé par `field_exposure_policies`.
  4. Marque `planned: true` les séances à date **future** (le « futur »,
     planifiées, pas encore faites) — dérivé de la date (`date ≥
     aujourd'hui`), **aucune colonne BDD** (HALex n'a pas de moteur de
     migrations). Une séance planifiée par l'agent est **lue** et visible
     ici, sans aucune étape intermédiaire.

### `halex_get_metrics`
- **Description :** Récupère les métriques quotidiennes / readiness d'un athlète par source sur une période.
- **Entrées :**
  - `athleteId` (`string`, ex. `"ATH-042"`)
  - `source` (`string`, optionnel, défaut `"all"`)
  - `days` (`number`, défaut `14`, max `90`)
- **Traitement :** **lecture LIVE** (AUCUNE synchro préalable — la donnée
  vit sur la plateforme) :
  - Lit les métriques **en direct** de la plateforme (Zone 1 →
    `fetchMetrics` du connecteur) sur `days` jours glissants.
  - Ne retourne **que** les clés explicitement autorisées dans
    `field_exposure_policies` pour cet athlète et cette source. Si aucun
    champ métrique n'est activé, retourne une liste vide accompagnée d'une
    note explicite : « masquées par la politique » si la plateforme a
    retourné des valeurs, « aucune valeur retournée par la plateforme »
    sinon (pas de fausse note de politique).

### `halex_get_training_history` — historique d'entraînement (lecture LIVE)
- **Description :** Lit l'**historique d'entraînement complet** du compte
  TrainHeroic **lié à l'athlète** — **au-delà de la fenêtre lue par
  `halex_get_workouts`**, en lecture **LIVE** via l'API native (SDK).
  Complète `halex_get_workouts` (qui lit **en direct** sur la fenêtre
  demandée) : ici, pas de plafond — la fenêtre est **optionnelle**.
  (Les **SÉANCES** ne sont pas un kind : `halex_get_workouts` les lit en
  direct sur la fenêtre demandée.)
- **Trois formes** (`kind`) :
  - `exercise` — l'historique d'**un exercice** (toutes ses occurrences :
    séries/charges/1RM) — `exerciseId` requis ;
  - `records` — **records personnels** (working max + PR / 1RM des
    levées principales) ;
  - `analytics` — **rapport par athlète** — `metric` requis
    (`readiness-athlete`, `training-summary-athlete`, `lift-1rm-history`,
    `working-max-history` ; les deux derniers prennent aussi
    `exerciseId`).
- **Entrées :** `athleteId` (`string`), `source` (`"trainheroic"` — seule
  source avec historique), `kind` (enum ci-dessus), puis selon la forme :
  `startDate`/`endDate` (`YYYY-MM-DD`, optionnels), `exerciseId`
  (`number`), `metric` (`string`), `date`/`dateStart`/`dateEnd`
  (`YYYY-MM-DD`, optionnels).
- **Traitement :** `src/history.ts` (lecteur **scopé par coach**, comme le
  `Planner` / la `PassthroughGateway`) :
  1. résout `ATH-XXX` → compte lié + credentials (Zone 1) ;
  2. lecture LIVE (SDK `@trainheroic-unofficial`) ;
  3. **façonnage** : seule une **whitelist** de champs sportifs franchit
     (jamais d'id externe `teamId` / `programWorkoutId` /
     `savedWorkoutSet…`, jamais de nom réel) ;
  4. **politique par champ** : les **textes libres** (notes de séance /
     par exercice) ne passent que si `workouts.comments` est **exposée**
     (masquage par défaut, comme `halex_get_workouts`) ; le `detail`
     (série par série) n'apparaît que si `workouts.detail` est exposée ;
  5. **épurement** (`src/privacy/scrub.ts`) : filet de sécurité final
     (PII / GPS / secrets / refs d'athlète) sur la charge façonnée.
- **Sortie :** `{athleteId, alias, source, kind, …}` — `exercise`
  (`{id, title, sessions: [{date, sets, best1rm}], personalRecords}`),
  `records` (`{workingMaxes, mainLiftPRs}`), `analytics` (`{metric,
  data}`), ou `note` lisible (source sans historique, compte non lié,
  fenêtre vide). Jamais d'identifiant externe ni de nom réel.
- **Réfus lisible :** source sans historique (ex. Nolio — « pas de
  lecture d'historique »), opaque inconnu, athlète sans compte TrainHeroic
  lié.

### `halex_get_privacy_manifest`
- **Description :** Permet à l'agent IA de savoir quels champs sont actuellement autorisés ou masqués pour un athlète donné, afin d'éviter de redemander des données volontairement bloquées par le coach.
- **Entrées :** `athleteId` (`string`).

### `halex_search_exercises` — bibliothèque d'exercices (lecture)
- **Description :** Recherche floue dans la **bibliothèque** d'exercices
  du compte TrainHeroic **lié à l'athlète** — celle du coach, donc **y
  compris les exercices qu'il y a ajoutés** (la liste reflète l'état
  actuel). Prépare la planification STRUCTURÉE : l'agent « fait le lien »
  nom → `exerciseId`, fait sa proposition au coach, et soumet via
  `halex_plan_workout` (`exercises`) après validation.
- **Entrées :** `athleteId` (`string`), `query` (`string`, ex. « deadlift »),
  `limit` (`number`, défaut 10, max 25).
- **Sortie :** `{athleteId, alias, matches: [{exerciseId, title, units}]}` —
  `units` = unités suivies, **positionnelles** (param 1 puis param 2, ex.
  `["reps", "lb"]` ; param 2 n'est pas toujours la charge). Jamais de nom
  réel ni d'identifiant d'athlète — les ids sont ceux de la bibliothèque
  (nécessaires à l'écriture, pas des ids de comptes).
- **Réfus lisible :** opaque inconnu, ou athlète sans compte TrainHeroic lié.

### `halex_plan_workout` — exception d'écriture documentée
- **Description :** Traduit une demande d'entraînement en écriture vers les
  plateformes **liées** de l'athlète désigné (ex. *« ajoute une sortie de
  10 km pour Faucon »* → planifiée sur Nolio **et/ou** publiée dans le
  calendrier TrainHeroic de l'athlète).
- **Deux formes :**
  - **TEXTE** (pas d'`exercises`) : `sportName` + distance/durée/RPE/
    description. `sportName` **requis** sur Nolio (sport du catalogue,
    résolu vers l'id opaque `spt_…`) ; optionnel sur TrainHeroic (un bloc
    texte sans sport est accepté — ex. récupération/mobilité).
  - **STRUCTURÉE** (`exercises`) : **TrainHeroic uniquement** — exercices
    de la **bibliothèque** (`exerciseId` via `halex_search_exercises`)
    avec séries/reps/poids (scalaire ou **par série**), RPE, et
    `superset` (même libellé = **un bloc** = un superset TH). Nolio la
    refuse sans ambiguïté (« pas de bibliothèque »). La `description`
    devient la **note de séance** (visible par l'athlète).
- **Entrées :**
  - `athleteId` (`string`, ex. `"ATH-042"`)
  - `source` (`"nolio"` | `"trainheroic"` | `"all"`, défaut `all`)
  - `name` (`string`) — titre de la séance
  - `date` (`YYYY-MM-DD`), `time` (`HH:MM`, optionnel)
  - `sportName` (`string`, optionnel — requis TEXTE Nolio, ignoré STRUCTURÉE)
  - `durationMin`, `distanceKm`, `rpe` (0-10), `description` — optionnels
  - `exercises` (tableau optionnel — forme STRUCTURÉE ; `exerciseId`,
    `sets`, `reps`/`weight` scalaire ou tableau, `weightUnit` (« kg »/« lb »,
    défaut « lb »), `rpe`, `instruction`, `superset`, `blockTitle`,
    `blockInstruction`)
  - `dryRun` (`boolean`, optionnel) — **valide SANS rien écrire** : renvoie
    la `preview` de ce qui serait créé (Nolio : `dry_run` de l'API ;
    TrainHeroic : validation des unités contre la bibliothèque, sans
    publication). Symétrique des deux sources.
- **Traitement :** `src/planner.ts` résout `ATH-XXX` → comptes liés
  (Zone 1), déchiffre les credentials (Zone 1), appelle `planWorkout` du
  connecteur (Nolio : `POST /api/v2/planned/trainings/` ; TrainHeroic :
  calendrier « coach-writable » de l'athlète — `buildSession` + `publish`
  du SDK, la même écriture que l'app web TH ; STRUCTURÉE : les blocs sont
  **validés contre la bibliothèque AVANT toute écriture** — échec = rien
  d'écrit, brouillon partiel abandonné). `dryRun: true` → le connecteur
  **valide sans rien écrire** (Nolio : `dry_run` de l'API ; TrainHeroic :
  `resolveExerciseUnits` contre la bibliothèque, sans `buildSession`) et
  renvoie la `preview` (+ `advisories` pour le structuré TH).
- **Sortie :** `{athleteId, alias, results: [{source, ok, message, dryRun?, preview?, advisories?}]}` —
  opaque + pseudo + récapitulatif ; une source en échec ne bloque pas les
  autres. En dry-run : `dryRun: true`, `preview` (ce qui serait créé, jamais d'id
  externe), `advisories` (notes/avertissements de validation — TH structuré).
  Opaque inconnu → erreur sans révéler d'identité. 

### `halex_platform_call` — passthrough natif (exception d'écriture documentée)
- **Principe :** HALex est **juste là pour l'anonymisation**. L'agent
  compose la requête **native** de la plateforme (corps complet, tel que
  documenté par l'API de la plateforme), et le gateway
  (`src/passthrough.ts`) :
  1. résout `ATH-XXX` → compte lié (Zone 1) — ou **compte propre du coach**
     si `athleteId` est omis (scope `/me/`) ;
  2. **impose la cible** : `params.athlete` forcé à l'id externe du compte
     lié (retiré pour le compte propre) ; `body.athletes` forcé à
     `[<id lié>]` pour un ATH-XXX ; `body.group` refusé pour un ATH-XXX
     (réservé au compte propre) ; `athletes` refusé depuis le compte propre —
     l'agent ne peut ni viser ni fuiter un autre compte ;
  3. exécute la requête (`PlatformConnector.passthroughCall`) ;
  4. **épure la réponse** (`src/privacy/scrub.ts`) : PII/GPS/secrets
     masqués systématiquement, références d'athlètes ré-écrites vers
     l'opaque (ou placeholder si le compte n'est pas lié), valeurs de
     métriques filtrées par la politique par champ ;
  5. trace l'appel dans `passthrough_audit` (jamais le corps).
- **Entrées :**
  - `source` (`"nolio"` | `"trainheroic"`)
  - `athleteId` (optionnel — omis = compte propre du coach)
  - `method` (`"GET"` | `"POST"` | `"PATCH"` | `"DELETE"`)
  - `path` (ex. `/planned/trainings/` — barre finale Nolio)
  - `params` (optionnel — `limit`, `date_from`, `with_description_html`…)
  - `body` (corps JSON **natif**, tel que documenté par l'API)
- **Sortie :** `{ source, target, status, data, privacy?: { masked } }` —
  `data` est la réponse de la plateforme **épurée** ; `privacy.masked`
  liste les catégories épurées. Réponse > 120 000 caractères → réponse
  tronquée (note + aperçu) : affiner la requête (`limit`, dates,
  `starting_after`).
- **Fonctionnalités natives accessibles (Nolio API v2) :**
  - `POST /planned/trainings/` avec la **structure `workout` complète** —
    nœuds `step` / `repeat` / `exercise` / `superset` / `emom` /
    `for_time` / `amrap`, cibles `raw` (pace `"4:15"` unit `"/km"`,
    watts, RIR), `zone`, `metric` (% d'une métrique), `rpe` : le
    wrapper ciblé `halex_plan_workout` ne porte que les champs
    normalisés (pas de structure d'intervalles ni de cibles d'allure) ;
    avec le passthrough, le découpage 10'/15'/5' et les cibles
    pace/zone/RPE transitent directement dans le corps natif ;
  - `PATCH` / `DELETE` `/planned/trainings/{id}/` (renvoyer `revision`
    via `If-Match`), `dry_run: true` pour valider un corps **sans écrire** ;
  - catalogues `GET /sports/`, `GET /library/exercises/`,
    `GET /metrics/items/` ; récurrence (`recurrence`) ;
  - tout endpoint de l'API v2, à l'épreuve du pare-feu (la cible reste
    imposée, la réponse reste épurée).
- **TrainHeroic :** passthrough non implémenté (pas d'API publique
  documentée — les appels passent par le SDK officiel
  `@trainheroic-unofficial`) — refus explicite ; les lectures passent par
  `halex_get_workouts` / `halex_get_metrics` (lecture LIVE).
- **Éthique d'écriture :** le coach est le seul à autoriser ; chaque
  passthrough est audité (`passthrough_audit`) ; le pare-feu s'applique
  aux lectures **comme** aux écritures.

---

## 4. Exemples d'Usage Côté Coach (Claude / Hermes)
- *« Liste mes athlètes disponibles et leurs sources connectées. »* → appelle `halex_list_athletes`.
- *« Donne-moi les séances TrainHeroic de ATH-042 sur les 2 dernières semaines. »* → appelle `halex_get_workouts(athleteId: "ATH-042", source: "trainheroic", ...)`.
- *« Compare la charge muscu (TrainHeroic) et le volume course (Nolio) de Faucon ce mois-ci. »* → appelle `halex_get_workouts(athleteId: "ATH-042", source: "all", ...)`.
- *« Ajoute une sortie de 10 km d'endurance pour Faucon jeudi à 7h, RPE 5. »* → appelle `halex_plan_workout(athleteId: "ATH-042", source: "all", name: "Sortie 10 km endurance", date: <jeudi>, time: "07:00", sportName: "Course", distanceKm: 10, rpe: 5)` ; l'agent relaie le `results` (quelle source a reçu la séance, ou pourquoi elle a été refusée).
- *« Programme une séance de squat pour Faucon : 5 × 5 à 100/102.5/105, plus un superset gainage. »* → workflow STRUCTURÉE : `halex_search_exercises(athleteId: "ATH-042", query: "squat")` pour « faire le lien » nom → `exerciseId` → **l'agent fait sa proposition au coach** (exercice, charges, supersets) → le coach valide → `halex_plan_workout(athleteId: "ATH-042", source: "trainheroic", name: "Squat", date: <date>, exercises: [{ exerciseId, sets: 5, reps: 5, weight: [100, 102.5, 105], weightUnit: "lb" }, { …, superset: "Gainage" }])` ; la séance STRUCTURÉE apparaît dans le calendrier TrainHeroic de l'athlète (exercices, séries, poids par série — pas un simple texte).
- *« Avant de publier, montre-moi ce que cette séance de squat **créerait** pour Faucon. »* → `halex_plan_workout(athleteId: "ATH-042", source: "trainheroic", name: "Squat", date: <date>, exercises: […], dryRun: true)` : l'agent relaie `results[].preview` (ce qui serait créé) et `advisories` (validation), **sans rien écrire** — puis, après validation du coach, il re-soumet **sans** `dryRun` (publication réelle).
- *« Programme un intervalle 10' / 15' / 5' avec allure pour Faucon jeudi »* → appelle `halex_platform_call(source: "nolio", athleteId: "ATH-042", method: "POST", path: "/planned/trainings/", body: { name, date_start, sport, workout: [ {kind:"step", targets:[{type:"zone"}]}, {kind:"repeat", times:4, steps:[…]}, … ] })` : le corps natif (nœuds `workout`, cibles pace/zone) transite **intact** à part la cible imposée par HALex ; pour valider le corps d'abord : `dry_run: true` dans le corps.

---

## 5. Authentification — Clé MCP par Coach

**Multi-coach : la clé Bearer EST l'identité du coach.** `/mcp` exige
TOUJOURS l'en-tête `Authorization: Bearer <clé>` sur **tous** les frames
(POST / GET / DELETE) — sinon 401 + `WWW-Authenticate: Bearer`. La clé
n'est pas un simple secret partagé : elle **résout le `coach_id`**
(recherche par **SHA-256** — le plaintext n'est JAMAIS stocké,
comparaison en temps constant) et le serveur construit les instances
pare-feu / planification / passthrough **scopées à ce coach** :

- **La clé du coach A ne voit que les `ATH-XXX` de A** (référentiel,
  politique de champs, passthrough compris). Un code absent du
  référentiel du coach (ex. l'`ATH-002` de A vu par la clé de B) est
  **inconnu** — erreur sans fuite d'identité.
- **Aucun effet sur le MCP STDIO** (`npm run mcp`, Hermes Agent) :
  processus local, aucun réseau — le coach y est désigné par
  `HALEX_MCP_COACH` (cf §2), pas par une clé.
- L'auth UI coach (username + mot de passe + MFA) ne s'applique **pas**
  à `/mcp` : c'est une clé indépendante (l'agent ne porte pas la session
  du coach).
- **Un compte désactivé est refusé** (401, pas de distinction).

**Origine de la clé :**
- **Coachs créés par l'admin** : une clé est **générée** à la création et
  affichée **UNE SEULE FOIS** (`POST /api/v1/admin/coaches`) — à
  transmettre hors bande.
- **Auto-service** : chaque coach peut **réinitialiser SA clé**
  (`POST /api/v1/auth/mcp-key`) — l'ancienne est immédiatement morte.
  L'admin peut aussi réinitialiser n'importe quelle clé
  (`POST /api/v1/admin/coaches/:id/mcp-key`).

### Configuration côté Claude (compatible)

URL publique : `https://<domaine>/halex/mcp` (l'app vit
sous `/halex` — le préfixe est retiré par Caddy avant le proxy, cf
`Caddyfile` ; TLS géré par Caddy, cf `docs/architecture.md` §6 — la clé
est la MÊME en HTTP ou HTTPS). Le port 3400 n'est plus publié :
l'unique entrée est HTTPS via Caddy.

`<clé>` = la **clé MCP du coach** que l'agent doit représenter : celle
générée par l'admin à la création du compte, ou celle posée par
l'auto-service (`POST /api/v1/auth/mcp-key`).

**claude.ai (web)** — *bêta, org par org* : *Customize → Connectors →
Add custom connector* → **No sign-in** → section **Request headers** :
name `Authorization`, value `Bearer <clé>`. Si la section
*Request headers* n'apparaît pas, ton organisation n'a pas encore la
bêta — utiliser **Claude Code** / **Claude Desktop** ci-contre
(non-bêta, toujours disponibles).

**Claude Desktop** (`claude_desktop_config.json` — Developer →
*Edit Config*) :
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
(le JSON accepte aussi l'indirection env : `"Authorization":
"${HALEX_MCP_KEY}"` + `"env": { "HALEX_MCP_KEY": "…" }` — le secret brut
ne figure pas dans le fichier de config.)

**Claude Code** (CLI) :
```bash
claude mcp add --transport http --header "Authorization: Bearer <clé>" halex https://<domaine>/halex/mcp
```

**MCP SDK (TypeScript)** — `requestInit` :
```ts
new StreamableHTTPClientTransport(new URL("https://<domaine>/halex/mcp"), {
  requestInit: { headers: { authorization: `Bearer ${key}` } },
});
```

**Variante STDIO** (Claude sur l'hôte de déploiement, ou machine avec le CLI Docker) :
pas de clé, pas de réseau — Claude lance le serveur dans le conteneur. Le
processus **représente UN coach** : `HALEX_MCP_COACH=<username>` dans le
`.env` (absente + exactement 1 coach actif ⇒ implicite ; plusieurs ⇒
refus de démarrage) :
```bash
claude mcp add halex -- docker compose -f /chemin/projet/HALex/docker-compose.yml exec -T halex npm run mcp
```
(le `-T` est important : pas de TTY, sinon le tube stdin de Claude n'est
pas branché.)
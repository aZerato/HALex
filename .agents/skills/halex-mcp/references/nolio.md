# Nolio — garde-fous & exemples

Nolio est une source de **course / cardio** (sports GPS) — et de **force**
(structurée, via la bibliothèque `exf_…`). C'est la source qui porte le
**passthrough** vers l'API v2 complète.

## Lecture

- `halex_get_workouts(source: "nolio")` → `summary.type: "training"`, avec
  `sport`, `distance_km`, `duration_min`, `rpe`. `planned: true` sur les
  séances futures.
- `halex_get_metrics(source: "nolio")` → `rpe` (standard), plus `hrv_rmssd`,
  `resting_hr`, `sleep_quality`, `fatigue`, `body_weight` (**masquées par
  défaut** — voir le manifeste avant de les citer).
- `halex_get_training_history` sur Nolio → **refus explicite** « source sans
  historique ». Normal : l'historique structuré est un privilège TrainHeroic.

## Planification (`halex_plan_workout`)

- `sportName` est **requis** (TEXTE **et** STRUCTURÉE) — résolu vers l'id
  opaque du sport (ex. « Course », « Cyclisme »). Une demande sans `sportName`
  est refusée.
- **TEXTE** (sans `exercises`) : `distanceKm` / `durationMin` / `rpe` /
  `description` portent le contenu.
- **STRUCTURÉE** (force, avec `exercises`) : chaque exercice porte
  `nolioExerciseId` (`exf_…`, résolu par `halex_search_exercises` source
  `nolio`) + `reps` (ou `primary`+`primaryUnit`) + `sets`/`weight`/`rest`.
  Corps `workout: [{ kind: "exercise", exercise, sets, reps, … }]`.
  **Validée contre le catalogue** `GET /library/exercises/` AVANT écriture
  (échec = rien d'écrit).
- **`dryRun: true`** = **`dry_run: true` natif** — l'API valide le corps SANS
  l'écrire. `preview` + `advisories` (structurée). Montrer, confirmer,
  resoumettre.

## Bibliothèque (`halex_search_exercises`, source `nolio`)

- **Catalogue** `GET /library/exercises/` du compte (ids `exf_…`).
- Recherche par **nom uniquement** (Nolio n'expose PAS de groupes
  musculaires — seulement Work/Load/Tempo/Laterality).
- Renvoie `{ title, nolioExerciseId }`. C'est le `nolioExerciseId` qu'on pose
  dans `halex_plan_workout` (`exercises`).

## Passthrough (`halex_platform_call`) — le vrai levier Nolio

C'est ici que la structure complète de séance vit (pas dans
`halex_plan_workout`). La cible est imposée à l'athlète demandé.

- **Lire** : `GET /planned/trainings/`, `GET /real/trainings/` — les pages
  sont **portées sur l'athlète ciblé** : l'API réelle n'est **pas fiable** sur
  `?athlete=` (même page avec ou sans le paramètre), HALex re-applique la
  portée **côté client** — jamais les séances d'un autre athlète, ni celles
  du coach propre sous un `ATH-XXX`.

- **Créer** : `POST /planned/trainings/` avec `body` Nolio natif
  (`name`, `date_start`, `sport`, `workout: [...]`).
- **Structure `workout`** (v2) : `step`, `repeat`, `exercise`, `superset`,
  `emom`, `for_time`, `amrap`, cibles `raw` / `pace` / `watts` / `zone` /
  `metric` / `RPE`. C'est ce qui permet un intervalle 10'/15'/5' ou un EMOM.
- **Dry-run natif** : `dry_run: true` dans le corps — l'API valide le corps
  **sans l'écrire**. À utiliser **avant** chaque `POST` réel (même rituel que
  `halex_plan_workout` : montrer, confirmer, soumettre).
- **Modifier / supprimer** : `PATCH` / `DELETE` (avec `If-Match`).
- **Catalogues** : `GET /sports/`, `GET /library/exercises/`,
  `GET /metrics/items/` — pour résoudre les noms avant d'écrire.
- **Récurrence** : supportée (récurrence de la séance).

## Exemples

**Lecture :** « les sorties de Faucon ce mois-ci » →
`halex_get_workouts(athleteId, source: "nolio", startDate, endDate)`.

**Planification TEXTE :** « ajoute une sortie de 10 km pour Faucon jeudi à 7 h,
RPE 5 » → `halex_plan_workout(athleteId, source: "nolio", name: "Sortie 10 km
endurance", date: <jeudi>, time: "07:00", sportName: "Course", distanceKm: 10,
rpe: 5)`. **D'abord `dryRun: true`**, confirmer, puis resoumettre.

**Planification STRUCTURÉE (intervals / EMOM) :** « programme un intervalle
10'/15'/5' avec allure pour Faucon » → `halex_platform_call(source: "nolio",
athleteId, method: "POST", path: "/planned/trainings/", body: { name,
date_start, sport, workout: [...] })`, **`dry_run: true`** d'abord, confirmer,
puis soumettre sans `dry_run`.

**Planification STRUCTURÉE (force) :** « programme 3×8 squat à 60 kg pour
Faucon » → d'abord `halex_search_exercises(athleteId, source: "nolio",
query: "squat")` (→ `nolioExerciseId`), confirmer, puis
`halex_plan_workout(athleteId, source: "nolio", name: "Squat 3×8", date,
sportName: "Force", exercises: [{ nolioExerciseId, sets: 3, reps: 8, weight: 60,
weightUnit: "kg" }])`, **`dryRun: true`** d'abord (→ `preview` + `advisories`),
confirmer, resoumettre.

**Ce qu'il ne faut PAS faire :**
- Poser un `nolioExerciseId` **inconnu du catalogue** → refus (validé AVANT
  écriture — rien d'écrit) ; résolvez-le par `halex_search_exercises` source
  `nolio` d'abord.
- Envoyer `reps` **et** `primary` sur le même exercice → refus (mutuellement
  exclusifs).
- Omettre `sportName` (TEXTE **ou** STRUCTURÉE) → refus.
- Traiter le refus « source sans historique » comme une erreur → c'est
  attendu sur Nolio.

# Nolio — garde-fous & exemples

Nolio est une source de **course / cardio** (sports GPS). La planification y est
en forme **TEXTE** (pas d'exercices structurés). C'est la source qui porte le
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

- **Forme TEXTE uniquement.** `sportName` est **requis** (résolu vers l'id
  opaque du sport, ex. « Course », « Cyclisme »). Une demande sans `sportName`
  est refusée.
- La forme **STRUCTURÉE** (`exercises`) est **refusée** sur Nolio — le message
  le dit. Ne pas l'essayer : passer par `halex_platform_call` si besoin
  (ci-dessous).
- `distanceKm` / `durationMin` / `rpe` / `description` portent le contenu.

## Passthrough (`halex_platform_call`) — le vrai levier Nolio

C'est ici que la structure complète de séance vit (pas dans
`halex_plan_workout`). La cible est imposée à l'athlète demandé.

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

**Ce qu'il ne faut PAS faire :**
- Appeler `exercises` dans `halex_plan_workout` sur Nolio → refus ; le
  passthrough est le bon chemin pour du structuré.
- Omettre `sportName` sur une planification TEXTE → refus.
- Traiter le refus « source sans historique » comme une erreur → c'est
  attendu sur Nolio.

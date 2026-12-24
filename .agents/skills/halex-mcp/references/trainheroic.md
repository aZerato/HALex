# TrainHeroic — garde-fous & exemples

TrainHeroic est la source de **musculation / force** : c'est la seule qui
porte la planification **STRUCTURÉE** (`exercises` : séries, reps, temps,
distance, poids) **et** l'historique (`halex_get_training_history`).

## Le modèle d'un exercice (à retenir)

Une série = **2 slots positionnels**, pas 3 :

- **Slot primaire** : `reps` (répétitions) **OU** `primary` + `primaryUnit`
  (temps « sec », distance « m »/« mi »/…). `reps` et `primary` sont
  **mutuellement exclusifs**.
- **Slot secondaire** : `weight` (+ `weightUnit`, défaut « lb »).

Donc : rep + poids → `reps` + `weight`. Temps seul → `primary`/`primaryUnit`.
Poids + temps (Farmer's Carry) → `primary`/`primaryUnit` + `weight`.
« rep **et** poids **et** temps » sur un seul exercice est **impossible**
(2 slots max) — le temps remplace l'un des deux.

`primaryUnit` est **requis** avec `primary`. L'unité attendue est celle de la
bibliothèque : `halex_search_exercises` renvoie `units` **positionnelles**
(ex. `["reps","lb"]`, `["sec",null]`) — à indiquer via `primaryUnit` (slot 1)
et `weightUnit` (slot 2). Le SDK **lève avant d'écrire** si l'unité est
inconnue ou ambigüe (ex. `sec`/`in`) et n'est pas le défaut de l'exercice.

## Le workflow STRUCTURÉ (toujours)

1. **`halex_search_exercises(athleteId, query)`** → « fait le lien » nom →
   `exerciseId`. La bibliothèque est celle du **coach** (y compris les
   exercices qu'il y a ajoutés). Résoudre **chaque** exercice.
2. **Composer la proposition** : `exercises[]` avec `exerciseId`, `sets`,
   `reps` (ou `primary`/`primaryUnit`), `weight`, `rpe`, et `superset` (même
   libellé = un bloc, ex. un superset gainage).
3. **`dryRun: true`** : HALex valide les unités contre la bibliothèque
   **sans publier** et renvoie `preview` + `advisories` (notes/avertissements
   de validation).
4. **Confirmer** la preview au coach.
5. **Resoumettre** sans `dryRun` → publication dans le calendrier de l'athlète
   (visible dans son app).

## Garde-fous

- **`exercises` sans `exerciseId` résolu** = refus. Toujours passer par
  `halex_search_exercises` avant.
- **`reps` + `primary`** ensemble → refus (un seul slot primaire).
- **`primary` sans `primaryUnit`** → refus (l'unité du slot primaire est
  requise).
- **Passthrough `halex_platform_call` non implémenté** sur TrainHeroic —
  utiliser les outils dédiés (pas de passthrough).
- La forme **TEXTE** (pas d'`exercises`) est acceptée (bloc texte libre : titre
  + note) — `sportName` optionnel ici.
- **Lecture :** `halex_get_workouts(source: "trainheroic")` →
  `summary.type: "strength"`, `main_lift`. `halex_get_metrics` → **RPE seul**
  (pas de `free_text` ni de `body_weight` sur le chemin réel).
- **`halex_get_training_history`** : `kind: "exercise"` (`exerciseId` requis),
  `kind: "records"`, `kind: "analytics"` (`metric` requis). C'est la **seule**
  source à l'historique. `analytics` = rapport **par athlète** : les
  colonnes d'identité (User Id, prénoms/noms) du rapport brut sont **retirées
  avant Zone 2** — aucun id externe, aucun nom réel à citer.

## Exemples

**Squat (rep + poids, charge progressive) :** « programme une séance de squat
pour Faucon : 5 × 5 à 100/102.5/105, plus un superset gainage » →
`halex_search_exercises` pour le squat et l'exercice de gainage →
`halex_plan_workout(athleteId, source: "trainheroic", name: "Squat structuré",
date, exercises: [
  { exerciseId: <squat>, sets: 5, reps: 5, weight: [100, 102.5, 105], weightUnit: "lb" },
  { exerciseId: <gainage>, sets: 3, reps: 8, rpe: 8, superset: "Accessoires" }
])`, **`dryRun: true`** d'abord, `preview` + `advisories`, confirmer, resoumettre.

**Temps (plancher) :** « ajoute 3 × 45 s de planche » →
`{ exerciseId: <plank>, sets: 3, primary: 45, primaryUnit: "sec" }`.

**Farmer's Carry (poids + temps) :** `{ exerciseId: <carry>, sets: 3,
primary: 60, primaryUnit: "sec", weight: 45 }`.

**Distance :** « footing 5 miles » → `{ exerciseId: <run>, primary: 5,
primaryUnit: "mi" }` (l'unité doit être celle de la bibliothèque — `units[0]`).

**Ce qu'il ne faut PAS faire :**
- Soumettre une STRUCTURÉE sans avoir résolu les `exerciseId` par
  `halex_search_exercises`.
- Mélanger `reps` et `primary` sur le même exercice.
- Poser `primary` sans `primaryUnit`.
- Attendre un passthrough TrainHeroic (non implémenté) — rester sur
  `halex_plan_workout` / `halex_get_training_history`.
- Traiter les `advisories` du dry-run comme du bruit : c'est là que le SDK
  signale une unité posée hors du défaut de l'exercice.

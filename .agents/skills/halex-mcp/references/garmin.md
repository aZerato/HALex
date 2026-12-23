# Garmin — garde-fous & exemples

Garmin est la source de **GPS / cardio + métriques quotidiennes**. Son point
critique : **deux modes d'auth, des droits différents**.

| Mode | Droits | Quand |
| --- | --- | --- |
| **clé API** (Personal API) | **LECTURE SEULE** (100 % GET) | la clé est celle de l'athlète |
| **SSO** (e-mail+mdp, **ou** SSO sans mdp) | **LECTURE + ÉCRITURE** (planification) | le compte Garmin de l'athlète, rattaché à la fiche |

**La clé API est en lecture seule.** `halex_plan_workout` et
`halex_platform_call` renvoient un **refus explicite** (« la clé API est en
lecture seule ») — ce n'est pas une erreur à retenter, c'est le contrat.
Seul le **mode SSO** écrit.

## Lecture (parité des deux modes)

- `halex_get_workouts(source: "garmin")` → **les deux modes lisent la même
  surface** : les **activités réalisées** (passées, AVEC leurs dates) **et**
  les **séances planifiées** (courantes/futurs, AVEC leurs dates — celles
  créées par `planWorkout`). `summary.type` = sport, `duration_min`.
  `planned: true` sur les séances futures.
- `halex_get_metrics(source: "garmin")` → `steps`, `calories`, `stress`
  (standard), plus `hrv_rmssd`, `resting_hr`, `sleep`, `body_battery`,
  `body_weight` (**masquées par défaut** — lire le manifeste avant de les citer).
- `halex_get_training_history` sur Garmin → **refus explicite** « source sans
  historique ». Normal.

## Planification (`halex_plan_workout`)

- **Mode SSO uniquement** — refus explicite sur clé API.
- **Forme TEXTE uniquement** : `name` + `sportName` + `durationMin`
  (± `distanceKm`/`rpe`/`description`). La forme **STRUCTURÉE**
  (`exercises`) est **refusée** — seule la forme TEXTE (nom + sport +
  durée/distance) est portée.
- `sportName` est résolu vers le type de sport Garmin : « Course »/running,
  « Cyclisme »/cycling, « Natation », « Muscu »/force, « Cardio », « Yoga »,
  « Pilates », « HIIT », « Multi », « Mobilité » (sinon `other`). Sans
  `sportName` → `cardio_training`.
- Le `date` (YYYY-MM-DD) est requis : c'est la date à laquelle la séance
  atterrit dans l'agenda.
- **`dryRun: true`** : HALex construit la preview **côté HALex** (l'API Garmin
  n'a pas de `dry_run` natif) — rien d'écrit. Montrer, confirmer, resoumettre.

## Passthrough (`halex_platform_call`)

- **Mode SSO uniquement** — refusé pour la clé API.
- **Toujours refusé sans `athleteId`** : pas de « compte propre » Garmin, il
  faut nommer l'ATH-XXX.
- Requête native `Bearer <access_token>` sur `connectapi.garmin.com` —
  **toutes les fonctionnalités du compte rattaché**. La réponse est **épurée**
  avant Zone 2 (GPS/PII/credentials jamais renvoyés).

## Exemples

**Lecture :** « qu'a fait Faucon cette semaine sur Garmin ? » →
`halex_get_workouts(athleteId, source: "garmin", startDate, endDate)` —
retourne les sorties **réalisées** (passées) **et** les **séances planifiées**
(futurs), avec dates.

**Métries readiness :** « comment il récupère ? » → d'abord
`halex_get_privacy_manifest(athleteId)` (vérifier `metrics.sleep`,
`metrics.resting_hr`, `metrics.hrv_rmssd` exposées), puis
`halex_get_metrics(athleteId, source: "garmin", days: 14)`.

**Planification SSO (TEXTE) :** « programme une sortie de 10 km pour Faucon le
<date> » → `halex_plan_workout(athleteId, source: "garmin", name: "Sortie 10 km
endurance", date, sportName: "Course", durationMin: 55)`, **`dryRun: true`**
d'abord (preview du template + agenda, rien d'écrit), confirmer, resoumettre.

**Passthrough SSO :** une lecture/écriture hors périmètre structuré sur le
compte rattaché → `halex_platform_call(source: "garmin", athleteId: <ATH-XXX>,
method, path)`.

**Ce qu'il ne faut PAS faire :**
- Planifier sur une fiche au **mode clé API** → refus ; le SSO est requis.
- Envoyer `exercises` (STRUCTURÉE) sur Garmin → refus ; forme TEXTE uniquement.
- Construire un passthrough **sans `athleteId`** → refus (pas de compte
  propre Garmin).
- Traiter le refus « clé API en lecture seule » comme une erreur → c'est le
  contrat du mode, pas un bug.
- Attendre du GPS / des coordonnées dans une réponse → **jamais** (épuré).

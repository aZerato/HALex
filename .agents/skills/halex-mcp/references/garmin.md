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
- **Deux formes :**
  - **TEXTE** (sans `exercises`) : `name` + `sportName` + `durationMin`
    (± `distanceKm`/`rpe`/`description`). `sportName` résolu vers le type de
    sport Garmin (Course/Cyclisme/Natation/Muscu-Force/Cardio/Yoga/Pilates/
    HIIT/Multi/Mobilité, sinon `other` ; sans `sportName` → `cardio_training`).
  - **STRUCTURÉE** (force, avec `exercises`) : chaque exercice porte
    `garminExercise: { category, exerciseName }` (résolu par
    `halex_search_exercises` source `garmin`) + `reps` (ou `primary`+`primaryUnit`)
    + `sets`/`weight`/`rest`. **Validée contre le catalogue EMBARQUÉ** AVANT
    écriture (échec = rien d'écrit) ; sport `strength_training`.
- Le `date` (YYYY-MM-DD) est requis : c'est la date à laquelle la séance
  atterrit dans l'agenda.
- **`dryRun: true`** : HALex construit la preview **côté HALex** (l'API Garmin
  n'a pas de `dry_run` natif) — `preview` + `advisories` (structurée), rien
  d'écrit. Montrer, confirmer, resoumettre.

## Bibliothèque (`halex_search_exercises`, source `garmin`)

- **Catalogue EMBARQUÉ** (statique, zéro réseau — même surface clé API et SSO) :
  recherche par **nom ET groupe musculaire** (« quadriceps », « pectoraux », …).
- Renvoie `{ title, garminExercise: { category, exerciseName }, muscles,
  isBodyWeight, counterpart? }`. C'est le `garminExercise` qu'on pose dans
  `halex_plan_workout` (`exercises`).

## Passthrough (`halex_platform_call`)

- **Mode SSO uniquement** — refusé pour la clé API.
- **Toujours refusé sans `athleteId`** : pas de « compte propre » Garmin, il
  faut nommer l'ATH-XXX.
- Requête native `Bearer <access_token>` sur `connectapi.garmin.com` —
  **toutes les fonctionnalités du compte rattaché**. La réponse est **épurée**
  avant Zone 2 (GPS/PII/credentials jamais renvoyés).
- **Endpoints profil/dispositif BLOQUÉS PAR DÉFAUT :**
  `/userprofile-service/…` (socialProfile, user-settings : naissance, sexe,
  poids, taille, sommeil) et `/device-service/deviceregistration/…` (n° de
  série, `deviceId`, `registrationId`) — la réponse revient **entièrement
  masquée** (note « Réponse bloquée par défaut ») : 100 % PII/identifiants,
  aucune valeur coaching — ne pas les viser.
- Les autres réponses sont épurées **par clé** : nom complet du propriétaire
  (`ownerFullName`/`fullname`), id du profil (`userProfileId`, `garminGUID`),
  photos de profil, n° de série des capteurs, GPS — jamais renvoyés.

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

**Planification SSO (STRUCTURÉE / force) :** « programme 3×8 squat à 60 kg
pour Faucon » → d'abord `halex_search_exercises(athleteId, source: "garmin",
query: "squat")` (→ `garminExercise: { category, exerciseName }`), confirmer,
puis `halex_plan_workout(athleteId, source: "garmin", name: "Squat 3×8", date,
exercises: [{ garminExercise, sets: 3, reps: 8, weight: 60, weightUnit: "kg" }])`,
**`dryRun: true`** d'abord (→ `preview` + `advisories`, rien d'écrit),
confirmer, resoumettre.

**Passthrough SSO :** une lecture/écriture hors périmètre structuré sur le
compte rattaché → `halex_platform_call(source: "garmin", athleteId: <ATH-XXX>,
method, path)`.

**Ce qu'il ne faut PAS faire :**
- Planifier sur une fiche au **mode clé API** → refus ; le SSO est requis.
- Poser une `garminExercise` **inconnue du catalogue** → refus (validée AVANT
  écriture — rien d'écrit) ; résolvez-la par `halex_search_exercises` source
  `garmin` d'abord.
- Envoyer `reps` **et** `primary` sur le même exercice → refus (mutuellement
  exclusifs).
- Construire un passthrough **sans `athleteId`** → refus (pas de compte
  propre Garmin).
- Traiter le refus « clé API en lecture seule » comme une erreur → c'est le
  contrat du mode, pas un bug.
- Viser un endpoint **profil/dispositif** (`/userprofile-service/…`,
  `/device-service/deviceregistration/…`) → réponse bloquée par défaut
  (100 % PII/identifiants) ; ce n'est pas une erreur à retenter.
- Attendre du GPS / des coordonnées dans une réponse → **jamais** (épuré).

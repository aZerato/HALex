---
name: HALex MCP
description: Utiliser le serveur MCP HALex (outils halex_*) pour lire les entraînements d'athlètes (séances, métriques, historique), planifier des séances (reps, temps, distance, poids) et faire du passthrough — Nolio, TrainHeroic, Garmin. À charger pour toute question de coaching via HALex.
---

# HALex MCP — guide d'utilisation

Le serveur MCP HALex expose les données d'entraînement d'athlètes, sous leur
identifiant opaque (`ATH-XXX`), leur pseudo, et par source
(`nolio`, `trainheroic`, `garmin`, ou `all`).

**Le serveur est en lecture seule par conception.** Les seules 2 écritures :
`halex_plan_workout` (planification) et `halex_platform_call`
(passthrough natif). Toutes les autres écritures (suppression, confidentialité,
connexions, fiches) sont réservées à l'interface Coach — l'agent ne les a pas
et ne les obtiendra pas.

## Règles d'or

1. **Commencer par `halex_list_athletes`.** Ne jamais deviner un `athleteId` :
   résoudre le pseudo vers `ATH-XXX` et vérifier ses `linkedSources` avant tout
   appel. Un pseudo de la mémoire de la conversation n'est pas un id : relire.
2. **Une source par requête, sauf demande explicite.** « les séances de Faucon »
   → `source: "all"` ; « le muscu de Faucon » → `"trainheroic"`. Ne pas mélanger
   les sources entre elles sans y être invité.
3. **Lecture LIVE, sans synchronisation.** `halex_get_workouts` /
   `halex_get_metrics` / `halex_get_training_history` lisent la plateforme en
   direct. Le drapeau `planned: true` marque les séances futures — pas à
   distinguer côté agent.
4. **Respecter le pare-feu de confidentialité.** On ne reçoit que les champs
   que le coach a exposés. Un champ vide ou masqué est une **décision**
   (politique), pas une erreur : ne pas retenter, ne pas contourner. Avant de
   demander des données sensibles (sommeil, HRV, poids, notes d'athlète), lire
   `halex_get_privacy_manifest` — si le champ n'est pas exposé, ne pas le
   demander.
5. **Jamais de PII, de GPS, d'id externe — et ne jamais les demander.** Les
   outils le garantissent ; ne pas les citer non plus (noms réels,
   coordonnées, `external_*`, identifiants de comptes).
6. **`summaryOnly: true` par défaut sur `halex_get_workouts`.** Passer à `false`
   seulement quand le détail série par série est vraiment requis (volume,
   revue de charges) — c'est couteux en contexte.
7. **Écrire uniquement via `halex_plan_workout` ou `halex_platform_call`.**
   Toute planification qui ne passe pas par ces outils est une erreur.
8. **Toujours dry-run avant écriture** (workflow ci-dessous).
9. **`results[]` est par source / par compte.** Un échec d'une source ne
   bloque pas les autres : lire chaque `message` et reporter le refus
   explicite (« la clé API est en lecture seule ») comme tel — c'est une
   information utile pour le coach, pas un bug à retenter.

## Avant ÉCRITURE (obligatoire)

1. `halex_plan_workout` avec **`dryRun: true`** — chaque `results[]` porte
   `preview` (et `advisories` pour la planification **STRUCTURÉE** —
   TrainHeroic, Garmin ou Nolio).
2. **Présenter la preview au coach et obtenir sa confirmation explicite**
   avant de resoumettre la MÊME requête sans `dryRun`.
3. « Montre d'abord ce que ça créerait » = le dry-run : le soumettre, ne rien
   écrire.

## Workflow de LECTURE

- **Séances :** `halex_get_workouts(athleteId, startDate, endDate, source?)`.
  Fenêtre non spécifiée : 30 jours ou la période demandée. Les séances futures
  rentrent avec `planned: true`. Fenêtre couvre le passé **et** le futur sur
  toutes les sources (Garmin : activités réalisées + séances planifiées, avec
  leurs dates).
- **Métriques / readiness :** `halex_get_metrics(athleteId, source?, days?)`
  (défaut 14 j, max 90 j). Une réponse vide avec une note « masquées par la
  politique » est normal — c'est ce que dit le manifeste.
- **Historique (TrainHeroic uniquement) :** `halex_get_training_history` —
  `kind: "exercise"` (un exercice, `exerciseId` requis), `kind: "records"`
  (records perso), `kind: "analytics"` (rapports par athlète). Sur
  Nolio/Garmin : refus explicite « source sans historique » — normal, ne pas
  retenter.

## Workflow de PLANIFICATION

- **TEXTE** (pas d'`exercises`) : « ajoute une sortie de 10 km pour X » →
  `halex_plan_workout(..., name, date, sportName, distanceKm/durationMin, rpe?)`.
  `sportName` requis sur Nolio (TEXTE **et** STRUCTURÉE), optionnel sur
  TrainHeroic, ignoré pour une STRUCTURÉE Garmin.
- **STRUCTURÉE** (`exercises`) : **TrainHeroic / Garmin / Nolio** — chaque
  exercice porte sa référence de source (via `halex_search_exercises` avec la
  bonne `source`) : `exerciseId` (TH) / `garminExercise` (Garmin) /
  `nolioExerciseId` (Nolio) — validée contre le catalogue AVANT écriture. Lire
  `references/trainheroic.md` / `garmin.md` / `nolio.md`.
- **Date :** `date` (YYYY-MM-DD) est requis. « jeudi » → résoudre la vraie date ;
  si ambigu (cette semaine / la semaine prochaine), confirmer.
- **Garde-fous par plateforme** (ce qui est accepté, refusé, le passthrough) :
  `references/nolio.md`, `references/trainheroic.md`, `references/garmin.md`.

## Passthrough (`halex_platform_call`)

Dernier recours pour ce que les outils structurés ne couvrent pas :
- **Nolio :** l'API v2 complète (`POST /planned/trainings/` avec structure
  `workout` complète, `dry_run: true`, `PATCH`/`DELETE`, catalogues, récurrence).
- **TrainHeroic :** passthrough **non implémenté** — utiliser les outils dédiés.
- **Garmin :** **mode SSO uniquement** — refusé pour la clé API, et toujours
  refusé sans `athleteId` (pas de « compte propre » Garmin : nommer l'ATH-XXX).
- La cible est **imposée** par HALex : la requête ne peut toucher que le compte
  de l'athlète demandé. Ne jamais construire une requête qui vise un autre
  compte ou un groupe.
- **Nolio :** les lectures (`GET /planned/trainings/`, `GET /real/trainings/`)
  sont **portées sur l'athlète ciblé** — l'API n'est pas fiable sur `?athlete=`,
  HALex re-épure **côté client** : jamais les séances d'un autre athlète.
- **Garmin :** les endpoints **profil** (`/userprofile-service/…`) et
  **dispositif** (`/device-service/deviceregistration/…`) sont **bloqués par
  défaut** — la réponse revient entièrement masquée (note lisible) : aucune
  valeur coaching, ne pas les viser.

## Ce qu'il ne faut PAS faire

- **Ne jamais appeler les API plateforme en direct** (en dehors de HALex) :
  tout le trafic passe par le serveur MCP — c'est lui le pare-feu.
- **Ne pas demander des champs qu'on sait bloqués** (GPS, nom réel, date de
  naissance, e-mail, credentials) : ils ne rentreront **jamais**, même via
  passthrough (la réponse est épurée).
- **Ne pas deviner** un `ATH-XXX` ni le recycler sans `halex_list_athletes`.
- **Ne pas écrire sans le dry-run + la confirmation** du coach.
- **Ne pas traiter un refus explicite comme une erreur à retenter** : lire le
  `message`, le reporter au coach.
- **Ne pas confondre les modes Garmin** : clé API = lecture seule ; SSO =
  écriture (voir `references/garmin.md`).

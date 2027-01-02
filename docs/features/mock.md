# Feature Spec : Mode Brouillon (sandbox en mémoire)

## Objectif

Tester le parcours complet — lectures **et** écritures — sans aucun compte réel : fausse API en mémoire, zéro requête réseau, état éphémère (réinitialisé au redémarrage à partir d'une graine déterministe).

## Activation

* Une variable par source, indépendantes : `HALEX_MOCK_NOLIO`, `HALEX_MOCK_TRAINHEROIC`, `HALEX_MOCK_GARMIN`, `HALEX_MOCK_QUICKCOACH` (`true`/`false`) — voir [env.md](../env.md).
* Dès qu'au moins une est active, l'application et le MCP opèrent sur la base dédiée `HALEX_MOCK_DB_PATH` : une **bannière** en haut de l'interface l'indique, et chaque connexion porte le tampon **BROUILLON** ou **OFFICIELLE**.
* **Hors mode brouillon, une adresse `mock://` est refusée** (`400`).
* `npm run mock:reset` réinitialise l'instance brouillon sans toucher à la base réelle.

## Comportement

* Fausse API en mémoire : `src/connectors/mock.ts` + `mock-state.ts` (état déterministe).
* Les fixtures reproduisent le profil de chaque source : endurance + splits/HRV/sommeil pour Nolio ; blocs/exercices/supersets/RPE pour TrainHeroic ; activités GPS course/cyclisme (**sans coordonnées**) + métriques quotidiennes pour Garmin ; performances de force (mouvement/séries/répétitions/repos/RPE) + `result`/`weight` pour QuickCoach (profil `strength`).
* **Les écritures d'agent sont appliquées à l'état partagé** : une séance planifiée en brouillon se lit à la lecture en direct suivante, comme avec l'API réelle.
* **Bibliothèques (`halex_search_exercises`) :** TrainHeroic = bibliothèque déterministe ; Garmin = catalogue embarqué (zéro réseau — même surface qu'en mode réel, cf. [garmin.md](garmin.md) §1sexies) ; Nolio = bibliothèque déterministe d'ids `exf_…` ; QuickCoach = bibliothèque déterministe du coach (Développé couché / Dips / Tractions / Squat / Gainage planche, `quickcoachExerciseId` stables).

## Spécificités par source

* **Nolio :** les séances planifiées (forme texte ou structurée) entrent dans l'état partagé et se lisent à la lecture en direct suivante.
* **TrainHeroic :** les séances publiées (forme texte ou structurée) entrent dans l'état partagé.
* **Garmin :** **1 compte `self` par connexion** (pas d'état mock partagé entre plusieurs connexions). Mode clé = lecture des fixtures (lecture seule) ; mode SSO = le compte `self` du login « existe » (pas de SSO réel, pas de réseau), les écritures vont dans l'état partagé. Voir [garmin.md](garmin.md) §4.
* **QuickCoach :** **3 comptes par connexion** (1 `self` « Compte personnel (démo) » + 2 clients démo — le compte du **COACH**, pas un compte unique). Écriture : `planWorkout` **STRUCTURÉE uniquement** (la forme texte est **refusée** — un plan QuickCoach est une liste d'exercices) ; `dryRun` valide sans écrire ; les séances entrent dans l'état partagé (lues à la **LIVE** suivante) ; `listPlans`/`deletePlan` sur les « plans » du mock (ces séances) ; `performanceLogs`/`clientFeedback` = fixtures déterministes (zéro réseau). Voir [quickcoach.md](quickcoach.md) §4.

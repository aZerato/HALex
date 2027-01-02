import { z } from "zod";

/**
 * Contrat `PlatformConnector` — interface qu'un connecteur doit implémenter.
 *
 * Un connecteur est *déclaratif* : il expose un `fieldManifest` qui décrit
 * l'ensemble des champs qu'il produit et leur classification :
 *  - `hard_blocked` : PII / GPS / tokens — structurellement inexportables.
 *  - `sensitive_hidden_by_default` : masqués par défaut (exigence générique des
 *    lois de protection des données — Loi 25 (Québec), RGPD, HIPAA, …),
 *    déblocables par le coach après avertissement explicite.
 *  - `standard` : exposés par défaut.
 */

export type FieldClassification =
  | "hard_blocked"
  | "sensitive_hidden_by_default"
  | "standard";

export type SourceId = "nolio" | "trainheroic" | "garmin" | "quickcoach";

export interface FieldManifestEntry {
  /** Clé canonique du champ, ex. `metrics.hrv_rmssd`. */
  key: string;
  /** Libellé lisible (UI Coach). */
  label: string;
  /** Catégorie d'affichage dans l'UI de gouvernance. */
  category: "workouts" | "metrics" | "comments";
  classification: FieldClassification;
  /** Description courte des risques (utilisée dans la modale d'avertissement). */
  riskNote?: string;
}

/**
 * Schéma d'authentification déclaratif : génère le formulaire dynamique
 * de l'écran `/connections` de l'UI Coach.
 */
export const authFieldSchema = z.object({
  name: z.string(),
  label: z.string(),
  type: z.enum(["password", "text", "apiKey"]),
  required: z.boolean().default(true),
});
export type AuthField = z.infer<typeof authFieldSchema>;

export interface PlatformConnector {
  /** Identifiant stable de la source (`"nolio"`, `"trainheroic"`). */
  readonly id: SourceId;
  /** Nom d'affichage. */
  readonly label: string;
  /** Manifeste des champs produits (drives la gouvernance par défaut). */
  readonly fieldManifest: FieldManifestEntry[];
  /** Champs d'authentification (genère le formulaire dynamique). */
  readonly authSchema: AuthField[];
  /**
   * La source est-elle en BROUILLON (fausse API en mémoire) ?
   * L'UI distingue visuellement les connexions brouillon des OFFICIELLES ;
   * l'autorité UNIQUE est la clé env par source.
   */
  isMockConnection?(): boolean;
  /** Récupère la liste des comptes/athlètes visibles pour la liaison. */
  listAccounts(
    creds: Record<string, string>,
  ): Promise<PlatformAccountRef[]>;
  /**
   * Récupère les séances + métriques d'un compte sur la période donnée.
   * Les objets retournés sont *bruts* (Zone 1) : le pare-feu filtre ensuite.
   */
  fetchWorkouts(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]>;
  fetchMetrics(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawMetric[]>;
  /**
   * Écriture : planifier une séance sur la plateforme.
   * Optionnel — un connecteur qui ne l'implémente pas renvoie une erreur
   * explicite (« source sans écriture »).
   */
  planWorkout?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult>;
  /**
   * Recherche dans la BIBLIOTHÈQUE d'exercices de la plateforme (lecture).
   * Sert la planification structurée : l'agent « fait le lien » nom →
   * référence de la source (`exerciseId` TH / `garminExercise` /
   * `nolioExerciseId`). Optionnel — un connecteur qui ne l'implémente pas
   * renvoie un refus explicite (« source sans bibliothèque »).
   */
  searchLibrary?(
    creds: Record<string, string>,
    query: string,
    limit: number,
  ): Promise<ExerciseMatch[]>;
  /**
   * LISTE les **plans** du compte (lecture). Optionnel — un connecteur qui ne
   * l'implémente pas n'a pas de « plans » listables (Nolio / TrainHeroic /
   * Garmin : leurs séances ne sont pas des « plans » au sens QuickCoach).
   * Sert le **listing** des plans (l'outil `halex_list_plans`, lecture) et la
   * **suppression de plan** (l'outil `halex_delete_plan`, **écriture
   * destructive** — la 3ᵉ écriture documentée du MCP) : le listing porte le
   * `planId` (la cible de `deletePlan`) + le **titre exact** qui **valide**
   * la suppression (un seul match, sinon rien n'est supprimé).
   */
  listPlans?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
  ): Promise<PlanRef[]>;
  /**
   * **SUPPRIME** un plan du compte (ÉCRITURE **destructive**). Optionnel —
   * cf. `listPlans`. La **validation** (titre → `planId`, confirmation du
   * demandeur) est faite **en amont** (l'outil `halex_delete_plan`,
   * scopé au coach) : ici
   * on ne fait que l'appel plateforme.
   */
  deletePlan?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    planId: string,
  ): Promise<PlanDeleteResult>;
  /**
   * **LOGS** de performance d'UN **exercice** (lecture LIVE, Zone 1) — la
   * **performance par exercice** (le log de chaque **réponse** du client).
   * Sert l'outil `halex_get_exercise_performance`. Optionnel — une source
   * qui ne l'implémente pas n'a pas de « logs par exercice » (renvoi d'un
   * refus explicite par le pare-feu). Les valeurs sont gouvernées par les
   * clés `metrics.result` / `metrics.weight` du manifeste.
   */
  performanceLogs?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    exerciseId: string,
    window: { startDate: string; endDate: string },
  ): Promise<ExercisePerformanceLog[]>;
  /**
   * **RETOURS DU CLIENT** (lecture LIVE, Zone 1) — les **réponses** du client
   * au questionnaire du COACH (le « feedback »). Sert l'outil
   * `halex_get_client_feedback`. Optionnel. La **réponse** du client est
   * **sensible** (masquée par défaut — Loi 25) : gouvernée par la clé
   * `feedback.answers` du manifeste ; la **question** (texte du coach)
   * ne l'est pas.
   */
  clientFeedback?(creds: Record<string, string>, account: PlatformAccountRef): Promise<ClientFeedbackEntry[]>;
  /**
   * HISTORIQUE d'entraînement de la plateforme (lecture LIVE, Zone 1).
   * Sert l'outil `halex_get_training_history` : au-delà de la fenêtre de
   * sync (90 j), lit l'historique complet d'un compte (séances, par
   * exercice, records, rapports) via l'API native de la plateforme.
   * Renvoie la donnée **brute** (Zone 1) — le lecteur
   * (`src/history.ts`) la façonne + applique la politique par champ avant
   * Zone 2. Optionnel — un connecteur qui ne l'implémente pas renvoie un
   * refus explicite (« source sans historique »).
   */
  history?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    query: HistoryQuery,
  ): Promise<unknown>;
  /**
   * Passthrough natif : exécute une requête brute de l'API plateforme
   * (TOUTES les fonctionnalités de l'API sont atteignables — ex. Nolio :
   * `POST /planned/trainings/` avec la structure `workout` complète,
   * `PATCH`/`DELETE` sur `ptrn_…`, `GET /sports/`, …).
   *
   * HALex ne fait que : (1) résoudre l'opaque → compte lié + injecter les
   * credentials (Zone 1), (2) IMPOSER la cible (`athlete`/`athletes`/`group`),
   * (3) épurer la réponse (`src/privacy/scrub.ts`) avant Zone 2.
   * Optionnel — un connecteur qui ne l'implémente pas renvoie un refus
   * explicite (ex. TrainHeroic, API publique non documentée).
   */
  passthroughCall?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    req: PassthroughRequest,
  ): Promise<PassthroughResponse>;
  /**
   * Préfixes des ids d'athlète de la plateforme (ex. `["usr_"]` pour Nolio) :
   * l'épureur du passthrough ré-écrit toute référence à ces préfixes vers
   * l'opaque (si le compte est lié) ou un placeholder (sinon).
   */
  readonly sensitiveIdPrefixes?: string[];
}

/**
 * Le **statut** d'un plan — le modèle live de l'app : `creationStatus`
 * (`DRAFT`/`READY`) × `status` (`pending`/`skipped`/`done`) → les 4 cartes de
 * l'app. `DRAFT` = brouillon ; `READY` + `pending` = à venir (publié) ;
 * `READY` + `skipped` = sauté ; `READY` + `done` = terminé.
 */
export type PlanStatus = "draft" | "upcoming" | "skipped" | "done";

/**
 * Un **plan** existant côté plateforme (la référence, pour le listing / la
 * suppression). Optionnel par connecteur : `planId` est l'id **plateforme**
 * du plan (le `_id` du `planCreate` QuickCoach), `title` son titre.
 */
export interface PlanRef {
  /** L'id du plan côté plateforme (la cible de `deletePlan`). */
  planId: string;
  /** Le titre du plan (l'affichage du listing, la clé de validation). */
  title: string;
  /** Le statut du plan (absent si non déterminable). */
  status?: PlanStatus;
}

/** Résultat d'une **suppression** de plan (ÉCRITURE destructive). */
export interface PlanDeleteResult {
  ok: boolean;
  /** Message lisible (succès ou motif du refus). */
  message: string;
}

/** Requête de passthrough natif (l'agent compose le payload NATIF). */
export interface PassthroughRequest {
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** Chemin de l'API, ex. `/planned/trainings/` (barre finale Nolio). */
  path: string;
  /** Paramètres de requête (le paramètre `athlete` est imposé par HALex). */
  params?: Record<string, string>;
  /** Corps JSON natif (le champ `athletes` est imposé par HALex). */
  body?: unknown;
}

/** Réponse de passthrough (BRUTE — Zone 1 ; épurée AVANT Zone 2). */
export interface PassthroughResponse {
  status: number;
  data: unknown;
  /** Métadonnées de gouvernance (clés métriques pour la politique par champ). */
  meta?: PassthroughResponseMeta;
}

export interface PassthroughResponseMeta {
  /** Id d'item métrique → clé canonique du manifeste (`null` = inconnu). */
  metricKeyById?: Record<string, string | null>;
}

/**
 * Un exercice de la bibliothèque (résultat de `searchLibrary`).
 *
 * La **référence** de l'exercice est **spécifique à la source** :
 *  - TrainHeroic : `exerciseId` (id **numérique** de la bibliothèque du compte) ;
 *  - Garmin : `garminExercise` — les clés `{ category, exerciseName }` du
 *    catalogue **embarqué** (pas d'id numérique chez Garmin) ;
 *  - Nolio : `nolioExerciseId` — l'id **`exf_…`** (string) du catalogue.
 * Le champ de la source concernée est posé par son connecteur ; les autres
 * restent absents. `title` est toujours présent.
 */
export interface ExerciseMatch {
  /** Id de l'exercice dans la bibliothèque **TrainHeroic** (numérique). */
  exerciseId?: number;
  /** Titre de l'exercice. */
  title: string;
  /**
   * Unités suivies, positionnelles (param1 puis param2) — ex. `["reps", "lb"]`.
   * **TrainHeroic** uniquement. Non sémantique : param2 n'est pas toujours la
   * charge.
   */
  units?: (string | null)[];
  /**
   * `true` si l'exercice porte une vidéo de démonstration (la « version avec
   * vidéo »). **TrainHeroic** uniquement. Les résultats de `searchLibrary` sont
   * classés version-avec-vidéo d'abord : à titre égal (ex. un même exercice en
   * standard ET en custom), c'est la version avec vidéo qui est proposée en
   * premier.
   */
  hasVideo?: boolean;
  /**
   * Référence **Garmin** : les clés `{ category, exerciseName }` du catalogue
   * embarqué (ex. `{ category: "SQUAT", exerciseName: "GOBLET_SQUAT" }`).
   */
  garminExercise?: { category: string; exerciseName: string };
  /** Référence **Nolio** : l'id `exf_…` de l'exercice. */
  nolioExerciseId?: string;
  /** Référence **QuickCoach** : l'`_id` Mongo de l'exercice de la bibliothèque du coach. */
  quickcoachExerciseId?: string;
  /**
   * Groupes musculaires (libellés FR lisibles) — **Garmin** uniquement
   * (le catalogue Garmin porte `primaryMuscles`/`secondaryMuscles`).
   */
  muscles?: string[];
  /** **Garmin** : `true` si c'est la version « au poids du corps ». */
  isBodyWeight?: boolean;
  /** **Garmin** : clé du mouvement opposé (poids du corps ↔ lestée). */
  counterpart?: string;
}

/**
 * Requête d'HISTORIQUE d'entraînement (Zone 2 → Zone 1, via l'opaque).
 * Union discriminée par `kind` :
 *  - `exercise` : l'historique d'UN exercice (toutes ses occurrences) ;
 *  - `records` : records personnels (working max, PR / 1RM) ;
 *  - `analytics` : rapport PAR ATHLÈTE (readiness / training-summary /
 *    lift-1rm / working-max) — scoping `userIds` de l'athlète lié.
 *
 * Les SÉANCES ne sont PAS un kind d'historique : `halex_get_workouts` les
 * lit en DIRECT (LIVE) sur la fenêtre demandée (lecture unique, pas de
 * copie locale).
 *
 * La fenêtre (`startDate`/`endDate`) est OPTIONNELLE : à l'absence, la source
 * lit sa profondeur par défaut (90 j pour TrainHeroic).
 */
export type HistoryQuery =
  | { kind: "exercise"; exerciseId: number; startDate?: string; endDate?: string }
  | { kind: "records" }
  | { kind: "analytics"; metric: string; date?: string; dateStart?: string; dateEnd?: string; exerciseId?: number };

/**
 * Un exercice d'une planification STRUCTURÉE (bibliothèque de la plateforme).
 * L'`exerciseId` vient de la bibliothèque (résolu par `halex_search_exercises`).
 *
 * Les SLOTS d'une série sont POSITIONNELS (param 1 = primaire, param 2 =
 * secondaire — cf. `units` de `halex_search_exercises`) : le slot primaire
 * porte les répétitions (`reps`, unité « reps ») **OU** une autre valeur du
 * slot (`primary` + `primaryUnit` : **temps** « sec », **distance** « m »/
 * « mi »/… — `reps` et `primary` sont mutuellement exclusifs) ; le slot
 * secondaire porte la charge (`weight`, `weightUnit` — défaut « lb »).
 *
 * `reps`/`weight` : un scalaire (toutes les séries) ou un tableau par série.
 * `superset` : les exercices qui partagent le même libellé forment UN bloc
 * (superset) ; à l'absence, chacun a son propre bloc.
 */
export interface PlannedExercise {
  /**
   * Id de l'exercice dans la bibliothèque **TrainHeroic** (numérique).
   * La référence est **spécifique à la source** : `exerciseId` (TH) OU
   * `garminExercise` (Garmin : `{ category, exerciseName }`) OU
   * `nolioExerciseId` (Nolio : `exf_…`). Posée par `halex_search_exercises`.
   */
  exerciseId?: number;
  /** Référence **Garmin** : les clés du catalogue embarqué. */
  garminExercise?: { category: string; exerciseName: string };
  /** Référence **Nolio** : l'id `exf_…` de l'exercice. */
  nolioExerciseId?: string;
  /** Référence **QuickCoach** : l'`_id` Mongo de l'exercice de la bibliothèque du coach. */
  quickcoachExerciseId?: string;
  /** Nombre de séries (1-10). */
  sets?: number;
  /**
   * Répétitions (slot primaire) : scalaire (toutes les séries) ou tableau
   * par série. Forme sucre de `primary` avec `primaryUnit: "reps"` —
   * mutuellement exclusif avec `primary` (un seul slot primaire).
   */
  reps?: number | number[];
  /**
   * Valeur du slot primaire hors répétitions (temps, distance, …) : scalaire
   * ou par série. **Requis** avec `primaryUnit` ; mutuellement exclusif
   * avec `reps`.
   */
  primary?: number | number[];
  /**
   * Unité du slot primaire (« sec » / « m » / « mi » / « yd » / « ft » /
   * « in » / « bpm » / « %max » / « RPE ») — cf. `units[0]` de
   * `halex_search_exercises`. **Requis** avec `primary`.
   */
  primaryUnit?: string;
  /** Charge (slot secondaire) : scalaire ou par série. */
  weight?: number | number[];
  /** Unité de la charge (« lb » / « kg »). */
  weightUnit?: string;
  /**
   * Repos entre les séries, en **secondes** (porté par Garmin — un pas de
   * `rest` entre les séries du groupe ; défaut 90 s si omis). À l'absence
   * pour une source qui n'en a pas la notion, ignoré.
   */
  rest?: number;
  /** RPE cible 0-10. */
  rpe?: number;
  /** Note d'encouragement (visible par l'athlète). */
  instruction?: string;
  /** Libellé de superset (groupement en un bloc). */
  superset?: string;
  /** Titre du bloc (sinon le libellé de superset). */
  blockTitle?: string;
  /** Instruction du bloc (repos, enchaînement…). */
  blockInstruction?: string;
}

/** Demande de planification (Zone 2 → Zone 1, via l'opaque ATH-XXX). */
export interface PlanInput {
  /** Libellé de la séance (« Sortie 12 km endurance »). */
  name: string;
  /** Date de la séance (YYYY-MM-DD). */
  date: string;
  /** Heure de départ (HH:MM), optionnel. */
  time?: string;
  /**
   * Nom du sport, résolu par le connecteur vers son id opaque. Requis pour la
   * planification TEXTE (Nolio, ou bloc texte TrainHeroic) ; ignoré pour une
   * planification STRUCTURÉE (`exercises`).
   */
  sportName?: string;
  /** Durée en minutes (optionnel). */
  durationMin?: number;
  /** Distance en km (optionnel). */
  distanceKm?: number;
  /** RPE cible 0-10 (optionnel). */
  rpe?: number;
  /** Description libre (optionnel). */
  description?: string;
  /**
   * Planification STRUCTURÉE (exercices de la bibliothèque de la source) —
   * TrainHeroic (`exerciseId`), Garmin (`garminExercise`) ou Nolio
   * (`nolioExerciseId`), validée contre le catalogue de la source AVANT
   * d'écrire (échec = rien d'écrit). À l'absence : planification TEXTE
   * (sport / cardio / note libre).
   */
  exercises?: PlannedExercise[];
  /**
   * DRY-RUN : valide la planification et renvoie la `preview` de ce qui
   * serait créé, **sans rien écrire**. (Nolio : `dry_run` de l'API — le corps
   * est validé sans commettre ; TrainHeroic : les unités sont validées contre
   * la bibliothèque sans publication.) Symétrique des deux sources.
   */
  dryRun?: boolean;
}

/** Résultat d'une planification (sanité : jamais d'identifiant externe). */
export interface PlanResult {
  ok: boolean;
  /** id de l'événement créé côté plateforme (Zone 1 — jamais exposé). */
  externalEventId?: string;
  date: string;
  name: string;
  /** Message lisible (succès ou motif du refus). */
  message: string;
  /** `true` si c'est un dry-run (rien n'a été écrit). */
  dryRun?: boolean;
  /**
   * Dry-run : description lisible de ce qui **serait** créé (jamais d'id
   * externe — uniquement le récapitulatif de la demande).
   */
  preview?: string;
  /**
   * Dry-run : notes/avertissements de validation (TrainHeroic structuré —
   * unités validées contre la bibliothèque, jamais d'identifiant).
   */
  advisories?: { notes: string[]; warnings: string[] };
}

/** Référence compte plateforme (brut — Zone 1 uniquement). */
export interface PlatformAccountRef {
  externalId: string;
  externalName: string;
}

/** Séance brute normalisée (Zone 1) avant filtrage. */
export interface RawWorkout {
  externalWorkoutId: string;
  date: string; // YYYY-MM-DD
  title: string;
  /** Résumé normalisé (toujours exposable si politique le permet). */
  summary: Record<string, unknown>;
  /** Détail série par série (masquable via `workouts.detail`). */
  detail: Record<string, unknown> | null;
  durationMin: number | null;
  /**
   * `true` = séance déjà **RÉALISÉE** côté plateforme (QuickCoach : le plan
   * porte un `statusCompleteDate`). Le pare-feu ne la marquera **JAMAIS**
   * `planned` (le `completed` contrecarre l'heuristique `date >= aujourd'hui`
   * — une complétion d'aujourd'hui n'est pas une séance future).
   */
  completed?: boolean;
  /** PII brute éventuelle (nom de l'athlète tel que la plateforme l'appelle) — jamais exposée. */
  rawAthleteLabel?: string;
  /**
   * Commentaire libre de l'athlète sur la séance. Sensitive (masqué par défaut) :
   * n'est inclus dans le payload Zone 2 que si `workouts.comments` est exposé.
   */
  comments?: string;
}

/** Métrique brute (Zone 1) avant filtrage. */
export interface RawMetric {
  date: string; // YYYY-MM-DD
  /** Clé -> valeur ; les clés doivent correspondre aux clés du manifeste (`metrics.*`). */
  values: Record<string, number | string | null>;
}

/**
 * Un **log** de performance d'UN **exercice** (le log d'UNE **réponse** —
 * `named_query_getExercisePerformanceLogs` QuickCoach). Zone 1, avant
 * filtrage. Gouverné par les clés `metrics.result` / `metrics.weight`
 * (le pare-feu décide ce qui franchit).
 */
export interface ExercisePerformanceLog {
  /** Date de la réponse (YYYY-MM-DD). */
  date: string;
  /** Le résultat tel que le client l'a saisi (ex. « 4×5 », « 100 kg »). */
  result: string;
  /** La charge (l'unité est celle du client — kg/lb). `null` si non lisible. */
  weight: number | null;
}

/**
 * Une **réponse** de questionnaire du client (le **retour du client** —
 * `named_query_getClientCoachQuestionnarie` QuickCoach, typo live conservé).
 * Zone 1, avant filtrage. **Sensible** (masqué par défaut — Loi 25) : le
 * pare-feu n'expose que si la clé `feedback.answers` est autorisée.
 */
export interface ClientFeedbackEntry {
  /** Date de la réponse (YYYY-MM-DD). */
  date: string;
  /** La question (le texte du questionnaire du COACH — non sensible). */
  question: string;
  /** La réponse du client (le texte libre — la partie sensible). */
  answer: string;
}

export const HARD_BLOCKED_ALWAYS: FieldManifestEntry[] = [
  {
    key: "identity.real_name",
    label: "Nom réel de l'athlète",
    category: "comments",
    classification: "hard_blocked",
    riskNote: "Identifiant personnel — bloqué structurellement.",
  },
  {
    key: "identity.external_ids",
    label: "Identifiants externes (IDs plateforme)",
    category: "comments",
    classification: "hard_blocked",
    riskNote: "Ré-identification croisée — bloqué structurellement.",
  },
  {
    key: "location.gps_stream",
    label: "Traces GPS / coordonnées",
    category: "metrics",
    classification: "hard_blocked",
    riskNote: "Localisation précise — bloqué structurellement.",
  },
  {
    key: "credentials.api_tokens",
    label: "Tokens / secrets API",
    category: "comments",
    classification: "hard_blocked",
    riskNote: "Secrets — bloqué structurellement.",
  },
];

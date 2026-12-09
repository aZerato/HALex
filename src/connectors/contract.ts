import { z } from "zod";

/**
 * Contrat `PlatformConnector` — interface qu'un connecteur doit implémenter.
 *
 * Un connecteur est *déclaratif* : il expose un `fieldManifest` qui décrit
 * l'ensemble des champs qu'il produit et leur classification :
 *  - `hard_blocked` : PII / GPS / tokens — structurellement inexportables.
 *  - `sensitive_hidden_by_default` : masqués par défaut (Loi 25), déblocables
 *    par le coach après avertissement explicite.
 *  - `standard` : exposés par défaut.
 */

export type FieldClassification =
  | "hard_blocked"
  | "sensitive_hidden_by_default"
  | "standard";

export type SourceId = "nolio" | "trainheroic";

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
  /** Vérifie la connexion (token/secret) sans side-effect lourd. */
  testConnection(creds: Record<string, string>): Promise<void>;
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
   * explicite (ex. TrainHeroic, API en lecture seule).
   */
  planWorkout?(
    creds: Record<string, string>,
    account: PlatformAccountRef,
    plan: PlanInput,
  ): Promise<PlanResult>;
}

/** Demande de planification (Zone 2 → Zone 1, via l'opaque ATH-XXX). */
export interface PlanInput {
  /** Libellé de la séance (« Sortie 12 km endurance »). */
  name: string;
  /** Date de la séance (YYYY-MM-DD). */
  date: string;
  /** Heure de départ (HH:MM), optionnel. */
  time?: string;
  /** Nom du sport, résolu par le connecteur vers son id opaque. */
  sportName: string;
  /** Durée en minutes (optionnel). */
  durationMin?: number;
  /** Distance en km (optionnel). */
  distanceKm?: number;
  /** RPE cible 0-10 (optionnel). */
  rpe?: number;
  /** Description libre (optionnel). */
  description?: string;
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
}

/** Référence compte plateforme (brut — Zone 1 uniquement). */
export interface PlatformAccountRef {
  externalId: string;
  externalName: string;
  /**
   * URL publique du compte sur la plateforme (page athlète partageable).
   * Optionnelle : une plateforme qui n'expose pas de page publique
   * (Nolio API v2) ne la renvoie pas — le lien n'est alors pas affiché.
   */
  publicUrl?: string;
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

import type { ExerciseMatch } from "../contract.js";
import catalogJson from "./exercises.json";

/**
 * CATALOGUE D'EXERCICES GARMIN EMBARQUÉ — dérivé de
 * `https://connect.garmin.com/web-data/exercises/Exercises.json` (public,
 * sans auth) — la MÊME source que la référence `python-garminconnect`, qui
 * l'embarque (`garminconnect/exercises.py`, ~1 830 exercices).
 *
 * Structure : `{ categories: { <CATEGORY>: { primaryMuscles?, secondaryMuscles?,
 * exercises: { <EXERCISE_NAME>: { primaryMuscles, secondaryMuscles,
 * counterpart?, isBodyWeight? } } } } }` — 47 catégories × 1 536 exercices,
 * 17 groupes musculaires (`QUADS`, `CHEST`, `GLUTES`, …).
 *
 * C'est la surface de `halex_search_exercises` (source `garmin`) : l'agent
 * « fait le lien » **nom / groupe musculaire** → `{ category, exerciseName }`,
 * et `planWorkout` STRUCTURÉE **valide** les clés contre ce catalogue AVANT
 * d'écrire (échec = rien d'écrit — sinon Garmin répond `400 Invalid category`).
 *
 * STATIQUE (fichier embarqué) : pas de réseau, pas de session — la même
 * surface pour les deux modes (clé API et SSO), déterministe, testable.
 */

export interface GarminExerciseInfo {
  primaryMuscles: string[];
  secondaryMuscles: string[];
  /** `true` si c'est la version « au poids du corps ». */
  isBodyWeight?: boolean;
  /** Clé de la version opposée (poids du corps ↔ lestée). */
  counterpart?: string;
}

export interface GarminCatalog {
  categories: Record<
    string,
    { primaryMuscles?: string[]; secondaryMuscles?: string[]; exercises: Record<string, GarminExerciseInfo> }
  >;
}

export interface GarminExerciseEntry {
  /** Clé de catégorie du catalogue (ex. `SQUAT`). */
  category: string;
  /** Clé du mouvement (ex. `GOBLET_SQUAT`). */
  exerciseName: string;
  /** Titre lisible (« Goblet squat »). */
  title: string;
  /** Libellé lisible de la catégorie (« Squat »). */
  categoryTitle: string;
  /** Groupes musculaires principaux (clés brutes, ex. `QUADS`). */
  primaryMuscles: string[];
  /** Groupes musculaires secondaires (clés brutes). */
  secondaryMuscles: string[];
  /** `true` si version « au poids du corps ». */
  isBodyWeight: boolean;
  /** Clé de la version opposée (poids du corps ↔ lestée). */
  counterpart?: string;
}

/** Groupes musculaires Garmin → libellé FR lisible (jamais de clé brute). */
export const GARMIN_MUSCLE_LABELS: Record<string, string> = {
  ABS: "Abdos",
  OBLIQUES: "Obliques",
  CHEST: "Pectoraux",
  SHOULDERS: "Épaules",
  TRICEPS: "Triceps",
  BICEPS: "Biceps",
  FOREARM: "Avant-bras",
  CALVES: "Mollets",
  QUADS: "Quadriceps",
  HAMSTRINGS: "Ischio-jambiers",
  GLUTES: "Fessiers",
  LATS: "Grand dos",
  TRAPS: "Trapèzes",
  LOWER_BACK: "Bas du dos",
  HIPS: "Hanches",
  ADDUCTORS: "Adducteurs",
  ABDUCTORS: "Abducteurs",
};

/** Libellé FR d'un groupe musculaire (repli : la clé brute). */
export function muscleLabel(key: string): string {
  return GARMIN_MUSCLE_LABELS[key] ?? key;
}

/** Clé du catalogue → titre lisible (`GOBLET_SQUAT` → « Goblet squat »). */
function titleCase(key: string): string {
  return key
    .split("_")
    .filter(Boolean)
    .map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase())
    .join(" ");
}

/** Normalisation de la recherche (minuscules, sans accents, sans ponctuation). */
function norm(s: string): string {
  return s
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

interface Index {
  list: GarminExerciseEntry[];
  byKey: Map<string, GarminExerciseEntry>;
}

let cache: Index | null = null;

/** Index plat du catalogue (construit UNE FOIS, stable : ordre du JSON). */
function index(): Index {
  if (!cache) {
    const catalog = catalogJson as unknown as GarminCatalog;
    const list: GarminExerciseEntry[] = [];
    const byKey = new Map<string, GarminExerciseEntry>();
    for (const [category, cat] of Object.entries(catalog.categories)) {
      for (const [exerciseName, info] of Object.entries(cat.exercises ?? {})) {
        const e: GarminExerciseEntry = {
          category,
          exerciseName,
          title: titleCase(exerciseName),
          categoryTitle: titleCase(category),
          primaryMuscles: info.primaryMuscles ?? [],
          secondaryMuscles: info.secondaryMuscles ?? [],
          isBodyWeight: info.isBodyWeight === true,
          ...(info.counterpart ? { counterpart: info.counterpart } : {}),
        };
        list.push(e);
        byKey.set(category + ":" + exerciseName, e);
      }
    }
    cache = { list, byKey };
  }
  return cache;
}

/** Résolution EXACTE `(category, exerciseName)` → entrée (ou `null`). */
export function resolveGarminExercise(category: string, exerciseName: string): GarminExerciseEntry | null {
  return index().byKey.get(category + ":" + exerciseName) ?? null;
}

/** Nombre d'exercices du catalogue (diagnostic / tests). */
export function garminCatalogCount(): number {
  return index().list.length;
}

/**
 * Recherche floue dans le catalogue : chaque token du `query` doit matcher au
 * moins un champ (nom de mouvement, catégorie, groupe musculaire — clé brute
 * OU libellé FR) ; score : nom (précédence > contenu) > catégorie > muscles.
 * Tri : score décroissant, puis titre croissant (déterministe).
 */
export function searchGarminExercises(query: string, limit: number): ExerciseMatch[] {
  const tokens = norm(query)
    .split(/[^a-z0-9]+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return [];
  const out: { score: number; m: ExerciseMatch }[] = [];
  for (const e of index().list) {
    const titleN = norm(e.title);
    const catKeyN = norm(e.category);
    const catN = norm(e.categoryTitle);
    const musclesN: [string, string][] = [
      ...e.primaryMuscles,
      ...e.secondaryMuscles,
    ].map((m): [string, string] => [m, muscleLabel(m)]);
    let score = 0;
    let all = true;
    for (const t of tokens) {
      let hit = 0;
      if (titleN.startsWith(t)) hit = 10;
      else if (titleN.includes(t)) hit = 6;
      if (catN.includes(t) || catKeyN.includes(t)) hit = Math.max(hit, 5);
      for (const [raw, label] of musclesN) {
        if (norm(raw).includes(t) || norm(label).includes(t)) hit = Math.max(hit, 3);
      }
      if (hit === 0) {
        all = false;
        break;
      }
      score += hit;
    }
    if (!all) continue;
    out.push({ score, m: toMatch(e) });
  }
  out.sort((a, b) => b.score - a.score || a.m.title.localeCompare(b.m.title));
  return out.slice(0, limit).map((x) => x.m);
}

/** Entrée → `ExerciseMatch` (référence Garmin + muscles en libellés FR). */
function toMatch(e: GarminExerciseEntry): ExerciseMatch {
  return {
    title: e.title,
    garminExercise: { category: e.category, exerciseName: e.exerciseName },
    muscles: [...e.primaryMuscles.map(muscleLabel), ...e.secondaryMuscles.map(muscleLabel)],
    isBodyWeight: e.isBodyWeight,
    ...(e.counterpart ? { counterpart: e.counterpart } : {}),
  };
}

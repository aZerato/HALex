import type { RawMetric, RawWorkout } from "./contract.js";
import { mockMetrics, mockWorkouts } from "./mock.js";

/**
 * État du MODE BROUILLON — la « fausse API » des connecteurs.
 *
 * En MÉMOIRE, pour la durée de vie du processus. C'est le point de rencontre
 * des lectures ET des écritures :
 *  - la lecture LIVE du pare-feu (Zone 1) y LIT les séances/métriques d'un compte ;
 *  - une écriture MCP (`halex_plan_workout`, ou un passthrough `POST`/`DELETE`
 *    depuis Hermes) y ÉCRIT ;
 *  - la lecture LIVE suivante voit donc ce que Hermes a ajouté.
 *
 * VOLONTAIREMENT ÉPHÉMÈRE : rien n'est persisté à disque. Un redémarrage
 * re-sème les données déterministes — la séance ajoutée « dans le mock »
 * disparaît (c'est le comportement voulu pour simuler sans risque).
 *
 * La graine de chaque compte est fixe (hash de source:compte) : mêmes inputs,
 * mêmes données — indispensable aux tests et au démo local.
 */

export type MockProfile = "endurance" | "strength" | "garmin";

export interface MockAccount {
  externalId: string;
  externalName: string;
  profile: MockProfile;
}

interface Entry {
  profile: MockProfile;
  workouts: RawWorkout[];
  metrics: RawMetric[];
}

const entries = new Map<string, Entry>();

function key(source: string, account: string): string {
  return source + ":" + account;
}

/** Fenêtre canonique de semis : `[aujourd'hui-90j, aujourd'hui]`. */
function canonicalWindow(): { startDate: string; endDate: string } {
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  return { startDate, endDate };
}

/** Sème le compte au premier accès (idempotent) et retourne son état. */
function ensure(source: string, account: string, profile: MockProfile): Entry {
  const k = key(source, account);
  let e = entries.get(k);
  if (!e) {
    const window = canonicalWindow();
    e = {
      profile,
      workouts: mockWorkouts({ source, account, window, profile }),
      metrics: mockMetrics({ source, account, window, profile }),
    };
    entries.set(k, e);
  }
  return e;
}

/** Séances du compte (semis + ajoutées), filtrées par fenêtre si fournie. */
export function readWorkouts(
  source: string,
  account: string,
  profile: MockProfile,
  window?: { startDate: string; endDate: string },
): RawWorkout[] {
  const list = ensure(source, account, profile).workouts;
  return window ? list.filter((w) => w.date >= window.startDate && w.date <= window.endDate) : list;
}

/** Métriques du compte (semis), filtrées par fenêtre si fournie. */
export function readMetrics(
  source: string,
  account: string,
  profile: MockProfile,
  window?: { startDate: string; endDate: string },
): RawMetric[] {
  const list = ensure(source, account, profile).metrics;
  return window ? list.filter((m) => m.date >= window.startDate && m.date <= window.endDate) : list;
}

/** Ajoute une séance (écriture Hermes). Retourne `false` si doublon d'id. */
export function addWorkout(source: string, account: string, profile: MockProfile, w: RawWorkout): boolean {
  const e = ensure(source, account, profile);
  if (e.workouts.some((x) => x.externalWorkoutId === w.externalWorkoutId)) return false;
  e.workouts.push(w);
  return true;
}

/** Supprime une séance par id (écriture Hermes). `true` si quelque chose a changé. */
export function removeWorkout(source: string, account: string, profile: MockProfile, externalWorkoutId: string): boolean {
  const e = ensure(source, account, profile);
  const before = e.workouts.length;
  e.workouts = e.workouts.filter((w) => w.externalWorkoutId !== externalWorkoutId);
  return e.workouts.length !== before;
}

/** Nombre total de comptes/entrées (diagnostic / tests). */
export function mockStateSize(): number {
  return entries.size;
}

/** Vide tout l'état (tests / réinitialisation explicite). */
export function resetMockState(): void {
  entries.clear();
}

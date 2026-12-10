import { describe, it, expect, afterAll, beforeEach } from "vitest";
import { addWorkout, readWorkouts, removeWorkout, resetMockState } from "../src/connectors/mock-state.js";
import { mockPlannedWorkout } from "../src/connectors/mock.js";
import { isMockSource, _resetConfigForTests } from "../src/config-loader.js";

/**
 * État du MODE BROUILLON : en mémoire, gérable (ajout/suppression), ÉPHÉMÈRE
 * (le reset re-sème — les ajouts disparaissent, comme au redémarrage).
 * + clés d'activation PAR SOURCE (HALEX_MOCK_NOLIO / HALEX_MOCK_TRAINHEROIC).
 */

describe("état brouillon (mémoire, gérable, éphémère)", () => {
  beforeEach(() => resetMockState());

  it("ajout → lecture ; id déterministe ; idempotence", () => {
    const plan = { name: "Sortie 8 km", date: "2026-12-01", sportName: "Course" };
    const w = mockPlannedWorkout({ source: "nolio", account: "usr_demo1", plan });
    expect(w.externalWorkoutId).toMatch(/^nolio-plan-/);
    expect(readWorkouts("nolio", "usr_demo1", "endurance").some((x) => x.externalWorkoutId === w.externalWorkoutId)).toBe(false);
    expect(addWorkout("nolio", "usr_demo1", "endurance", w)).toBe(true);
    // Doublon d'id : refusé (idempotence à la re-synchronisation).
    expect(addWorkout("nolio", "usr_demo1", "endurance", w)).toBe(false);
    expect(readWorkouts("nolio", "usr_demo1", "endurance").some((x) => x.externalWorkoutId === w.externalWorkoutId)).toBe(true);
    // Même seed → même id.
    expect(mockPlannedWorkout({ source: "nolio", account: "usr_demo1", plan }).externalWorkoutId).toBe(w.externalWorkoutId);
  });

  it("suppression par id", () => {
    const w = mockPlannedWorkout({ source: "nolio", account: "self", plan: { name: "X", date: "2026-12-02", sportName: "Course" } });
    addWorkout("nolio", "self", "endurance", w);
    expect(removeWorkout("nolio", "self", "endurance", w.externalWorkoutId)).toBe(true);
    expect(removeWorkout("nolio", "self", "endurance", w.externalWorkoutId)).toBe(false);
  });

  it("éphémère : le reset re-sème, les ajouts disparaissent", () => {
    const w = mockPlannedWorkout({ source: "trainheroic", account: "th-mock-1", plan: { name: "Squat", date: "2026-12-03", sportName: "Squat" } });
    addWorkout("trainheroic", "th-mock-1", "strength", w);
    expect(readWorkouts("trainheroic", "th-mock-1", "strength").some((x) => x.externalWorkoutId === w.externalWorkoutId)).toBe(true);
    resetMockState();
    expect(readWorkouts("trainheroic", "th-mock-1", "strength").some((x) => x.externalWorkoutId === w.externalWorkoutId)).toBe(false);
    // Le re-semis est là (le compte n'est pas vide).
    expect(readWorkouts("trainheroic", "th-mock-1", "strength").length).toBeGreaterThan(0);
  });

  it("fidélité fenêtre : la lecture est filtrée comme l'API windowée", () => {
    const all = readWorkouts("nolio", "self", "endurance");
    const win = { startDate: "2026-12-01", endDate: "2026-12-05" };
    const inWin = readWorkouts("nolio", "self", "endurance", win);
    expect(inWin.length).toBeLessThanOrEqual(all.length);
    for (const w of inWin) {
      expect(w.date >= win.startDate && w.date <= win.endDate).toBe(true);
    }
  });
});

describe("clé d'activation par source (indépendante)", () => {
  afterAll(() => {
    delete process.env.HALEX_MOCK_NOLIO;
    delete process.env.HALEX_MOCK_TRAINHEROIC;
    _resetConfigForTests();
  });

  it("HALEX_MOCK_NOLIO seule → Nolio en brouillon, TH non", () => {
    process.env.HALEX_MOCK_NOLIO = "true";
    process.env.HALEX_MOCK_TRAINHEROIC = "false";
    _resetConfigForTests();
    expect(isMockSource("nolio")).toBe(true);
    expect(isMockSource("trainheroic")).toBe(false);
  });

  it("les deux clés → les deux sources", () => {
    process.env.HALEX_MOCK_NOLIO = "true";
    process.env.HALEX_MOCK_TRAINHEROIC = "true";
    _resetConfigForTests();
    expect(isMockSource("nolio")).toBe(true);
    expect(isMockSource("trainheroic")).toBe(true);
  });
});

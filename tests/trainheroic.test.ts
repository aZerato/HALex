/**
 * Mapping de planification TrainHeroic — `toExerciseSpec` (contrat HALex →
 * `ExerciseSpec` du SDK).
 *
 * Les slots d'une série sont POSITIONNELS : le slot PRIMAIRE (`param 1`)
 * porte `reps` (formule sucre, unité « reps ») OU `primary` + `primaryUnit`
 * (temps « sec », distance « m »/« mi »/…) ; le slot SECONDAIRE (`param 2`)
 * porte `weight` (défaut « lb »). Le SDK écrit le slot primaire dans
 * `spec.reps` avec l'unité posée — la validation contre la bibliothèque se
 * fait en aval (`resolveExerciseUnits`/`buildSession`).
 */
import { describe, it, expect } from "vitest";
import { toExerciseSpec } from "../src/connectors/trainheroic/connector.js";

describe("toExerciseSpec (slots primaire/secondaire)", () => {
  it("reps (formule sucre) → slot primaire « reps » + charge « lb » par défaut (comportement historique)", () => {
    const s = toExerciseSpec({ exerciseId: 1, sets: 5, reps: 5, weight: 100 });
    expect(s).toMatchObject({ id: 1, sets: 5, reps: 5, primaryUnit: "reps", weight: 100, secondaryUnit: "lb" });
  });

  it("temps : primary + primaryUnit « sec » → slot primaire (la valeur est écrite dans `reps` du SDK)", () => {
    const s = toExerciseSpec({ exerciseId: 2, sets: 3, primary: 45, primaryUnit: "sec" });
    expect(s).toMatchObject({ id: 2, sets: 3, reps: 45, primaryUnit: "sec" });
    expect(s.secondaryUnit).toBeUndefined();
    expect(s.weight).toBeUndefined();
  });

  it("distance par série : primary tableau + « m » (scalaire OU tableau par série, idem reps)", () => {
    const s = toExerciseSpec({ exerciseId: 3, sets: 2, primary: [100, 200], primaryUnit: "m" });
    expect(s.reps).toEqual([100, 200]);
    expect(s.primaryUnit).toBe("m");
  });

  it("reps + primary → MUTUELLEMENT EXCLUSIFS (un seul slot primaire) — lève", () => {
    expect(() => toExerciseSpec({ exerciseId: 1, sets: 1, reps: 5, primary: 30, primaryUnit: "sec" })).toThrowError(
      /mutuellement exclusifs/,
    );
  });

  it("primary sans primaryUnit → lève (l'unité du slot primaire est requise)", () => {
    expect(() => toExerciseSpec({ exerciseId: 1, sets: 1, primary: 30 })).toThrowError(/primaryUnit/);
  });

  it("weight seul → slot secondaire « lb » (pas de slot primaire posé)", () => {
    const s = toExerciseSpec({ exerciseId: 4, sets: 3, weight: [100, 102.5, 105] });
    expect(s).toMatchObject({ id: 4, sets: 3, weight: [100, 102.5, 105], secondaryUnit: "lb" });
    expect(s.reps).toBeUndefined();
    expect(s.primaryUnit).toBeUndefined();
  });

  it("poids + temps : weight (slot 2) + primary « sec » (slot 1) coexistent (ex. Farmer's Carry)", () => {
    const s = toExerciseSpec({ exerciseId: 5, sets: 3, primary: 60, primaryUnit: "sec", weight: 45 });
    expect(s).toMatchObject({ id: 5, sets: 3, reps: 60, primaryUnit: "sec", weight: 45, secondaryUnit: "lb" });
  });
});

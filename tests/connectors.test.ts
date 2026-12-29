import { describe, it, expect } from "vitest";
import { mockWorkouts, mockMetrics } from "../src/connectors/mock.js";
import { registry } from "../src/connectors/registry.js";
import type { RawWorkout } from "../src/connectors/contract.js";

const window = { startDate: "2026-11-01", endDate: "2026-12-01" };

describe("registres des connecteurs", () => {
  it("expose Garmin, Nolio, TrainHeroic et QuickCoach", () => {
    const ids = registry.list().map((c) => c.id).sort();
    expect(ids).toEqual(["garmin", "nolio", "quickcoach", "trainheroic"]);
  });

  it("chaque manifeste contient au moins un champ sensible masqué par défaut", () => {
    for (const c of registry.list()) {
      expect(c.fieldManifest.some((f) => f.classification === "sensitive_hidden_by_default")).toBe(true);
      expect(c.authSchema.length).toBeGreaterThan(0);
    }
  });
});

describe("fixtures déterministes (mode brouillon)", () => {
  it("mêmes entrées => mêmes sorties (graine = identifiant du compte)", () => {
    const a = mockWorkouts({ source: "nolio", account: "acc-1", window, profile: "endurance" });
    const b = mockWorkouts({ source: "nolio", account: "acc-1", window, profile: "endurance" });
    expect(a).toEqual(b);
    const c = mockWorkouts({ source: "nolio", account: "acc-2", window, profile: "endurance" });
    expect(JSON.stringify(a)).not.toEqual(JSON.stringify(c));
  });

  it("normalisation : séances complètes (id externe, date, résumé, détail)", () => {
    const rows = mockWorkouts({ source: "nolio", account: "acc-1", window, profile: "endurance" });
    expect(rows.length).toBeGreaterThan(0);
    for (const w of rows) {
      expect(w.externalWorkoutId).toBeTypeOf("string");
      expect(w.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(w.title).toBeTypeOf("string");
      expect(Object.keys(w.summary).length).toBeGreaterThan(0);
    }
  });

  it("métriques : dates + valeurs indexées par clé de manifeste", () => {
    const rows = mockMetrics({ source: "nolio", account: "acc-1", window });
    expect(rows.length).toBeGreaterThan(0);
    for (const m of rows) {
      expect(m.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(Object.keys(m.values).length).toBeGreaterThan(0);
    }
  });

  it("le PII brut (rawAthleteLabel) reste sur l'objet, jamais dans le summary", () => {
    const rows: RawWorkout[] = mockWorkouts({ source: "nolio", account: "acc-1", window, profile: "endurance" });
    for (const w of rows) {
      const summaryText = JSON.stringify(w.summary);
      expect(summaryText).not.toContain("brut — non exposable");
      if (w.rawAthleteLabel) expect(w.rawAthleteLabel).toContain("brut");
    }
  });
});

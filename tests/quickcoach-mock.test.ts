/**
 * Connecteur QuickCoach — BROUILLON (`HALEX_MOCK_QUICKCOACH=true`). La fausse
 * API en mémoire : les « clients » du coach existent (pas de DDP réel), la
 * planification STRUCTURÉE écrit dans l'état partagé (visible à la lecture
 * LIVE suivante), la bibliothèque du coach est déterministe. Zéro réseau.
 *
 * Le MODE est dérivé de la forme des credentials : e-mail + code (sans
 * `autologin_token`) = la forme capture ; `autologin_token` seul = la forme
 * persistée. En brouillon, l'autorité UNIQUE est la clé env.
 *
 * (Chargement paresseux du config : `process.env` est posé avant le 1er
 * `isMockSource` — le `beforeAll` re-charge la clé env, autorité UNIQUE.)
 */
process.env.HALEX_MOCK_QUICKCOACH = "true";

import { describe, it, expect, beforeAll } from "vitest";
import { registry } from "../src/connectors/registry.js";
import { _resetConfigForTests } from "../src/config-loader.js";

beforeAll(() => {
  _resetConfigForTests();
});

const connector = registry.get("quickcoach");
const CREDS = () => ({ email: "coach@mock.qc", code: "000000", base_url: "mock://quickcoach" });
const C1 = { externalId: "qc_demo1", externalName: "Client QuickCoach (démo 1)" };

/** Fenêtre canonique du semis : `[aujourd'hui-90j, aujourd'hui]`. */
function window(): { startDate: string; endDate: string } {
  const endDate = new Date().toISOString().slice(0, 10);
  const startDate = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
  return { startDate, endDate };
}

describe("connecteur QuickCoach — brouillon (fausse API en mémoire)", () => {
  it("isMockConnection : la clé env est l'autorité UNIQUE", () => {
    expect(connector.isMockConnection!()).toBe(true);
  });

  it("listAccounts : les clients du coach (pas de DDP réel)", async () => {
    const refs = await connector.listAccounts(CREDS());
    expect(refs.length).toBe(3);
    expect(refs[0]!.externalId).toBe("self");
    expect(refs[1]!.externalId).toBe("qc_demo1");
    expect(refs[2]!.externalId).toBe("qc_demo2");
  });

  it("fetchWorkouts : le semis déterministe du profil strength", async () => {
    const rows = await connector.fetchWorkouts(CREDS(), C1, window());
    expect(rows.length).toBeGreaterThan(0);
    for (const r of rows) {
      expect(r.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(r.summary).toBeDefined();
    }
  });

  it("fetchMetrics : rpe + poids corporel (clés manifeste)", async () => {
    const rows = await connector.fetchMetrics(CREDS(), C1, window());
    expect(rows.length).toBeGreaterThan(0);
    for (const m of rows) {
      expect("body_weight" in m.values).toBe(true);
      expect("rpe" in m.values).toBe(true);
    }
  });

  it("searchLibrary : la bibliothèque du coach (réf quickcoachExerciseId)", async () => {
    const matches = await connector.searchLibrary!(CREDS(), "dips", 5);
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]!.title).toBe("Dips");
    expect(matches[0]!.quickcoachExerciseId).toBe("qcex_dips");
  });

  it("planWorkout : la séance entre dans l'état partagé (lecture LIVE suivante)", async () => {
    const res = await connector.planWorkout!(CREDS(), C1, {
      name: "Force Pecs",
      date: "2026-12-20",
      exercises: [{ quickcoachExerciseId: "qcex_bench", sets: 4, reps: 5 }],
    });
    expect(res.ok).toBe(true);
    const rows = await connector.fetchWorkouts(CREDS(), C1, { startDate: "2026-12-01", endDate: "2026-12-31" });
    expect(rows.some((r) => r.title === "Force Pecs")).toBe(true);
  });

  it("planWorkout (dryRun) : valide SANS écrire (preview, état partagé intact)", async () => {
    const before = (await connector.fetchWorkouts(CREDS(), C1, window())).length;
    const res = await connector.planWorkout!(CREDS(), C1, {
      name: "Force DRY",
      date: "2026-12-21",
      exercises: [{ quickcoachExerciseId: "qcex_bench", sets: 4, reps: 5 }],
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(typeof res.preview).toBe("string");
    // Rien d'écrit : l'état partagé est intact.
    const rows = await connector.fetchWorkouts(CREDS(), C1, window());
    expect(rows.length).toBe(before);
    expect(rows.some((r) => r.title === "Force DRY")).toBe(false);
  });

  it("planWorkout (TEXTE) : refus explicite (un plan QuickCoach est une liste d'exercices)", async () => {
    const res = await connector.planWorkout!(CREDS(), C1, { name: "Note libre", date: "2026-12-22" });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/STRUCTURÉE/);
  });
});

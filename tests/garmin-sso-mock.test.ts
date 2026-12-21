/**
 * Mode SSO Garmin — BROUILLON (`HALEX_MOCK_GARMIN=true`). La fausse API en
 * mémoire : le compte `self` du login existe (pas de SSO réel), la
 * planification écrit dans l'état partagé (visible à la lecture LIVE
 * suivante), le passthrough lit/écrit l'état. Aucun réseau.
 *
 * Le MODE est dérivé de la forme des credentials : `username`+`password`
 * (sans `api_key`) → SSO. La clé API (`api_key`) reste LECTURE SEULE (refus).
 *
 * (Chargement paresseux du config : `process.env` est posé avant le 1er
 * `isMockSource` — le `beforeAll` re-charge la clé env, autorité UNIQUE.)
 */
process.env.HALEX_MOCK_GARMIN = "true";

import { describe, it, expect, beforeAll } from "vitest";
import { registry } from "../src/connectors/registry.js";
import { _resetConfigForTests } from "../src/config-loader.js";

beforeAll(() => {
  _resetConfigForTests();
});

const connector = registry.get("garmin");
const SELF = { externalId: "self", externalName: "" };
const CREDS = () => ({ username: "coach@garmin.com", password: "pw-ss0", base_url: "mock://garmin" });

describe("connecteur Garmin — mode SSO (brouillon, fausse API en mémoire)", () => {
  it("listAccounts : le compte `self` du login existe (pas de SSO réel)", async () => {
    const refs = await connector.listAccounts(CREDS());
    expect(refs).toHaveLength(1);
    expect(refs[0]!.externalId).toBe("self");
    expect(refs[0]!.externalName).toContain("SSO");
  });

  it("planWorkout : la séance entre dans l'état partagé (lecture LIVE suivante)", async () => {
    const res = await connector.planWorkout!(CREDS(), SELF, {
      name: "Sortie 10 km",
      date: "2026-11-20",
      sportName: "Course",
      durationMin: 30,
    });
    expect(res.ok).toBe(true);
    const rows = await connector.fetchWorkouts(CREDS(), SELF, { startDate: "2026-11-01", endDate: "2026-12-31" });
    expect(rows.some((r) => r.title === "Sortie 10 km")).toBe(true);
  });

  it("passthroughCall : lecture de l'état partagé (Bearer émulé)", async () => {
    const out = await connector.passthroughCall!(CREDS(), SELF, { method: "GET", path: "/workout-service/workouts" });
    expect(out.status).toBe(200);
    expect(Array.isArray(out.data)).toBe(true);
  });

  it("planWorkout (dryRun) : valide SANS écrire (preview, état partagé intact)", async () => {
    const before = (await connector.fetchWorkouts(CREDS(), SELF, { startDate: "2026-11-01", endDate: "2026-12-31" })).length;
    const res = await connector.planWorkout!(CREDS(), SELF, {
      name: "Sortie DRY",
      date: "2026-11-25",
      sportName: "Course",
      durationMin: 30,
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(typeof res.preview).toBe("string");
    // Rien d'écrit : l'état partagé est intact.
    const rows = await connector.fetchWorkouts(CREDS(), SELF, { startDate: "2026-11-01", endDate: "2026-12-31" });
    expect(rows.length).toBe(before);
    expect(rows.some((r) => r.title === "Sortie DRY")).toBe(false);
  });

  it("mode CLÉ API : refus explicite (pas de planWorkout ni de passthrough)", async () => {
    const keyCreds = { api_key: "gapi_key_x", base_url: "mock://garmin" };
    const res = await connector.planWorkout!(keyCreds, SELF, { name: "X", date: "2026-11-20" });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/lecture seule/);
    await expect(
      connector.passthroughCall!(keyCreds, SELF, { method: "GET", path: "/planned/trainings/" }),
    ).rejects.toThrow(/lecture seule/);
  });
});

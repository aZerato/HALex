import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { PolicyService, SensitiveFieldError } from "../src/privacy/policy-service.js";
import { PrivacyFilter } from "../src/privacy/filter.js";

/**
 * Tests stricts anti-fuite : PII, IDs externes, champs masqués par défaut.
 * Toute donnée sortante (Zone 2) est construite par PrivacyFilter seul.
 */

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

let tmpDir: string;
let db: ReturnType<typeof openDb>;
let policy: PolicyService;
let filter: PrivacyFilter;

let athleteUuid: string;
let thAccount: string;
let noAccount: string;

const COACH_ID = "coach-1";

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "halex-test-"));
  const dbPath = path.join(tmpDir, "halex.db");
  db = openDb(dbPath);
  db.raw
    .prepare("INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(COACH_ID, "coach", "Coach Test", 0, 1, "salt:hash", Date.now());
  policy = new PolicyService(db, COACH_ID);
  policy.seedGlobalDefaults();
  filter = new PrivacyFilter(db, COACH_ID);

  const raw = db.raw;
  raw.exec("BEGIN");
  raw
    .prepare("INSERT INTO platform_connections (id, coach_id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("conn-1", COACH_ID, "trainheroic", "TH", "v1:xxx", Date.now());
  raw
    .prepare("INSERT INTO platform_accounts (id, connection_id, external_id, external_name, source, last_synced_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("acc-1", "conn-1", "EXT-TH-001", "Marc Dupont", "trainheroic", Date.now());
  raw
    .prepare("INSERT INTO platform_accounts (id, connection_id, external_id, external_name, source, last_synced_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("acc-2", "conn-1", "EXT-TH-002", "Autre Personne", "trainheroic", Date.now());
  raw
    .prepare("INSERT INTO athletes (id, coach_id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("ath-1", COACH_ID, "Marc Dupont", "Faucon", "ATH-042", "Antécédent périostite — privé", Date.now());
  raw
    .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
    .run("link-1", "ath-1", "trainheroic", "acc-1", Date.now());
  raw
    .prepare(
      `INSERT INTO workouts (id, source, platform_account_id, external_workout_id, date, title, summary_json, detail_json, comments, duration_min, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .run(
        "w-1",
        "trainheroic",
        "acc-1",
        "EXT-W-001",
        "2026-12-01",
        "Squats & gainage",
        JSON.stringify({ type: "strength", main_lift: "Squats" }),
        JSON.stringify({ sets: 5, weight: 100 }),
        "Jambes lourdes, tension tibia gauche (note sensible).",
        60,
        Date.now(),
      );
  raw
    .prepare(
      `INSERT INTO metrics (id, source, platform_account_id, date, values_json, recorded_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .run(
        "m-1",
        "trainheroic",
        "acc-1",
        // Date RELATIVE à « maintenant » (toujours dans la fenêtre `days: 14`) —
        // une date absolue (ex. 2026-12-01) finit par sortir de la fenêtre.
        new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10),
        JSON.stringify({ hrv_rmssd: 52, resting_hr: 58, sleep_quality: 3, fatigue: 4, rpe: 8, body_weight: 78.2, free_text: "raideur au réveil" }),
        Date.now(),
      );
  raw.exec("COMMIT");

  athleteUuid = "ath-1";
  thAccount = "acc-1";
  noAccount = "acc-2";
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

describe("pare-feu — pseudonymisation", () => {
  it("l'agent ne voit que ATH-XXX + pseudo (jamais le nom réel)", () => {
    const list = filter.listAthletes();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      athleteId: "ATH-042",
      alias: "Faucon",
      linkedSources: ["trainheroic"],
    });
    const serialized = JSON.stringify(list);
    expect(serialized).not.toContain("Dupont");
    expect(serialized).not.toContain("ath-1");
    expect(serialized).not.toContain("coach_notes");
  });

  it("un code inconnu ne révèle pas d'identité", () => {
    const res = filter.getWorkouts({
      opaqueCode: "ATH-999",
      source: "all",
      startDate: "2026-11-01",
      endDate: "2026-12-08",
      summaryOnly: true,
    });
    expect(res.ok).toBe(false);
    expect(res.note).toContain("ATH-999");
  });
});

describe("pare-feu — séances", () => {
  const window = {
    opaqueCode: "ATH-042",
    source: "all" as const,
    startDate: "2026-11-01",
    endDate: "2026-12-08",
    summaryOnly: true,
  };

  it("external_workout_id, PII brute et nom réel ne traversent jamais", () => {
    const res = filter.getWorkouts(window);
    expect(res.ok).toBe(true);
    const payload = JSON.stringify(res.data);
    expect(payload).not.toContain("EXT-W-001");
    expect(payload).not.toContain("EXT-TH-001");
    expect(payload).not.toContain("Dupont");
    expect(res.data!.workouts).toHaveLength(1);
    const w = res.data!.workouts[0]!;
    expect(w.source).toBe("trainheroic");
    expect(w.title).toBe("Squats & gainage");
    expect(w.summary).toEqual({ type: "strength", main_lift: "Squats" });
  });

  it("summaryOnly=true omet le détail série par série", () => {
    const res = filter.getWorkouts(window);
    expect(res.data!.workouts[0]!.detail).toBeUndefined();
  });

  it("le détail n'apparaît que si `workouts.detail` est exposé (standard ici)", () => {
    const res = filter.getWorkouts({ ...window, summaryOnly: false });
    expect(res.data!.workouts[0]!.detail).toEqual({ sets: 5, weight: 100 });
  });

  it("le commentaire libre est masqué par défaut, puis exposé après acquittement", () => {
    const res0 = filter.getWorkouts(window);
    expect(res0.data!.workouts[0]!.comments).toBeUndefined();

    // Activation sensible sans acquittement : refusé.
    expect(() =>
      policy.setExposure({
        scope: "athlete",
        athleteId: athleteUuid,
        source: "trainheroic",
        fieldKey: "workouts.comments",
        isExposed: 1,
      }),
    ).toThrowError(SensitiveFieldError);

    policy.setExposure({
      scope: "athlete",
      athleteId: athleteUuid,
      source: "trainheroic",
      fieldKey: "workouts.comments",
      isExposed: 1,
      acknowledged: true,
    });
    const res1 = filter.getWorkouts({ ...window, summaryOnly: false });
    expect(res1.data!.workouts[0]!.comments).toContain("tension tibia");
  });
});

describe("pare-feu — métriques", () => {
  it("masquage par défaut : seules les clés standard traversent", () => {
    const res = filter.getMetrics({ opaqueCode: "ATH-042", source: "trainheroic", days: 14 });
    expect(res.ok).toBe(true);
    const m = res.data!.metrics[0]!;
    expect(m.values).toEqual({ rpe: 8 }); // hrv/rep/sommeil/fatigue/poids/texte masqués
  });

  it("si aucun champ n'est autorisé : liste vide + note explicite", () => {
    // On masque même le RPE pour cet athlète.
    policy.setExposure({
      scope: "athlete",
      athleteId: athleteUuid,
      source: "trainheroic",
      fieldKey: "metrics.rpe",
      isExposed: 0,
    });
    const res = filter.getMetrics({ opaqueCode: "ATH-042", source: "trainheroic", days: 14 });
    expect(res.data!.metrics).toHaveLength(0);
    expect(res.data!.maskedNote).toContain("masquées par la politique");
  });

  it("aucune donnée synchronisée : message distinct du masquage (pas de fausse note de politique)", () => {
    // ath-2 liée à acc-2 (aucune métrique stockée) : le message ne doit PAS
    // invoquer « masqués par la politique » — la politique peut bien exposer,
    // il n'y a juste aucune valeur synchronisée.
    const raw = db.raw;
    raw
      .prepare("INSERT INTO athletes (id, coach_id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("ath-2", COACH_ID, "Autre Personne", "Choucas", "ATH-043", null, Date.now());
    raw
      .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
      .run("link-2", "ath-2", "trainheroic", "acc-2", Date.now());
    const res = filter.getMetrics({ opaqueCode: "ATH-043", source: "trainheroic", days: 90 });
    expect(res.ok).toBe(true);
    expect(res.data!.metrics).toHaveLength(0);
    expect(res.data!.maskedNote).toContain("Aucune métrique synchronisée");
    expect(res.data!.maskedNote).not.toContain("masqués par la politique");
  });

  it("aucune clé inconnue ne peut fuiter (allowlist stricte)", () => {
    // Réexposition RPE pour vérifier l'allowlist sur un autre jeu de valeurs.
    policy.setExposure({
      scope: "athlete",
      athleteId: athleteUuid,
      source: "trainheroic",
      fieldKey: "metrics.rpe",
      isExposed: 1,
    });
    const res = filter.getMetrics({ opaqueCode: "ATH-042", source: "trainheroic", days: 14 });
    const keys = Object.keys(res.data!.metrics[0]!.values).sort();
    // hrV/FC/sommeil/fatigue/poids/texte restent masqués (masquage athlète ou global par défaut).
    expect(keys).toEqual(expect.arrayContaining(["rpe"]));
    expect(keys).not.toContain("hrv_rmssd");
    expect(keys).not.toContain("free_text");
  });
});

describe("pare-feu — gouvernance (masquage par défaut)", () => {
  it("hard_blocked : impossible à exposer, même avec acquittement", () => {
    expect(() =>
      policy.setExposure({
        scope: "global",
        source: "trainheroic",
        fieldKey: "identity.real_name",
        isExposed: 1,
        acknowledged: true,
      }),
    ).toThrow(/structurellement/);
  });

  it("le manifeste IA reflète l'exposition effective", () => {
    const res = filter.getPrivacyManifest("ATH-042");
    expect(res.ok).toBe(true);
    expect(res.data!.athleteId).toBe("ATH-042");
    const th = res.data!.sources.find((s) => s.source === "trainheroic")!;
    const keys = th.fields.map((f) => f.fieldKey);
    expect(keys.length).toBeGreaterThan(0);
  });
});

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { PolicyService, SensitiveFieldError } from "../src/privacy/policy-service.js";
import { PrivacyFilter } from "../src/privacy/filter.js";
import { encryptCredentials } from "../src/crypto/vault.js";
import { addWorkout } from "../src/connectors/mock-state.js";

/**
 * Tests stricts anti-fuite : PII, IDs externes, champs masqués par défaut.
 * Toute donnée sortante (Zone 2) est construite par PrivacyFilter seul —
 * les lectures sont LIVE sur la fausse API du brouillon
 * (`HALEX_MOCK_TRAINHEROIC`), avec de VRAIS credentials chiffrés (le
 * pare-feu les déchiffre en Zone 1 pour lire la plateforme).
 */

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

let tmpDir: string;
let db: ReturnType<typeof openDb>;
let policy: PolicyService;
let filter: PrivacyFilter;

let athleteUuid: string;

const COACH_ID = "coach-1";

function isoDaysFromNow(n: number): string {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

function isoDaysAgo(n: number): string {
  return new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
}

beforeAll(() => {
  process.env.HALEX_MOCK_TRAINHEROIC = "true";
  process.env.HALEX_MASTER_KEY = KEY;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "halex-test-"));
  const dbPath = path.join(tmpDir, "halex.db");
  db = openDb(dbPath);
  db.raw
    .prepare("INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(COACH_ID, "coach", "Coach Test", 0, 1, "salt:hash", Date.now());
  policy = new PolicyService(db, COACH_ID);
  policy.seedGlobalDefaults();
  filter = new PrivacyFilter(db, KEY, COACH_ID);

  const raw = db.raw;
  // Connexion TH brouillon avec de VRAIS credentials chiffrés (AES-256-GCM)
  // : le pare-feu les déchiffre en Zone 1 pour la lecture LIVE.
  const creds = { email: "coach@mock", password: "motdepasse" };
  raw
    .prepare("INSERT INTO platform_connections (id, coach_id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("conn-1", COACH_ID, "trainheroic", "TH", encryptCredentials(creds, KEY), Date.now());
  raw
    .prepare("INSERT INTO platform_accounts (id, connection_id, external_id, external_name, source, last_synced_at) VALUES (?, ?, ?, ?, ?, ?)")
    .run("acc-1", "conn-1", "EXT-TH-001", "Marc Dupont", "trainheroic", Date.now());
  raw
    .prepare("INSERT INTO athletes (id, coach_id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("ath-1", COACH_ID, "Marc Dupont", "Faucon", "ATH-042", "Antécédent périostite — privé", Date.now());
  raw
    .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
    .run("link-1", "ath-1", "trainheroic", "acc-1", Date.now());
  // Un 2ᵉ athlète SANS aucun compte lié : le cas « aucune donnée à lire ».
  raw
    .prepare("INSERT INTO athletes (id, coach_id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("ath-2", COACH_ID, "Autre Personne", "Choucas", "ATH-043", null, Date.now());

  athleteUuid = "ath-1";

  // Séance PLANIFIÉE poussée dans l'état brouillon (= la « plateforme ») :
  // écriture → lecture LIVE, sert à vérifier la dérivation `planned`.
  addWorkout("trainheroic", "EXT-TH-001", "strength", {
    externalWorkoutId: "th-plan-test-1",
    date: isoDaysFromNow(3),
    title: "Séance planifiée",
    summary: { type: "strength", main_lift: "Squats" },
    detail: null,
    durationMin: null,
  });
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
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      athleteId: "ATH-042",
      alias: "Faucon",
      linkedSources: ["trainheroic"],
    });
    const serialized = JSON.stringify(list);
    // Jamais les noms réels, les UUID internes ni les notes coach ;
    // les pseudos (alias) sont, eux, exposés (c'est leur rôle).
    expect(serialized).not.toContain("Dupont");
    expect(serialized).not.toContain("Autre Personne");
    expect(serialized).not.toContain("ath-1");
    expect(serialized).not.toContain("coach_notes");
  });

  it("un code inconnu ne révèle pas d'identité", async () => {
    const res = await filter.getWorkouts({
      opaqueCode: "ATH-999",
      source: "all",
      startDate: isoDaysAgo(30),
      endDate: isoDaysAgo(7),
      summaryOnly: true,
    });
    expect(res.ok).toBe(false);
    expect(res.note).toContain("ATH-999");
  });
});

describe("pare-feu — séances (lecture LIVE)", () => {
  // Fenêtre couvrant le semis brouillon `[aujourd'hui-90j, aujourd'hui]`
  // + le « futur » (la séance planifiée à J+3).
  const window = {
    opaqueCode: "ATH-042",
    source: "all" as const,
    startDate: isoDaysAgo(90),
    endDate: isoDaysFromNow(7),
    summaryOnly: true,
  };

  it("external_workout_id, PII brute et nom réel ne traversent jamais", async () => {
    const res = await filter.getWorkouts(window);
    expect(res.ok).toBe(true);
    const payload = JSON.stringify(res.data);
    expect(payload).not.toContain("EXT-TH-001");
    expect(payload).not.toContain("Dupont");
    expect(res.data!.workouts.length).toBeGreaterThan(0);
    for (const w of res.data!.workouts) {
      expect(w.source).toBe("trainheroic");
    }
  });

  it("la séance planifiée remonte en LIVE avec `planned: true` (dérivée de la date)", async () => {
    const res = await filter.getWorkouts(window);
    const planned = res.data!.workouts.find((w) => w.date === isoDaysFromNow(3));
    expect(planned).toBeDefined();
    expect(planned!.planned).toBe(true);
    // Les séances passées restent `planned: false`.
    expect(res.data!.workouts.some((w) => w.planned === false)).toBe(true);
  });

  it("summaryOnly=true omet le détail série par série", async () => {
    const res = await filter.getWorkouts(window);
    for (const w of res.data!.workouts) {
      expect(w.detail).toBeUndefined();
    }
  });

  it("le détail n'apparaît que si `workouts.detail` est exposé (standard ici)", async () => {
    const res = await filter.getWorkouts({ ...window, summaryOnly: false });
    // Les séances semées portent un détail : il franchit (standard exposé).
    expect(res.data!.workouts.some((w) => w.detail !== undefined)).toBe(true);
  });

  it("le détail s'efface si `workouts.detail` est désactivé (surcharge athlète)", async () => {
    policy.setExposure({
      scope: "athlete",
      athleteId: athleteUuid,
      source: "trainheroic",
      fieldKey: "workouts.detail",
      isExposed: 0,
    });
    const res = await filter.getWorkouts({ ...window, summaryOnly: false });
    for (const w of res.data!.workouts) {
      expect(w.detail).toBeUndefined();
    }
  });

  it("le commentaire libre est masqué par défaut, puis exposé après acquittement", async () => {
    const res0 = await filter.getWorkouts({ ...window, summaryOnly: false });
    for (const w of res0.data!.workouts) {
      expect(w.comments).toBeUndefined();
    }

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
    const res1 = await filter.getWorkouts({ ...window, summaryOnly: false });
    // Les notes libres de l'athlète franchissent (masquage levé).
    expect(res1.data!.workouts.some((w) => w.comments !== undefined)).toBe(true);
  });
});

describe("pare-feu — métriques (lecture LIVE)", () => {
  it("masquage par défaut : seules les clés standard traversent", async () => {
    const res = await filter.getMetrics({ opaqueCode: "ATH-042", source: "trainheroic", days: 90 });
    expect(res.ok).toBe(true);
    expect(res.data!.metrics.length).toBeGreaterThan(0);
    for (const m of res.data!.metrics) {
      // `body_weight` / `free_text` sont sensibles → masquées ; seul le RPE
      // (standard) franchit.
      expect(Object.keys(m.values)).toEqual(["rpe"]);
    }
    // Au moins une valeur RPE réelle (pas que des `null`).
    expect(res.data!.metrics.some((m) => m.values.rpe != null)).toBe(true);
  });

  it("si aucun champ n'est autorisé : liste vide + note explicite", async () => {
    // On masque même le RPE pour cet athlète.
    policy.setExposure({
      scope: "athlete",
      athleteId: athleteUuid,
      source: "trainheroic",
      fieldKey: "metrics.rpe",
      isExposed: 0,
    });
    const res = await filter.getMetrics({ opaqueCode: "ATH-042", source: "trainheroic", days: 90 });
    expect(res.data!.metrics).toHaveLength(0);
    expect(res.data!.maskedNote).toContain("masquées par la politique");
  });

  it("aucune donnée à lire : message distinct du masquage (pas de fausse note de politique)", async () => {
    // ATH-043 sans AUCUN compte lié : la plateforme n'a rien à lire — le
    // message ne doit PAS invoquer « masqués par la politique ».
    const res = await filter.getMetrics({ opaqueCode: "ATH-043", source: "all", days: 90 });
    expect(res.ok).toBe(true);
    expect(res.data!.metrics).toHaveLength(0);
    expect(res.data!.maskedNote).toContain("Aucune valeur métrique retournée");
    expect(res.data!.maskedNote).not.toContain("masquées par la politique");
  });

  it("aucune clé inconnue ne peut fuiter (allowlist stricte)", async () => {
    // Réexposition RPE pour vérifier l'allowlist sur un autre jeu de valeurs.
    policy.setExposure({
      scope: "athlete",
      athleteId: athleteUuid,
      source: "trainheroic",
      fieldKey: "metrics.rpe",
      isExposed: 1,
    });
    const res = await filter.getMetrics({ opaqueCode: "ATH-042", source: "trainheroic", days: 90 });
    const keys = Object.keys(res.data!.metrics[0]!.values).sort();
    // `body_weight`/`free_text` restent masquées (masquage par défaut).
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

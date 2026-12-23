import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { PolicyService } from "../src/privacy/policy-service.js";
import { scrubRawResponse, type ScrubContext } from "../src/privacy/scrub.js";

/**
 * Tests de l'épureur du passthrough natif (`src/privacy/scrub.ts`) :
 * PII/GPS/secrets systématiques, références d'athlète → opaque, politique
 * par champ sur les valeurs de métriques.
 */

let tmpDir: string;
let policy: PolicyService;
let mainDb: ReturnType<typeof openDb>;
let overrideDb: ReturnType<typeof openDb> | null = null;

const LINKED = [{ externalId: "usr_L1", opaqueCode: "ATH-001", alias: "Faucon" }];
const PREFIXES = ["usr_"];

function ctx(overrides: Partial<ScrubContext> = {}): ScrubContext {
  return {
    linkedAccounts: LINKED,
    sensitiveIdPrefixes: PREFIXES,
    policy,
    athleteDbId: null,
    source: "nolio",
    ...overrides,
  };
}

function scrub(input: unknown, c?: Partial<ScrubContext>): { value: any; masked: string[] } {
  return scrubRawResponse(input, ctx(c));
}

const COACH_ID = "coach-test";

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "halex-scrub-"));
  mainDb = openDb(path.join(tmpDir, "halex.db"));
  mainDb.raw
    .prepare("INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(COACH_ID, "coach", "Coach Test", 0, 1, "salt:hash", Date.now());
  policy = new PolicyService(mainDb, COACH_ID);
  policy.seedGlobalDefaults();
});

afterAll(() => {
  // Fermer les handles SQLite avant de pouvoir effacer le dossier (Windows).
  overrideDb?.raw.close();
  mainDb.raw.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe("scrub — masquage systématique (hard_blocked)", () => {
  it("masque PII d'identité sans condition", () => {
    const { value } = scrub({
      first_name: "Jean",
      last_name: "Dupont",
      email: "j@e.x",
      date_of_birth: "1990-01-01",
      phone: "06 01 02 03 04",
      address: "1 rue X",
    });
    for (const k of ["first_name", "last_name", "email", "date_of_birth", "phone", "address"]) {
      expect(value[k]).toBe("[masqué]");
    }
  });

  it("masque GPS / localisation", () => {
    const { value } = scrub({
      lat: 45.18,
      lng: 5.72,
      latitude: 45.18,
      longitude: 5.72,
      coordinates: [
        [45.18, 5.72],
        [45.19, 5.73],
      ],
      track: { points: [[1, 2]] },
      distance: { value: 10, unit: "km" },
    });
    for (const k of ["lat", "lng", "latitude", "longitude", "coordinates", "track"]) {
      expect(value[k]).toBe("[masqué]");
    }
    expect(value.distance.value).toBe(10); // la distance n'est pas une coordonnée
  });

  it("masque tokens / secrets", () => {
    const { value } = scrub({ api_key: "nolio_sk_x", access_token: "t", password: "p", token: "tk" });
    for (const k of ["api_key", "access_token", "password", "token"]) {
      expect(value[k]).toBe("[masqué]");
    }
  });
});

describe("scrub — profil de compte (Garmin `author` / `ownerId` / GPS)", () => {
  it("masque le bloc `author` EN ENTIER (nom réel, images, ids)", () => {
    const { value, masked } = scrub({
      workoutId: 1234,
      workoutName: "Sortie vélo",
      author: {
        userProfilePk: 62899416,
        displayName: "375fb63b-dbe1-4017-b343-559e9860bed8",
        fullName: "Jean-Philippe Cartoux",
        profileImgNameMedium: "f3cf…-62899416.png",
        userPro: false,
        vivokidUser: false,
      },
      ownerId: 62899416,
    });
    expect(value.author).toBe("[masqué]");
    expect(value.ownerId).toBe("[masqué]");
    expect(value.workoutName).toBe("Sortie vélo"); // la donnée métier passe
    expect(masked).toContain("author");
    expect(masked).toContain("ownerId");
    // Le nom réel ne franchit JAMAIS.
    expect(JSON.stringify(value)).not.toContain("Cartoux");
    expect(JSON.stringify(value)).not.toContain("62899416");
  });

  it("masque le GPS d'une activité (camelCase `startLatitude`/`startLongitude`)", () => {
    const { value } = scrub({
      activityId: 9,
      startLatitude: 45.18,
      startLongitude: 5.72,
      distance: 10,
    });
    expect(value.startLatitude).toBe("[masqué]");
    expect(value.startLongitude).toBe("[masqué]");
    expect(value.distance).toBe(10);
  });
});

describe("scrub — références d'athlète (jamais d'id externe en Zone 2)", () => {
  it("objet lié → opaque + pseudo", () => {
    const { value, masked } = scrub({ id: "usr_L1", name: "Jean Dupont", email: "x@y.z" });
    expect(value.id).toBe("ATH-001");
    expect(value.name).toBe("Faucon");
    expect(value.email).toBe("[masqué]");
    expect(masked).toContain("email");
  });

  it("chaîne brute liée → opaque (écho `athletes: [\"usr_…\"]`)", () => {
    const { value } = scrub({ athletes: ["usr_L1"], group: null });
    expect(value.athletes[0]).toBe("ATH-001");
  });

  it("objet non lié → placeholder neutre", () => {
    const { value, masked } = scrub({ id: "usr_AUTRE", name: "Autre" });
    expect(value.id).toBe("[compte externe non lié]");
    expect(value.name).toBe("[masqué]");
    expect(masked).toContain("name");
  });

  it("chaîne brute non liée → placeholder", () => {
    const { value } = scrub(["usr_EVEN"]);
    expect(value[0]).toBe("[compte externe non lié]");
  });

  it("les ressources non-athlètes gardent leur `name` (séance, sport, groupe)", () => {
    const { value } = scrub({
      workout: { id: "ptrn_A", name: "Intervalle 3 × 8 min" },
      sport: { id: "spt_C", name: "Course" },
      group: { id: "grp_G", name: "Équipe A" },
    });
    expect(value.workout.name).toBe("Intervalle 3 × 8 min");
    expect(value.sport.name).toBe("Course");
    expect(value.group.name).toBe("Équipe A");
  });
});

describe("scrub — politique par champ sur les valeurs de métriques", () => {
  it("item sensible non exposé → null + tracé ; standard exposé → conservé", () => {
    const map = { mti_h: "hrv_rmssd", mti_r: "rpe", mti_x: null };
    const { value, masked } = scrub(
      {
        rows: [
          { item: "mti_h", value: 52 },
          { item: "mti_r", value: 6 },
          { item: "mti_x", value: 9 },
          { item: "mti_inconnu", value: 3 },
        ],
      },
      { metricKeyById: map },
    );
    expect(value.rows[0].value).toBeNull(); // hrv : sensible_hidden_by_default (global)
    expect(masked).toContain("metrics.hrv_rmssd");
    expect(value.rows[1].value).toBe(6); // rpe : standard (exposé par défaut)
    expect(value.rows[2].value).toBe(9); // item inconnu du manifeste → laissé passer
    expect(value.rows[3].value).toBe(3);
  });

  it("surcharge athlète : l'item sensible exposé pour CET athlète franchit", () => {
    overrideDb = openDb(path.join(tmpDir, "override.db"));
    overrideDb.raw
      .prepare("INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(COACH_ID, "coach", "Coach Test", 0, 1, "salt:hash", Date.now());
    const pol = new PolicyService(overrideDb, COACH_ID);
    pol.seedGlobalDefaults();
    pol.setExposure({
      scope: "athlete",
      athleteId: "ath-X",
      source: "nolio",
      fieldKey: "metrics.hrv_rmssd",
      isExposed: 1,
      acknowledged: true,
    });
    const { value } = scrub({ item: "mti_h", value: 52 }, {
      policy: pol,
      athleteDbId: "ath-X",
      metricKeyById: { mti_h: "hrv_rmssd" },
    });
    expect(value.value).toBe(52);
  });
});

describe("scrub — propriétés", () => {
  it("n'est jamais mutatif : l'entrée brute est intacte", () => {
    const input = { first_name: "A", profile: { id: "usr_L1", name: "B" } };
    const snapshot = JSON.stringify(input);
    scrub(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it("parcourt les structures imbriquées (tableaux d'objets, profondeur)", () => {
    const { value } = scrub({ a: [{ b: [{ c: "usr_EVEN", email: "e@f.g" }] }] });
    expect(value.a[0].b[0].email).toBe("[masqué]");
    expect(value.a[0].b[0].c).toBe("[compte externe non lié]");
  });
});

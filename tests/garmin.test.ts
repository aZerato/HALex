/**
 * Intégration connecteur Garmin — Personal API réelle (émulation HTTP locale).
 *
 * Le serveur émulé reproduit le contrat de la Personal API :
 *  - échange de token `POST /personalapitoken-service/personal-api/personal-
 *    api-key/token` avec `Authorization: ApiKey <clé>` → corps = **JWT nu**
 *    (texte, pas du JSON) ;
 *  - appels de données : `Authorization: Bearer <jwt>` + en-tête `Accept`
 *    wildcard (`application/json` → HTTP 406, comme l'API réelle) ;
 *  - `429` porte `retryInSeconds` (le connecteur doit honorer + retenter) ;
 *  - plage hors des données émulées → 204 sans corps (« jour vide ») ;
 *  - les DTO d'activité portent `startLatitude`/`startLongitude` (GPS) —
 *    JAMAIS recopiés par le connecteur (hard_blocked structurel).
 *
 * Aucun appel sortant : 127.0.0.1 uniquement.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

// Hérmétique : le chemin réseau réel (pas la fausse API `mock://`).
process.env.HALEX_MOCK_GARMIN = "false";

const { registry } = await import("../src/connectors/registry.js");
const connector = registry.get("garmin");

const API_KEY = "gapi_key_teste_1234";
const JWT = "eyJhbGciOi0ganN0LXRlc3QifQ.cign.ature";

// --- Données émulées (plage 2026-11-01..2026-12-01) --------------------------
const MIN = "2026-11-01";
const MAX = "2026-12-01";

// Champs CONFORMES au DTO réel de la Personal API (vérifié) :
//  - `activityName` (pas `name`) ;
//  - `startTimeLocal` (pas `startLocal`) — string « YYYY-MM-DD HH:MM:SS »
//    (temps local encodé comme s'il était UTC) ;
//  - `activityType` = OBJET `{ typeKey, typeId }` (pas une chaîne).
// `startLocal` n'est qu'un nom de *paramètre* de tri (le défaut Garmin).
const ACTIVITIES = [
  {
    activityId: 9001,
    activityName: "Sortie 10 km",
    activityType: { typeKey: "running", typeId: 1 },
    startTimeLocal: "2026-11-20 06:45:00",
    distance: 10000, // mètres
    duration: 3300, // secondes
    elevationGain: 120, // mètres
    // GPS : présent dans le DTO réel — jamais exposé.
    startLatitude: 45.18,
    startLongitude: 5.72,
  },
  {
    activityId: 9002,
    activityName: "Fond 18 km",
    activityType: { typeKey: "running", typeId: 1 },
    startTimeLocal: "2026-11-28 07:10:00",
    distance: 18000,
    duration: 7200,
    elevationGain: 210,
    startLatitude: 45.19,
    startLongitude: 5.73,
  },
];

const DAILY = [
  { calendarDay: "2026-11-20", steps: 9800, activeCalories: 320, stress: 34, bodyBattery: 62, restingHeartRate: 54 },
  { calendarDay: "2026-11-21", steps: 6100, activeCalories: 210, stress: 28, bodyBattery: 71, restingHeartRate: 52 },
];

const HRV = [
  { calendarDate: "2026-11-20", lastNightAvg: 47 },
  { calendarDate: "2026-11-21", lastNightAvg: 51 },
];

const SLEEP = [
  { calendarDate: "2026-11-20", sleepScores: { overall: { value: 8.4 } } },
  { calendarDate: "2026-11-21", sleepScores: { overall: { value: 7.9 } } },
];

const WEIGHT = [
  { calendarDate: "2026-11-20", weight: 70250 }, // grammes
  { calendarDate: "2026-11-21", weight: 70100 },
];

// --- Journal des requêtes (assertions de contrat) ----------------------------
const requests: { path: string; query: URLSearchParams; auth: string | undefined; accept: string | undefined }[] = [];
let flakyNext = 0; // > 0 : la prochaine requête de données → 429 (honorée).
let tokenCalls = 0; // nombre d'échanges de token (hors du journal).

function inRange(v: string | null): boolean {
  return v != null && v >= MIN && v <= MAX;
}

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = u.pathname;
    const accept = req.headers.accept;
    const auth = req.headers.authorization;
    if (!p.includes("personalapitoken")) {
      requests.push({ path: p, query: u.searchParams, auth, accept });
    }

    // 1) Échange de token : `Authorization: ApiKey <clé>` → JWT NU (texte).
    if (req.method === "POST" && p === "/personalapitoken-service/personal-api/personal-api-key/token") {
      tokenCalls++;
      if (auth !== `ApiKey ${API_KEY}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "invalid api key" }));
        return;
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(JWT); // ni JSON, ni guillemets.
      return;
    }

    // 2) Contrat de données : Bearer + `Accept: */*` (sinon 406).
    if (auth !== `Bearer ${JWT}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "unauthorized" }));
      return;
    }
    if (accept === "application/json") {
      res.writeHead(406, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "not acceptable" }));
      return;
    }

    // Flaky 429 : une seule fois, pour prouver le retry sur `retryInSeconds`.
    if (flakyNext > 0) {
      flakyNext--;
      res.writeHead(429, { "content-type": "application/json", "retryinseconds": "0" });
      res.end(JSON.stringify({ message: "rate limited" }));
      return;
    }

    // 3) Plage hors des données émulées → 204 sans corps (« jour vide »).
    const empty = () => {
      res.writeHead(204, {});
      res.end();
    };
    const send = (body: unknown) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };

    if (req.method === "GET" && p === "/userprofile-service/userprofile/settings") {
      return send({ profile: { firstName: "Ath", lastName: "Garmin" }, settings: {} });
    }
    if (req.method === "GET" && p === "/activitylist-service/activities/search/activities") {
      const limit = Number(u.searchParams.get("limit") ?? 99);
      if (limit > 200) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "limit too large" }));
        return;
      }
      const start = Number(u.searchParams.get("start") ?? 0);
      const slice = ACTIVITIES.slice(start, start + limit);
      return send(slice);
    }
    if (req.method === "GET" && p === "/usersummary-service/v2/dailysummaries") {
      if (!inRange(u.searchParams.get("startDate")) || !inRange(u.searchParams.get("endDate"))) return empty();
      return send(DAILY);
    }
    const hrv = p.match(/^\/hrv-service\/hrv\/daily\/([^/]+)\/([^/]+)\/?$/);
    if (req.method === "GET" && hrv) {
      if (!inRange(hrv[1] ?? null) || !inRange(hrv[2] ?? null)) return empty();
      return send(HRV);
    }
    if (req.method === "GET" && p === "/sleep-service/sleep/dailySleepSummariesByDate") {
      if (!inRange(u.searchParams.get("startDate")) || !inRange(u.searchParams.get("endDate"))) return empty();
      return send(SLEEP);
    }
    const weight = p.match(/^\/weight-service\/weight\/all\/([^/]+)\/([^/]+)\/?$/);
    if (req.method === "GET" && weight) {
      if (!inRange(weight[1] ?? null) || !inRange(weight[2] ?? null)) return empty();
      return send(WEIGHT);
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const creds = () => ({ api_key: API_KEY, base_url: `http://127.0.0.1:${port}` });
const SELF = { externalId: "self", externalName: "" };
const WINDOW = { startDate: "2026-11-01", endDate: "2026-12-01" };

describe("connecteur Garmin — Personal API (émulation locale)", () => {
  it("listAccounts : 1 clé = 1 compte (pas d'énumération), nom best-effort", async () => {
    const refs = await connector.listAccounts(creds());
    expect(refs).toHaveLength(1);
    expect(refs[0]!.externalId).toBe("self");
    expect(refs[0]!.externalName).toContain("Ath");
    // L'échange de token est la passe de vérification : en-tête `ApiKey` (pas Bearer).
    expect(tokenCalls).toBeGreaterThan(0);
  });

  it("fetchWorkouts : Bearer + Accept */*, GPS structurellement exclu", async () => {
    flakyNext = 1; // la 1re requête de données → 429 (honorée, retry).
    const rows = await connector.fetchWorkouts(creds(), SELF, WINDOW);
    expect(rows.length).toBe(2);
    const first = rows[0]!;
    expect(first).toMatchObject({
      externalWorkoutId: "9001",
      date: "2026-11-20",
      title: "Sortie 10 km",
      durationMin: 55,
    });
    expect(first.summary).toMatchObject({ type: "running", distance_km: 10, duration_min: 55, elevation_gain_m: 120 });
    // Le GPS est LUE par l'API mais JAMAIS recopié vers le `summary` (hard_blocked).
    const all = JSON.stringify(rows);
    expect(all).not.toContain("startLatitude");
    expect(all).not.toContain("45.18");
    // Contrat : `Accept: */*` (pas `application/json` → 406) + Bearer JWT.
    for (const r of requests) {
      if (r.path.startsWith("/activitylist-service")) expect(r.accept).toBe("*/*");
      if (r.auth) expect(r.auth).toBe(`Bearer ${JWT}`);
    }
  });

  it("fetchMetrics : agrégat par date (pas/calories/stress + HRV + sommeil + poids g→kg)", async () => {
    const rows = await connector.fetchMetrics(creds(), SELF, WINDOW);
    const d1 = rows.find((m) => m.date === "2026-11-20")?.values ?? {};
    const d2 = rows.find((m) => m.date === "2026-11-21")?.values ?? {};
    expect(d1).toMatchObject({ steps: 9800, calories: 320, stress: 34, body_battery: 62, resting_hr: 54 });
    expect(d1).toMatchObject({ hrv_rmssd: 47, sleep: 8.4, body_weight: 70.25 });
    expect(d2).toMatchObject({ steps: 6100, hrv_rmssd: 51, sleep: 7.9, body_weight: 70.1 });
  });

  it("plage vide (204 / null / []) : pas d'explosion, zéro ligne", async () => {
    const rows = await connector.fetchMetrics(creds(), SELF, { startDate: "2020-01-01", endDate: "2020-01-31" });
    expect(rows).toEqual([]);
  });

  it("clé invalide : échec d'échange de token (message lisible, pas de fuite)", async () => {
    const bad = { api_key: "gapi_key_bad", base_url: `http://127.0.0.1:${port}` };
    await expect(connector.listAccounts(bad)).rejects.toThrow(/Garmin/);
  });

  it("lecture seule : pas de planWorkout / passthrough / history / bibliothèque", () => {
    expect(connector.planWorkout).toBeUndefined();
    expect(connector.passthroughCall).toBeUndefined();
    expect(connector.history).toBeUndefined();
    expect(connector.searchLibrary).toBeUndefined();
  });
});

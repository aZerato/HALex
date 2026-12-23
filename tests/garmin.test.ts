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
// Mode SSO : l'`access_token` retourné par l'échange DI émulé.
const SSO_TOKEN = "SsoAccessToken-1";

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

// SCHEDULES (mode SSO) : l'agenda du compte — la vue « upcoming workouts »
// (`GET /workout-service/schedule/workoutScheduleByPeriod`). La forme du
// DTO est celle de la référence (`reschedule_workout` : l'entrée porte
// `calendarDate` + `workout: { workoutId }` — `workout` peut être `null`).
const SCHEDULED = [
  {
    scheduledWorkoutId: 7001,
    calendarDate: "2026-11-25",
    workoutName: "Intervalle 12 km",
    sportType: { sportTypeKey: "running" },
    estimatedDurationInSecs: 3600,
    workout: { workoutId: 88888 },
  },
];

// --- Constantes du flux SSO (doivent coller à `src/connectors/garmin/sso.ts`) //
// Le serveur émulé VÉRIFIE le contrat comme le serveur réel :
//  - la page sign-in pose un cookie ; le login POST DOIT le renvoyer
//    (sinon 429 — « POST sans cookie = bloqué ») ;
//  - l'échange DI exige `Authorization: Basic base64("<client_id>:")` + le
//    corps form `{client_id, service_ticket, grant_type, service_url}` ;
//    le 1er client id DI est refusé (prouve la rotation vers le suivant).
const IOS_SERVICE_URL = "https://mobile.integration.garmin.com/gcm/ios";
const DI_GRANT_TYPE = "https://connectapi.garmin.com/di-oauth2-service/oauth/grant/service_ticket";
const FIRST_DI_CLIENT_ID = "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2";
const KNOWN_DI_CLIENT_IDS = new Set([
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2025Q2",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI_2024Q4",
  "GARMIN_CONNECT_MOBILE_ANDROID_DI",
  "GARMIN_CONNECT_MOBILE_IOS_DI",
]);
const SESSION_COOKIE = "SESSION=abc123";
const TICKET = "TICKET_123";

// --- Journal des requêtes (assertions de contrat) ----------------------------
const requests: { path: string; query: URLSearchParams; auth: string | undefined; accept: string | undefined }[] = [];
let lastUpload: Record<string, unknown> | undefined; // dernier corps `POST /workout-service/workout`.
let flakyNext = 0; // > 0 : la prochaine requête de données → 429 (honorée).
let tokenCalls = 0; // nombre d'échanges de token (hors du journal).

function inRange(v: string | null): boolean {
  return v != null && v >= MIN && v <= MAX;
}

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer(async (req, res) => {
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

    // SSO mobile (mode SSO) — endpoints injectés via `base_url`. Le Bearer est
    // l'`access_token` SSO (pas le JWT de la Personal API).
    if (req.method === "GET" && p === "/mobile/sso/en_US/sign-in") {
      // Page sign-in : pose le cookie de session (le login POST DOIT le
      // renvoyer — sinon 429, comme le serveur réel).
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": `${SESSION_COOKIE}; Path=/; HttpOnly`,
      });
      res.end("<html><title>Sign in</title></html>");
      return;
    }
    if (req.method === "POST" && p === "/mobile/api/login") {
      // STRICT : le login DOIT porter (1) le cookie posé par la page sign-in,
      // (2) `Referer`/`Origin` — sinon le serveur réel répond 429 (bloqué).
      const cookie = req.headers.cookie;
      const referer = req.headers.referer;
      const hasCookie = typeof cookie === "string" && cookie.includes("SESSION=abc123");
      const hasReferer = typeof referer === "string" && referer.includes("/mobile/sso/en_US/sign-in");
      const hasOrigin = typeof req.headers.origin === "string" && req.headers.origin.length > 0;
      if (!hasCookie || !hasReferer || !hasOrigin) {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { "status-code": "429" } }));
        return;
      }
      // Corps JSON : `username`/`password`/`rememberMe`/`captchaToken`.
      const rawLogin = await new Promise<string>((resolve, reject) => {
        let data = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => (data += c));
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      let creds: Record<string, unknown> = {};
      try {
        creds = JSON.parse(rawLogin) as Record<string, unknown>;
      } catch {
        /* corps non JSON */
      }
      if (
        typeof creds.username !== "string" ||
        creds.username.length === 0 ||
        typeof creds.password !== "string" ||
        creds.password.length === 0 ||
        creds.rememberMe !== true
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { "status-code": "400" } }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ responseStatus: { type: "SUCCESSFUL" }, serviceTicketId: TICKET }));
      return;
    }
    if (req.method === "POST" && p === "/di-oauth2-service/oauth/token") {
      // STRICT : `Authorization: Basic base64("<client_id>:")` + corps form
      // `{client_id, service_ticket, grant_type, service_url}`. Le 1er client
      // id DI est refusé (prouve la rotation vers le suivant).
      const rawDi = await new Promise<string>((resolve, reject) => {
        let data = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => (data += c));
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      const body = Object.fromEntries(new URLSearchParams(rawDi).entries()) as Record<string, string>;
      const clientId = body.client_id ?? "";
      if (
        !KNOWN_DI_CLIENT_IDS.has(clientId) ||
        body.service_ticket !== TICKET ||
        body.grant_type !== DI_GRANT_TYPE ||
        !(body.service_url ?? "").startsWith("https://mobile.integration.garmin.com")
      ) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid DI exchange" }));
        return;
      }
      const expectedAuth = "Basic " + Buffer.from(clientId + ":").toString("base64");
      if (auth !== expectedAuth) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid basic auth" }));
        return;
      }
      // Rotation : le 1er client id est refusé par Garmin (les suivants aboutissent).
      if (clientId === FIRST_DI_CLIENT_ID) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "client id rejected" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: SSO_TOKEN, refresh_token: "REFRESH" }));
      return;
    }
    // Écritures/lectures SSO : Bearer access_token.
    if (req.method === "POST" && p === "/workout-service/workout") {
      if (auth !== `Bearer ${SSO_TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "unauthorized" }));
        return;
      }
      // Le corps est journalisé : les assertions de test pin le MIROIR EXACT
      // du template de référence (`type` discriminateur, pas `ExecutableStepDTO`).
      const raw = await new Promise<string>((resolve, reject) => {
        let data = "";
        req.setEncoding("utf8");
        req.on("data", (c: string) => (data += c));
        req.on("end", () => resolve(data));
        req.on("error", reject);
      });
      lastUpload = JSON.parse(raw) as Record<string, unknown>;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ workoutId: 55555 }));
      return;
    }
    if (req.method === "POST" && p.startsWith("/workout-service/schedule/")) {
      if (auth !== `Bearer ${SSO_TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && p === "/workout-service/workouts") {
      if (auth !== `Bearer ${SSO_TOKEN}`) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "unauthorized" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          { workoutId: 55555, workoutName: "Sortie 10 km", sportType: { sportTypeKey: "running" }, estimatedDurationInSecs: 1800 },
        ]),
      );
      return;
    }

    // 2) Contrat de données : les MÊMES services sont servis au JWT (mode clé)
    //    ET au `access_token` SSO (mode SSO) — les deux Bearer sont valables
    //    sur `connectapi`. Le mode SSO n'envoie PAS `Accept: */*` (il n'est
    //    pas rejeté : seul `application/json` l'est → 406).
    if (auth !== `Bearer ${JWT}` && auth !== `Bearer ${SSO_TOKEN}`) {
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
    if (req.method === "GET" && p === "/workout-service/schedule/workoutScheduleByPeriod") {
      // Agenda (mode SSO) : la vue « upcoming workouts » de la référence —
      // les séances PLANIFIÉES, AVEC leurs dates (`calendarDate`).
      if (!inRange(u.searchParams.get("startDate")) || !inRange(u.searchParams.get("endDate"))) return empty();
      return send(SCHEDULED);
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

  it("mode CLÉ API : lecture seule — refus explicites (pas de history)", async () => {
    // `history` reste inimplémenté ; `searchLibrary` est porté par les DEUX
    // modes (catalogue EMBARQUÉ — zéro réseau, pas de session requise).
    expect(connector.history).toBeUndefined();
    expect(connector.searchLibrary).toBeDefined();
    // La bibliothèque répond EN MODE CLÉ API sans aucune session :
    const rows = await connector.searchLibrary!(creds(), "squat", 5);
    expect(rows.length).toBeGreaterThan(0);
    expect(rows[0]!.title).toBe("Squat");
    expect(rows[0]!.garminExercise).toEqual({ category: "BANDED_EXERCISES", exerciseName: "SQUAT" });
    // En mode CLÉ API, l'écriture est REFUSÉE (pas supprimée) : un refus lisible.
    const res = await connector.planWorkout!(creds(), SELF, { name: "X", date: "2026-11-20" });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/lecture seule/);
    await expect(
      connector.passthroughCall!(creds(), SELF, { method: "GET", path: "/planned/trainings/" }),
    ).rejects.toThrow(/lecture seule/);
  });

  // --- MODE SSO (lecture + écriture) — flux SSO mobile émulé sur 127.0.0.1 ---
  // Le connecteur dérive le MODE de la forme des credentials : `username`+
  // `password` (sans `api_key`) → SSO. Les endpoints SSO/DI/workout sont
  // injectables via `base_url` (ici le serveur local) : page sign-in (pose un
  // cookie) → login mobile (DOIT renvoyer le cookie + Referer/Origin) → ticket
  // → échange DI (Basic auth + form, 1er client id refusé) → `access_token`,
  // puis `POST /workout-service/workout` en `Authorization: Bearer
  // <access_token>`.
  const SSO_CREDS = () => ({ username: "coach@garmin.com", password: "pw-ss0", base_url: `http://127.0.0.1:${port}` });

  it("SSO : planWorkout (login émulé → template → agenda, Bearer access_token)", async () => {
    const res = await connector.planWorkout!(SSO_CREDS(), SELF, {
      name: "Sortie 10 km",
      date: "2026-11-20",
      sportName: "Course",
      durationMin: 30,
    });
    expect(res.ok).toBe(true);
    // Le template est publié puis ajouté à l'agenda (2 écritures Bearer).
    const posts = requests.filter((r) => r.path.startsWith("/workout-service/") && r.path !== "/workout-service/workouts");
    expect(posts.length).toBeGreaterThanOrEqual(1);
    // Le login SSO a abouti (serviceTicketId émulé) — pas d'échange de clé API.
    const ssoLogins = requests.filter((r) => r.path.startsWith("/mobile/api/login"));
    expect(ssoLogins.length).toBeGreaterThan(0);
    // Corps du template = MIROIR EXACT de la référence : le serveur desérialise
    // `workoutSteps` sur le discriminateur `type` — un pas sans `targetType`/
    // `displayable` est REFUSÉ par l'API réelle (le bug « publication SSO qui ne
    // fonctionne pas »).
    const step = ((lastUpload as { workoutSegments: { workoutSteps: Record<string, unknown>[] }[] }) ?? {})
      .workoutSegments?.[0]?.workoutSteps?.[0] as Record<string, unknown> | undefined;
    expect(lastUpload).toMatchObject({
      workoutName: "Sortie 10 km",
      sportType: { sportTypeId: 1, sportTypeKey: "running", displayOrder: 1 },
      estimatedDurationInSecs: 1800,
      author: {},
    });
    expect(step).toMatchObject({
      type: "ExecutableStepDTO",
      stepType: { stepTypeId: 1, stepTypeKey: "warmup" },
      endCondition: { conditionTypeId: 2, conditionTypeKey: "time", displayable: true },
      endConditionValue: 1800,
      targetType: { workoutTargetTypeId: 1, workoutTargetTypeKey: "no.target" },
    });
  });

  it("SSO : passthroughCall (requête Bearer, compte rattaché)", async () => {
    const out = await connector.passthroughCall!(SSO_CREDS(), SELF, { method: "GET", path: "/workout-service/workouts?start=0&limit=100" });
    expect(out.status).toBe(200);
  });

  it("SSO : fetchWorkouts (parité lecture — activités réalisées + planifiées AVEC dates, Bearer access_token)", async () => {
    // La PLEINE parité de lecture avec le mode clé (le bug « on voit des
    // types d'entraînement, pas les séances ») : `fetchWorkouts` lit
    // (1) les ACTIVITÉS réalisées (passées) — le MÊME service que le mode
    //     clé (Bearer SSO sur `connectapi`), et
    // (2) les SÉANCES PLANIFIÉES (courantes/futurs) — l'agenda du compte
    //     (`workoutScheduleByPeriod` — la vue « upcoming » de la
    //     référence), AVEC leurs dates.
    // La bibliothèque de TEMPLATES (`/workout-service/workouts`) n'est PLUS
    // lue (pas de date — c'est ce que l'IA ne devait pas voir).
    const rows = await connector.fetchWorkouts!(SSO_CREDS(), SELF, WINDOW);
    // (1) Les activités réalisées — les MÊMES lignes que le mode clé
    //     (2 activités) + (2) la séance planifiée (1) = 3 séances datées.
    expect(rows.length).toBe(3);
    const act = rows.find((r) => r.externalWorkoutId === "9001");
    expect(act).toMatchObject({ date: "2026-11-20", title: "Sortie 10 km", durationMin: 55 });
    expect(act?.summary).toMatchObject({ type: "running", distance_km: 10 });
    // (2) La séance planifiée — AVEC sa date + son nom (pas un « type » nu).
    const sched = rows.find((r) => r.title === "Intervalle 12 km");
    expect(sched).toMatchObject({ date: "2026-11-25", durationMin: 60 });
    expect(sched?.summary).toMatchObject({ type: "running" });
    // Contrat : les deux lectures portent le Bearer SSO (pas le JWT clé).
    const ssoActivityReqs = requests.filter(
      (r) => r.path.startsWith("/activitylist-service") && r.auth === `Bearer ${SSO_TOKEN}`,
    );
    const ssoScheduleReqs = requests.filter(
      (r) => r.path.startsWith("/workout-service/schedule/workoutScheduleByPeriod") && r.auth === `Bearer ${SSO_TOKEN}`,
    );
    expect(ssoActivityReqs.length).toBeGreaterThan(0);
    expect(ssoScheduleReqs.length).toBeGreaterThan(0);
  });

  it("SSO : fetchMetrics (pas/HRV/sommeil/poids — MÊMES services, Bearer access_token)", async () => {
    // Pleine parité lecture avec le mode clé : le Bearer SSO lit les MÊMES
    // services de données (dailysummaries/HRV/sommeil/poids) que le JWT clé.
    // Si le Bearer SSO était refusé, le serveur émulé répondrait 401 et la
    // lecture serait vide → l'assertion ci-dessous échouerait.
    const rows = await connector.fetchMetrics!(SSO_CREDS(), SELF, WINDOW);
    const d1 = rows.find((m) => m.date === "2026-11-20")?.values ?? {};
    expect(d1).toMatchObject({ steps: 9800, calories: 320, stress: 34, body_battery: 62, resting_hr: 54 });
    expect(d1).toMatchObject({ hrv_rmssd: 47, sleep: 8.4, body_weight: 70.25 });
    // Les lectures métriques SSO portent bien le Bearer SSO (pas le JWT clé).
    const ssoMetricReqs = requests.filter(
      (r) =>
        (r.path.startsWith("/usersummary-service") ||
          r.path.startsWith("/hrv-service") ||
          r.path.startsWith("/sleep-service") ||
          r.path.startsWith("/weight-service")) &&
        r.auth === `Bearer ${SSO_TOKEN}`,
    );
    expect(ssoMetricReqs.length).toBeGreaterThan(0);
  });
});

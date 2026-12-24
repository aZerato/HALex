/**
 * Intégration connecteur Nolio — API v2 réelle (émulation HTTP locale).
 *
 * Le serveur émulé reproduit le contrat v2 : préfixe `/api/v2` obligatoire,
 * barres finales, `Authorization: Bearer nolio_sk_…`, pagination keyset
 * (`limit` + `starting_after` + `has_more`), enveloppe d'erreur
 * `{"error":{code,message}}`. Aucun appel sortant : 127.0.0.1 uniquement.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo } from "node:net";

// Hérmétique : le chemin réseau réel (pas les fixtures `mock://`).
process.env.HALEX_MOCK_NOLIO = "false";

const { registry } = await import("../src/connectors/registry.js");
const connector = registry.get("nolio");

const TOKEN = "nolio_sk_test_v2";

// --- Données émulées ---------------------------------------------------------
const ATHLETES = Array.from({ length: 150 }, (_, i) => ({
  id: `usr_${String(i + 1).padStart(4, "0")}`,
  name: i === 3 ? "Bruno (fermé)" : `Athlète ${i + 1}`,
  // Un athlète avec API fermée (vérif. du libellé).
  has_api_access: i !== 3,
}));

// `athletes` : l'affectation de la séance — la FAUSSE API, comme l'API
// réelle rapportée, IGNORE le filtre `?athlete=` : la MÊME page est
// retournée pour tous ; c'est la portée CÔTÉ CLIENT du connecteur qui doit
// écarter les lignes des autres athlètes (cf. `scopeRowsToAccount`).
const TRAININGS = [
  {
    id: "trn_1",
    name: "Sortie 10 km",
    date_start: "2026-11-20",
    duration: { value: 3300, unit: "s" },
    distance: { value: 10, unit: "km" },
    elevation_gain: { value: 120, unit: "m" },
    sport: "spt_run",
    source: "nolio",
    debrief: { rpe: 6, comment: "bonne sortie" },
    athletes: ["usr_0001"],
  },
  {
    id: "trn_2",
    name: "Récup",
    date_start: "2026-11-25",
    duration: { value: 1800, unit: "s" },
    distance: { value: 5, unit: "km" },
    debrief: { rpe: null, comment: null },
    athletes: [],
  },
];

// Séances PLANIFIÉES (`/planned/trainings/`) — le « futur ».
const PLANNED_TRAININGS = [
  {
    id: "ptrn_1",
    name: "Sortie planifiée",
    date_start: "2026-11-30",
    time: "07:00",
    sport: "spt_run",
    description: "sortie à venir",
    athletes: ["usr_0001"],
  },
  {
    id: "ptrn_2",
    name: "Sortie d'un autre athlète",
    date_start: "2026-11-28",
    time: "06:30",
    sport: "spt_run",
    athletes: ["usr_0007"],
  },
];

const ITEMS = [
  { id: "mti_1", key: "HRV", name: "Variabilité FC (HRV RMSSD)" },
  { id: "mti_2", key: "RPE", name: "RPE (effort perçu)" },
  { id: "mti_3", key: "SLEEP", name: "Qualité de sommeil" },
  { id: "mti_9", key: "ZZZ", name: "Champ Mystère" },
];
const VALUES = [
  { id: "mv_1", item: "mti_1", date_start: "2026-11-20", value: 42, unit: "ms" },
  { id: "mv_2", item: "mti_2", date_start: "2026-11-20", value: 6, unit: null },
  { id: "mv_3", item: "mti_9", date_start: "2026-11-20", value: 99, unit: null },
  { id: "mv_4", item: "mti_3", date_start: "2026-11-21", value: 3, unit: null },
];
const SPORTS = [
  { id: "spt_run", name: "Course à pied", slug: "running" },
  { id: "spt_bike", name: "Cyclisme", slug: "cycling" },
];

// --- Journal des requêtes (pour les assertions de contrat) -------------------
const requests: { path: string; query: URLSearchParams; auth: string | undefined }[] = [];
let plannedBody: Record<string, unknown> | null = null;

function pageOf<T extends { id: string }>(all: T[], q: URLSearchParams): unknown {
  const limit = Number(q.get("limit") ?? 10);
  const cursor = q.get("starting_after") ?? undefined;
  const startIdx = cursor ? all.findIndex((x) => x.id === cursor) + 1 : 0;
  const slice = all.slice(startIdx, startIdx + limit);
  return { data: slice, has_more: startIdx + limit < all.length };
}

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    requests.push({ path: u.pathname, query: u.searchParams, auth: req.headers.authorization });
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const authOk = req.headers.authorization === `Bearer ${TOKEN}`;
    const p = u.pathname;

    if (req.method === "GET" && p === "/api/v2/me/") {
      if (!authOk) return send(403, { error: { code: "permission_denied", message: "Abonnement actif requis." } });
      return send(200, { id: "usr_coach", first_name: "Coach", last_name: "De Test" });
    }
    if (!authOk) return send(403, { error: { code: "permission_denied", message: "Abonnement actif requis." } });

    if (req.method === "GET" && p === "/api/v2/me/athletes/") return send(200, pageOf(ATHLETES, u.searchParams));
    if (req.method === "GET" && p === "/api/v2/real/trainings/") return send(200, pageOf(TRAININGS, u.searchParams));
    if (req.method === "GET" && p === "/api/v2/planned/trainings/") return send(200, pageOf(PLANNED_TRAININGS, u.searchParams));
    if (req.method === "GET" && p === "/api/v2/metrics/items/") return send(200, pageOf(ITEMS, u.searchParams));
    if (req.method === "GET" && p === "/api/v2/metrics/values/") return send(200, pageOf(VALUES, u.searchParams));
    if (req.method === "GET" && p === "/api/v2/sports/") return send(200, pageOf(SPORTS, u.searchParams));
    if (req.method === "POST" && p === "/api/v2/planned/trainings/") {
      let raw = "";
      req.on("data", (c: Buffer) => (raw += c.toString()));
      req.on("end", () => {
        plannedBody = JSON.parse(raw) as Record<string, unknown>;
        send(201, { id: "ptrn_test", date_start: "2026-12-15" });
      });
      return;
    }
    return send(404, { error: { code: "not_found", message: "route inconnue" } });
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

const creds = (base: string) => ({ api_key: TOKEN, base_url: base });
const hostRoot = () => `http://127.0.0.1:${port}`;
const fullPrefix = () => `http://127.0.0.1:${port}/api/v2/`;

describe("connecteur Nolio — API v2 (émulation locale)", () => {
  it("listAccounts : base_url racine d'hôte OU préfixe complet — même route /api/v2/me/", async () => {
    await connector.listAccounts(creds(hostRoot()));
    await connector.listAccounts(creds(fullPrefix()));
    const meCalls = requests.filter((r) => r.path === "/api/v2/me/");
    expect(meCalls.length).toBe(2);
    for (const r of meCalls) expect(r.auth).toBe(`Bearer ${TOKEN}`);
  });

  it("listAccounts : compte propre + 150 athlètes (pagination keyset, 2 pages)", async () => {
    const refs = await connector.listAccounts(creds(hostRoot()));
    expect(refs.length).toBe(151);
    expect(refs[0]!.externalId).toBe("self");
    expect(refs[0]!.externalName).toContain("compte personnel");
    expect(refs.find((r) => r.externalId === "usr_0004")?.externalName).toContain("(API fermée)");
    // Le curseur a bien servi la 2e page : la dernière requête athlètes porte starting_after.
    const calls = requests.filter((r) => r.path === "/api/v2/me/athletes/");
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls[1]!.query.get("starting_after")).toBeTruthy();
  });

  it("fetchWorkouts : ?athlete= pour un athlète géré, omis pour le compte propre", async () => {
    const window = { startDate: "2026-11-01", endDate: "2026-12-01" };
    const rows = await connector.fetchWorkouts(creds(hostRoot()), { externalId: "usr_0001", externalName: "" }, window);
    const lastAthlete = requests.filter((r) => r.path === "/api/v2/real/trainings/").at(-1)?.query.get("athlete");
    expect(lastAthlete).toBe("usr_0001");
    // 1 réelle + 1 planifiée (le « futur », lue sur /planned/trainings/) —
    // la séance du compte propre (`trn_2`) est écartée par la portée client.
    expect(rows).toHaveLength(2);
    // La séance planifiée est ingérée (après les réelles) et porte sa description.
    expect(rows.at(-1)).toMatchObject({ externalWorkoutId: "ptrn_1", date: "2026-11-30", title: "Sortie planifiée" });
    const first = rows[0]!;
    expect(first).toMatchObject({
      externalWorkoutId: "trn_1",
      date: "2026-11-20",
      title: "Sortie 10 km",
      durationMin: 55,
      comments: "bonne sortie",
    });
    expect(first.summary).toMatchObject({ distance_km: 10, rpe: 6, elevation_gain_m: 120 });

    await connector.fetchWorkouts(creds(hostRoot()), { externalId: "self", externalName: "" }, window);
    const lastSelf = requests.filter((r) => r.path === "/api/v2/real/trainings/").at(-1);
    expect(lastSelf?.query.get("athlete")).toBeNull();
  });

  it("portée par athlète (côté client) : jamais les séances d'un autre athlète", async () => {
    // La fausse API, comme l'API réelle rapportée, IGNORE `?athlete=` : la
    // même page pour tous. C'est la portée CÔTÉ CLIENT du connecteur qui
    // garantit « on ne voit pas les séances d'un autre athlète ».
    const window = { startDate: "2026-11-01", endDate: "2026-12-01" };
    const rows = await connector.fetchWorkouts(creds(hostRoot()), { externalId: "usr_0001", externalName: "" }, window);
    expect(rows.map((r) => r.externalWorkoutId)).toEqual(["trn_1", "ptrn_1"]);
    expect(JSON.stringify(rows)).not.toContain("ptrn_2"); // l'autre athlète (usr_0007)
    expect(JSON.stringify(rows)).not.toContain("trn_2"); // le compte propre, sous un ATH-XXX
    // Compte propre : seules les lignes non affectées à un athlète du roster.
    const selfRows = await connector.fetchWorkouts(creds(hostRoot()), { externalId: "self", externalName: "" }, window);
    expect(selfRows.map((r) => r.externalWorkoutId)).toEqual(["trn_2"]);
  });

  it("passthrough : la page GET est portée sur le compte visé (l'API n'est pas fiable sur ?athlete=)", async () => {
    const res = await connector.passthroughCall!(
      creds(hostRoot()),
      { externalId: "usr_0001", externalName: "" },
      { method: "GET", path: "/planned/trainings/", params: { athlete: "usr_0001" } },
    );
    const page = res.data as { data: { id: string; name: string }[] };
    expect(page.data.map((r) => r.id)).toEqual(["ptrn_1"]);
    expect(JSON.stringify(res.data)).not.toContain("ptrn_2");
    expect(JSON.stringify(res.data)).not.toContain("usr_0007");
    // Compte propre : ni les séances d'un autre athlète, ni les siennes
    // sous un autre — la page est vide (les 2 lignes sont affectées à des
    // athlètes du roster).
    const selfRes = await connector.passthroughCall!(
      creds(hostRoot()),
      { externalId: "self", externalName: "" },
      { method: "GET", path: "/planned/trainings/", params: {} },
    );
    expect((selfRes.data as { data: unknown[] }).data).toEqual([]);
  });

  it("fetchMetrics : clés canoniques du manifeste, inconnu écarté (confidentialité par défaut)", async () => {
    const window = { startDate: "2026-11-01", endDate: "2026-12-01" };
    const rows = await connector.fetchMetrics(creds(hostRoot()), { externalId: "usr_0001", externalName: "" }, window);
    const d1 = rows.find((m) => m.date === "2026-11-20")?.values ?? {};
    const d2 = rows.find((m) => m.date === "2026-11-21")?.values ?? {};
    expect(d1).toMatchObject({ hrv_rmssd: 42, rpe: 6 });
    expect(Object.keys(d1)).not.toContain("zzz");
    expect(d2).toMatchObject({ sleep_quality: 3 });
  });

  it("planWorkout : corps v2 exact (sport spt_…, athletes, durée min, distance km)", async () => {
    const plan = connector.planWorkout!;
    const res = await plan(
      creds(fullPrefix()),
      { externalId: "usr_0002", externalName: "" },
      {
        name: "Sortie 10 km endurance",
        date: "2026-12-15",
        time: "07:00",
        sportName: "Course",
        durationMin: 60,
        distanceKm: 10,
        rpe: 5,
      },
    );
    expect(res.ok).toBe(true);
    expect(res.externalEventId).toBe("ptrn_test");
    expect(plannedBody).toMatchObject({
      name: "Sortie 10 km endurance",
      date_start: "2026-12-15",
      sport: "spt_run",
      athletes: ["usr_0002"],
      duration: { value: 60, unit: "min" },
      distance: { value: 10, unit: "km" },
      rpe: 5,
      time: "07:00",
    });
    // Jamais de paramètre `?athlete=` sur un create.
    const call = requests.filter((r) => r.path === "/api/v2/planned/trainings/").at(-1);
    expect(call?.query.get("athlete")).toBeNull();
  });

  it("planWorkout : le compte propre n'est nommé par aucune liste", async () => {
    await connector.planWorkout!(creds(fullPrefix()), { externalId: "self", externalName: "" }, {
      name: "Sortie perso",
      date: "2026-12-16",
      sportName: "Cyclisme",
    });
    expect(plannedBody).not.toHaveProperty("athletes");
    expect(plannedBody?.sport).toBe("spt_bike");
  });

  it("planWorkout : dry_run — le corps porte dry_run: true, rien n'est créé", async () => {
    const res = await connector.planWorkout!(creds(fullPrefix()), { externalId: "usr_0002", externalName: "" }, {
      name: "Sortie dry",
      date: "2026-12-15",
      time: "07:00",
      sportName: "Course",
      distanceKm: 8,
      rpe: 5,
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(res.externalEventId).toBeUndefined();
    expect(typeof res.preview).toBe("string");
    expect((res.preview ?? "").length).toBeGreaterThan(0);
    // Le corps porte bien `dry_run: true` (validation Nolio sans création).
    expect(plannedBody).toMatchObject({ name: "Sortie dry", sport: "spt_run", dry_run: true, athletes: ["usr_0002"] });
  });

  it("enveloppe d'erreur : code reformulé, jamais le secret", async () => {
    // `fetchWorkouts` (et non `listAccounts`, qui reformule l'échec de `/me/`
    // en message générique) : l'erreur de `nolioFetch` remonte telle quelle.
    const bad = { api_key: "nolio_sk_bad_token", base_url: hostRoot() };
    const window = { startDate: "2026-11-01", endDate: "2026-12-01" };
    const account = { externalId: "self", externalName: "" };
    await expect(connector.fetchWorkouts(bad, account, window)).rejects.toThrow(/permission_denied/);
    await expect(connector.fetchWorkouts(bad, account, window)).rejects.toThrow(/Abonnement actif/);
    const last = requests.at(-1);
    expect(last?.auth).toBe("Bearer nolio_sk_bad_token");
  });

  it("hygiène de contrat : toutes les routes v2 en barre finale, jamais sans Bearer", async () => {
    expect(requests.length).toBeGreaterThan(0);
    for (const r of requests) {
      expect(r.path).toMatch(/\/$/);
      expect(r.auth?.startsWith("Bearer ")).toBe(true);
    }
  });
});

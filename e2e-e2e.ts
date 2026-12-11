/** E2E — v3.1 : Nolio v2 (mock), suppression connexion, comptes non liés, MCP plan. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "halex-e2e-"));
// Brouillon PAR SOURCE : les clés env sont l'autorité UNIQUE (les deux ON).
// `mock://` dans `base_url` n'active PLUS le brouillon à lui seul : c'est
// l'adresse d'une connexion de dev, utilisable seulement quand la clé est ON.
process.env.HALEX_MOCK_NOLIO = "true";
process.env.HALEX_MOCK_TRAINHEROIC = "true";
process.env.HALEX_MCP_HTTP_ENABLED = "true";
process.env.HALEX_MASTER_KEY = "a".repeat(64);
process.env.HALEX_DB_PATH = path.join(tmp, "halex.db");
process.env.HALEX_MOCK_DB_PATH = path.join(tmp, "halex-mock.db");
process.env.HALEX_LOG_LEVEL = "silent";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { createApp } = await import("./src/app.js");
const created = await createApp({
  masterKey: "a".repeat(64),
  dbPath: process.env.HALEX_DB_PATH,
  mockDbPath: process.env.HALEX_MOCK_DB_PATH,
  port: 0,
  host: "127.0.0.1",
  mcpHttpEnabled: true,
  mock: { nolio: true, trainheroic: true },
});
const { app, ctx } = created;

const url = await app.listen({ port: 0, host: "127.0.0.1" });
const base = url.replace(/\/$/, "");
const get = async <T,>(p: string): Promise<T> => (await fetch(base + p)).json() as Promise<T>;
const post = async (p: string, body: unknown): Promise<unknown> => {
  const r = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (!r.ok) throw new Error(`${p} → HTTP ${r.status}: ${await r.text()}`);
  return (await r.json()) as unknown;
};

let pass = 0;
let fail = 0;
function ok(cond: boolean, label: string): void {
  if (cond) { pass++; console.log("  ✓ " + label); } else { fail++; console.error("  ✗ " + label); }
}

// 1. Connexion Nolio (mock) + test + synchro.
const conn = (await post("/api/v1/connections", { source: "nolio", label: "Nolio E2E", credentials: { api_key: "nolio_sk_test", base_url: "mock://nolio" } })) as { id: string };
ok(!!conn.id, "connexion créée");
await post(`/api/v1/connections/${conn.id}/test`, {});
const sync = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { accounts: number; workouts: number };
ok(sync.accounts === 2, `synchro mock : ${sync.accounts} comptes découverts`);
ok(sync.workouts === 0, "synchro initiale : 0 séances (aucun compte lié — par design)");

// 1b. Brouillon : le catalogue porte le drapeau par source (NOLIO ON, TH
//     OFF) et la ligne de connexion est marquée `mock` — distincte des
//     connexions OFFICIELLES.
{
  const ct = (await get("/api/v1/connectors")) as { id: string; mockActive: boolean }[];
  ok(ct.find((c) => c.id === "nolio")!.mockActive === true && ct.find((c) => c.id === "trainheroic")!.mockActive === true, "brouillon : catalogue — clés par source (NOLIO ON, TH ON)");
  const rows = (await get("/api/v1/connections")) as { mock: boolean }[];
  ok(rows.every((r) => r.mock === true), "brouillon : la connexion est marquée mock (drapeau UI)");
}

// 2. Comptes non liés (doit lister 2, dont le compte propre).
let avail = await get<{ id: string; external_name: string; source: string; connection_label: string }[]>("/api/v1/links/available");
ok(avail.length === 2, `comptes non liés : ${avail.length} trouvés`);
ok(avail.some((a) => a.source === "nolio" && a.external_name.includes("personnel")), "compte propre présent dans la liste non liés");

// 3. Athlète + liaisons.
const ath = (await post("/api/v1/athletes", { real_name: "Thierry Machin", alias: "Faucon" })) as { id: string; opaqueCode: string };
ok(ath.opaqueCode === "ATH-001", `opaque généré : ${ath.opaqueCode}`);
const accounts = (await get<{ id: string; label: string }[]>(`/api/v1/connections/${conn.id}/accounts`)) as { id: string; label: string }[];
for (const acc of accounts) {
  await post(`/api/v1/athletes/${ath.id}/links`, { source: "nolio", platform_account_id: acc.id });
}
avail = await get("/api/v1/links/available");
ok(avail.length === 0, "aucun compte non lié après liaisons");
const athRows = (await get("/api/v1/athletes")) as { opaque_code: string; linked: string }[];
const linked = JSON.parse(athRows.find((a) => a.opaque_code === "ATH-001")!.linked) as { source: string }[];
ok(linked.length === 2, `ATH-001 lié sur ${linked.length} sources`);

// 3c. Vue privacy « surcharge par athlète » = état EFFECTIF de TOUS les champs
//    (pas une liste vide pour un athlète sans surcharge).
{
  const priv = (await get(`/api/v1/privacy?scope=athlete&athlete_id=${ath.id}`)) as { source: string; fieldKey: string; effectiveScope: "global" | "athlete"; isExposed: 0 | 1 }[];
  const srcSeen = new Set(priv.map((p) => p.source));
  ok(srcSeen.has("nolio") && srcSeen.has("trainheroic"), "privacy (athlète) : état effectif de TOUS les champs de toutes les sources");
  ok(priv.some((p) => p.source === "nolio" && p.fieldKey === "workouts.summary") && priv.some((p) => p.source === "trainheroic" && p.fieldKey === "metrics.rpe"), "privacy (athlète) : champs canoniques présents");
  ok(priv.length > 0 && priv.every((p) => p.effectiveScope === "global"), "privacy (athlète) : sans surcharge, tout hérite du global");
  const po = (await post("/api/v1/privacy", { scope: "athlete", athlete_id: ath.id, source: "trainheroic", field_key: "metrics.rpe", is_exposed: 0 })) as { ok: boolean };
  ok(po.ok === true, "privacy : surcharge athlète enregistrée");
  const priv2 = (await get(`/api/v1/privacy?scope=athlete&athlete_id=${ath.id}`)) as { source: string; fieldKey: string; effectiveScope: "global" | "athlete"; isExposed: 0 | 1 }[];
  const rpe = priv2.find((p) => p.source === "trainheroic" && p.fieldKey === "metrics.rpe");
  ok(rpe?.effectiveScope === "athlete" && rpe?.isExposed === 0, "privacy (athlète) : provenance = surcharge, valeur appliquée");
}

// 3f. Interrupteur BIDIRECTIONNEL : une surcharge athlète se masque aussi
//    bien qu'elle ne s'expose (le passage OFF doit persister, pas « ne rien
//    faire »), et le serveur refuse de bruyant une écriture sans athlete_id.
{
  const on = (await post("/api/v1/privacy", { scope: "athlete", athlete_id: ath.id, source: "trainheroic", field_key: "metrics.rpe", is_exposed: 1, acknowledged: true })) as { ok: boolean };
  ok(on.ok === true, "privacy : surcharge athlète ré-exposée (ON)");
  const bad = await fetch(base + "/api/v1/privacy", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ scope: "athlete", source: "trainheroic", field_key: "metrics.rpe", is_exposed: 0 }),
  });
  ok(bad.status === 400, "contrat : POST scope=athlete sans athlete_id = 400 (pas d'écriture orpheline)");
  const off = (await post("/api/v1/privacy", { scope: "athlete", athlete_id: ath.id, source: "trainheroic", field_key: "metrics.rpe", is_exposed: 0 })) as { ok: boolean };
  ok(off.ok === true, "privacy : surcharge athlète re-masquée (OFF)");
  const priv3 = (await get(`/api/v1/privacy?scope=athlete&athlete_id=${ath.id}`)) as { source: string; fieldKey: string; effectiveScope: "global" | "athlete"; isExposed: 0 | 1 }[];
  const rpe3 = priv3.find((p) => p.source === "trainheroic" && p.fieldKey === "metrics.rpe");
  ok(rpe3?.effectiveScope === "athlete" && rpe3?.isExposed === 0, "privacy : le OFF est persisté (effectiveScope=athlete, isExposed=0)");
}

// 3d. Un compte découvert TrainHeroic se rattache à une fiche EXISTANTE
//     (ATH-001 déjà liée à Nolio) : multi-sources sur la même fiche opaque.
let thConnId = "";
{
  const thConn = (await post("/api/v1/connections", {
    source: "trainheroic",
    label: "TrainHeroic E2E",
    credentials: { email: "mock@th.mock", password: "mock", base_url: "mock://th" },
  })) as { id: string };
  thConnId = thConn.id;
  const thSync = (await post(`/api/v1/connections/${thConn.id}/sync`, {})) as { accounts: number };
  ok(thSync.accounts === 2, `connexion TrainHeroic : ${thSync.accounts} comptes découverts`);
  // Brouillon TH : activé par la clé HALEX_MOCK_TRAINHEROIC (autorité unique).
  const thRows = (await get("/api/v1/connections")) as { id: string; mock: boolean }[];
  ok(thRows.find((r) => r.id === thConn.id)!.mock === true, "brouillon TH : la clé HALEX_MOCK_TRAINHEROIC active la fausse API (drapeau ligne)");
  const thAccounts = (await get<{ id: string }[]>(`/api/v1/connections/${thConn.id}/accounts`)) as { id: string }[];
  ok(thAccounts.length === 2, "comptes TrainHeroic synchronisés");
  await post(`/api/v1/athletes/${ath.id}/links`, { source: "trainheroic", platform_account_id: thAccounts[0].id });
  const ath3 = (await get("/api/v1/athletes")) as { opaque_code: string; linked: string }[];
  const linked3 = JSON.parse(ath3.find((a) => a.opaque_code === "ATH-001")!.linked) as { source: string }[];
  ok(linked3.some((s) => s.source === "nolio") && linked3.some((s) => s.source === "trainheroic"), "fiche ATH-001 liée sur nolio ET trainheroic (rattachement multi-sources)");
}

// 3e. Unicité du pseudo IA : un alias déjà utilisé est refusé (409, insensible
//    à la casse) — la validation UI n'est pas la seule barrière.
{
  const dup = await fetch(base + "/api/v1/athletes", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ real_name: "Autre Personne", alias: "faUCON" }),
  });
  ok(dup.status === 409, "pseudo déjà utilisé : refusé (409, insensible à la casse)");
}

// 3b. Fiche + sous-bloc par plateforme : linked_accounts porte le nom (prénom+nom).
{
  const ath2 = (await post("/api/v1/athletes", { real_name: "Autre Personne", alias: "Buse" })) as { id: string; opaqueCode: string };
  ok(ath2.opaqueCode === "ATH-002", `fiche ATH-002 générée : ${ath2.opaqueCode}`);
  await post(`/api/v1/athletes/${ath2.id}/links`, { source: "nolio", platform_account_id: accounts[0].id });
  const rows2 = (await get("/api/v1/athletes")) as { opaque_code: string; linked_accounts: string }[];
  const accs2 = JSON.parse(rows2.find((a) => a.opaque_code === "ATH-002")!.linked_accounts) as { source: string; name: string }[];
  ok(accs2.length === 1 && accs2[0].source === "nolio" && accs2[0].name.length > 0, "linked_accounts : nom par plateforme présent (prénom + nom)");
  ok("public_url" in accs2[0] === false, "linked_accounts : notion « page publique » retirée (champ absent)");
}

// 4. MCP HTTP (client officiel du SDK) : tools list + plan (écriture documentée).
{
  const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"));
  const client = new Client({ name: "e2e", version: "0" });
  await client.connect(transport);
  const toolsRes = await client.listTools();
  ok(toolsRes.tools.some((t) => t.name === "halex_plan_workout"), "outil halex_plan_workout présent");
  const planRes = (await client.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-001",
      source: "all",
      name: "Sortie 10 km endurance",
      date: "2026-12-15",
      sportName: "Course",
      distanceKm: 10,
    },
  })) as { content: { text: string }[]; isError: boolean };
  const planJson = JSON.parse(planRes.content[0].text) as { results: { source: string; ok: boolean }[]; alias: string };
  ok(!planRes.isError && planJson.alias === "Faucon" && planJson.results.every((r) => r.ok), "plan MCP : ATH-001 planifié sur nolio (mock)");
  ok(!/usr_|nolio_sk|Thierry/.test(planRes.content[0].text), "plan MCP : aucun identifiant externe ni PII dans le résultat");
  await client.close();
}

// 4d. MCP passthrough natif (halex_platform_call) : HALex = couche d'anonymisation,
//     l'agent pilote l'API native ; la cible est imposée, la réponse épurée.
{
  const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"));
  const client = new Client({ name: "e2e-pt", version: "0" });
  await client.connect(transport);
  ok((await client.listTools()).tools.some((t) => t.name === "halex_platform_call"), "outil halex_platform_call présent");
  const call = (args: Record<string, unknown>) =>
    client.callTool({ name: "halex_platform_call", arguments: args }) as Promise<{ content: { text: string }[]; isError: boolean }>;
  // 1) ATH-001 → nolio : écriture corps natif complet ; la tentative d'usurpation
  //    (`athletes: ["usr_EVEN"]`) doit être ré-écrasée par le compte lié.
  const res = await call({
    source: "nolio",
    athleteId: "ATH-001",
    method: "POST",
    path: "/planned/trainings/",
    body: {
      name: "Intervalle 3 × 8 min",
      date_start: "2026-12-20",
      sport: "spt_mock",
      athletes: ["usr_EVEN"],
      workout: [{ kind: "step", targets: [{ type: "raw", value: "4:15", unit: "/km" }] }],
    },
  });
  ok(!res.isError, "passthrough MCP : POST /planned/trainings/ exécuté");
  const pt = JSON.parse(res.content[0].text) as any;
  ok(pt.target === "ATH-001" && pt.status === 200, "passthrough : réponse statutée (opaque + statut)");
  ok(Array.isArray(pt.data.echo_body.athletes) && pt.data.echo_body.athletes[0] === "ATH-001", "passthrough : cible IMPOSÉE par HALex (pas d'usurpation `usr_EVEN`)");
  ok(pt.data.sample.profile.first_name === "[masqué]" && pt.data.sample.profile.email === "[masqué]", "passthrough : PII du profil épurée");
  ok(pt.data.sample.profile.token === "[masqué]", "passthrough : token épuré");
  ok(pt.data.sample.athletes[0].id === "ATH-001" && pt.data.sample.athletes[0].name === "Faucon", "passthrough : référence d'athlète → opaque + pseudo (1er lien prioritaire)");
  ok(pt.data.sample.track === "[masqué]", "passthrough : trace GPS épurée");
  ok(pt.data.sample.metrics_values[0].value === null, "passthrough : métrique sensible (HRV) masquée par la politique");
  ok(pt.data.sample.metrics_values[1].value === 6, "passthrough : métrique standard (RPE) conservée");
  ok(pt.data.sample.workout.name === "Intervalle 3 × 8 min", "passthrough : `name` de ressource (séance) conservé");
  ok(Array.isArray(pt.privacy?.masked) && pt.privacy.masked.length > 0, "passthrough : catégories masquées remontées");
  ok(!/usr_|nolio_sk|Prénom Démo|Nom Démo/.test(res.content[0].text), "passthrough : aucun id externe ni PII dans le texte");
  // 2) Compte propre (athleteId omis) + refus : le self ne cible pas un géré.
  const selfRes = await call({ source: "nolio", method: "GET", path: "/me/" });
  const selfJson = JSON.parse(selfRes.content[0].text) as any;
  ok(!selfRes.isError && selfJson.target === "compte propre (self)", "passthrough : compte propre du coach (athleteId omis)");
  const badSelf = await call({
    source: "nolio",
    method: "POST",
    path: "/planned/trainings/",
    body: { name: "X", date_start: "2026-12-21", sport: "spt_mock", athletes: ["usr_demo1"] },
  });
  ok(/retirer `athletes`/.test(badSelf.content[0].text), "passthrough : self ne peut pas cibler un athlète géré (refus explicite)");
  await client.close();
}

// 4b. Ré-synchro après liaisons : les séances des comptes liés arrivent.
{
  const sync2 = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { workouts: number };
  ok(sync2.workouts > 0, `synchro post-liaison : ${sync2.workouts} séances mock`);
}

// 4e. Le brouillon est GÉRABLE : une commande d'agent modifie la fausse API
//     (ajout → ingéré à la synchro suivante ; suppression → plus ré-ingéré).
//     L'état est ÉPHÉMÈRE : en mémoire, perdu au redémarrage (unitaires).
{
  const transport = new StreamableHTTPClientTransport(new URL(base + "/mcp"));
  const client = new Client({ name: "e2e-mock", version: "0" });
  await client.connect(transport);
  const call = (args: Record<string, unknown>) =>
    client.callTool({ name: "halex_platform_call", arguments: args }) as Promise<{ content: { text: string }[]; isError: boolean }>;
  const d = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
  const syncBase = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { workouts: number };
  // 1) halex_plan_workout (source nolio → 2 comptes liés : self + usr_demo1).
  const planRes = (await client.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "Sortie 8 km gérée", date: d, sportName: "Course", rpe: 6 },
  })) as { content: { text: string }[]; isError: boolean };
  const planJson = JSON.parse(planRes.content[0].text) as { results: { source: string; ok: boolean }[] };
  ok(!planRes.isError && planJson.results.length === 2 && planJson.results.every((r) => r.ok), "brouillon : plan (agent) écrit dans la fausse API (2 comptes Nolio)");
  const syncPlus = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { workouts: number };
  ok(syncPlus.workouts === syncBase.workouts + 2, "brouillon : les séances ajoutées sont ingérées à la synchro");
  // 2) POST natif : l'événement créé renvoie son id (lisible Zone 2) → DELETE.
  const add = await call({ source: "nolio", athleteId: "ATH-001", method: "POST", path: "/planned/trainings/", body: { name: "Suppression test", date_start: d, sport: "Course" } });
  const addJson = JSON.parse(add.content[0].text) as { data: { id: string } };
  ok(!add.isError && typeof addJson.data.id === "string" && addJson.data.id.length > 0, "brouillon : POST → id de l'événement créé retourné");
  const syncAdd = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { workouts: number };
  ok(syncAdd.workouts === syncPlus.workouts + 1, "brouillon : le POST natif impacte la fausse API (1 compte visé)");
  // 3) DELETE : la synchro suivante ne ré-ingère plus cette séance.
  const del = await call({ source: "nolio", athleteId: "ATH-001", method: "DELETE", path: `/planned/trainings/${addJson.data.id}/` });
  ok(!del.isError, "brouillon : DELETE de la séance");
  const syncDel = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { workouts: number };
  ok(syncDel.workouts === syncAdd.workouts - 1, "brouillon : la séance supprimée n'est plus ré-ingérée");
  // 4) TH : écriture par plan (pas de passthrough — API non documentée).
  const thSyncBase = (await post(`/api/v1/connections/${thConnId}/sync`, {})) as { workouts: number };
  const thPlan = (await client.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "trainheroic", name: "Squat TH géré", date: d, sportName: "Squat", durationMin: 45 },
  })) as { content: { text: string }[]; isError: boolean };
  const thPlanJson = JSON.parse(thPlan.content[0].text) as { results: { ok: boolean }[] };
  ok(!thPlan.isError && thPlanJson.results.length === 1 && thPlanJson.results.every((r) => r.ok), "brouillon TH : plan écrit dans la fausse API");
  const thSyncPlus = (await post(`/api/v1/connections/${thConnId}/sync`, {})) as { workouts: number };
  ok(thSyncPlus.workouts === thSyncBase.workouts + 1, "brouillon TH : la séance est ingérée à la synchro");
  await client.close();
}

// 4c. Suppression d'une fiche du référentiel : LOCALE HALex uniquement.
{
  const ath2 = (await get("/api/v1/athletes")) as { opaque_code: string; id: string }[];
  const target = ath2.find((a) => a.opaque_code === "ATH-002")!;
  const del = await fetch(base + `/api/v1/athletes/${target.id}`, { method: "DELETE" });
  ok(del.ok, "DELETE /api/v1/athletes/:id (suppression de fiche)");
  const after = (await get("/api/v1/athletes")) as { opaque_code: string }[];
  ok(!after.some((a) => a.opaque_code === "ATH-002"), "fiche ATH-002 supprimée");
  // Instance brouillon (clés ON) : c'est LUI qui porte les données de session.
  const raw3 = (await import("./src/db/client.js")).openDb(process.env.HALEX_MOCK_DB_PATH!).raw;
  ok((raw3.prepare("SELECT COUNT(*) c FROM athlete_links WHERE athlete_id = ?").get(target.id) as { c: number }).c === 0, "cascade : liens ATH-002 vidés");
  ok((raw3.prepare("SELECT COUNT(*) c FROM platform_accounts").get() as { c: number }).c > 0, "LOCALE : platform_accounts INTACT (pas de suppression plateforme)");
  ok((raw3.prepare("SELECT COUNT(*) c FROM workouts").get() as { c: number }).c > 0, "LOCALE : workouts INTACTS (données plateforme préservées)");
  raw3.close();
}

// 5. Suppression de la connexion + cascade.
{
  // Contrat serveur : un corps vide + content-type JSON est refusé par le
  // parseur Fastify (400 FST_ERR_CTP_EMPTY_JSON_BODY) — le client UI corrigé
  // omet donc l'en-tête sur les DELETE (src/web/ui/src/api.ts).
  const tmp = (await post("/api/v1/connections", { source: "nolio", label: "Tmp", credentials: { api_key: "k", base_url: "mock://x" } })) as { id: string };
  const withCT = await fetch(base + `/api/v1/connections/${tmp.id}`, {
    method: "DELETE",
    headers: { "content-type": "application/json" },
  });
  ok(withCT.status === 400, "contrat : DELETE + content-type sans corps = 400 Fastify (le bug de l'UI d'origine)");
  const r = await fetch(base + `/api/v1/connections/${tmp.id}`, { method: "DELETE" });
  ok(r.ok, "DELETE /api/v1/connections/:id (sans content-type, comme l'UI corrigée)");
  const r2 = await fetch(base + `/api/v1/connections/${conn.id}`, { method: "DELETE" });
  ok(r2.ok, "DELETE de la connexion principale (l'UI corrigée omet le content-type)");
  const r4 = await fetch(base + `/api/v1/connections/${thConnId}`, { method: "DELETE" });
  ok(r4.ok, "DELETE de la connexion TrainHeroic (E2E multi-sources)");
}
const conns = await get("/api/v1/connections");
ok(conns.length === 0, "connexion supprimée");
const raw2 = (await import("./src/db/client.js")).openDb(process.env.HALEX_MOCK_DB_PATH!).raw;
ok((raw2.prepare("SELECT COUNT(*) c FROM platform_accounts").get() as { c: number }).c === 0, "cascade : platform_accounts vidé");
ok((raw2.prepare("SELECT COUNT(*) c FROM athlete_links").get() as { c: number }).c === 0, "cascade : athlete_links vidé");
ok((raw2.prepare("SELECT COUNT(*) c FROM workouts").get() as { c: number }).c === 0, "cascade : workouts vidé");
raw2.close();
avail = await get("/api/v1/links/available");
ok(avail.length === 0, "links/available vide après suppression");

// 6. Régression UI : le formulaire envoie base_url = "" (champ vide). Ça doit
//    passer le parse Zod et retomber sur l'URL de référence (pas de 500).
{
  const c2 = (await post("/api/v1/connections", {
    source: "nolio",
    label: "Nolio (url vide)",
    credentials: { api_key: "nolio_sk_test", base_url: "" },
  })) as { id: string };
  const t2 = (await post(`/api/v1/connections/${c2.id}/test`, {})) as { ok: boolean };
  ok(t2.ok === true, "test : base_url vide acceptée (→ URL de référence)");
  const s2 = (await post(`/api/v1/connections/${c2.id}/sync`, {})) as { ok?: boolean; source: string; workouts: number };
  ok(s2.ok !== false && !!s2.source, "synchro : base_url vide acceptée (pas de 500)");
  const r3 = await fetch(base + `/api/v1/connections/${c2.id}`, { method: "DELETE" });
  ok(r3.ok, "suppression de la connexion « url vide »");
}
const conns2 = await get("/api/v1/connections");
ok(conns2.length === 0, "aucune connexion résiduelle");

// 7. DEUX INSTANCES : l'instance brouillon est dédiée (sandbox) ; l'instance
//    réelle (clés off) est un fichier DIFFÉRENT, jamais pollué par les
//    artefacts de brouillon — et la porte `mock://` refuse la création
//    hors brouillon.
{
  const cMock = (await post("/api/v1/connections", { source: "nolio", label: "Nolio — Brouillon", credentials: { api_key: "mock", base_url: "mock://nolio" } })) as { id: string };
  const cMockTh = (await post("/api/v1/connections", { source: "trainheroic", label: "TrainHeroic — Brouillon", credentials: { email: "mock@th.mock", password: "mock", base_url: "mock://th" } })) as { id: string };
  ok(cMock.id.length > 0 && cMockTh.id.length > 0, "deux instances : connexions brouillon acceptées quand les clés sont ON (instance mock)");
  const inst1 = (await get("/api/v1/instance")) as { instance: string };
  ok(inst1.instance === "mock", "deux instances : /api/v1/instance = mock (clés ON)");
  // Deuxième app, clés OFF → instance RÉELLE (fichier différent) : VIDE,
  // sans purge à faire (les deux instances sont disjointes).
  const created2 = await createApp({
    masterKey: "a".repeat(64),
    dbPath: process.env.HALEX_DB_PATH,
    mockDbPath: process.env.HALEX_MOCK_DB_PATH,
    port: 0,
    host: "127.0.0.1",
    mcpHttpEnabled: false,
    mock: { nolio: false, trainheroic: false },
  });
  const app2 = created2.app;
  const url2 = await app2.listen({ port: 0, host: "127.0.0.1" });
  const base2 = url2.replace(/\/$/, "");
  const get2 = async <T,>(p: string): Promise<T> => (await fetch(base2 + p)).json() as Promise<T>;
  const rows2 = (await get2("/api/v1/connections")) as { mock: boolean }[];
  ok(rows2.length === 0, "deux instances : l'instance réelle (clés off) est VIDE — aucun artefact de brouillon");
  const inst2 = (await get2("/api/v1/instance")) as { instance: string };
  ok(inst2.instance === "real", "deux instances : /api/v1/instance = real (clés off)");
  const bad = await fetch(base2 + "/api/v1/connections", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "nolio", label: "x", credentials: { api_key: "k", base_url: "mock://nolio" } }),
  });
  ok(bad.status === 400, "deux instances : `mock://` refusé à la création quand les clés sont off (400)");
  // Isolation : l'instance brouillon (app 1) est INTACT.
  const rows1 = (await get("/api/v1/connections")) as { id: string; mock: boolean }[];
  ok(rows1.length === 2 && rows1.every((r) => r.mock === true), "deux instances : l'instance brouillon est intacte (isolation)");
  await app2.close();
  created2.ctx.db.raw.close();
}

// 8. Auth UI (mot de passe + MFA TOTP, session cookie) + CLÉ MCP (Bearer).
//    App dédiée : bases vides, brouillon OFF, auth + clé activées.
{
  const tmpAuth = path.join(tmp, "auth");
  fs.mkdirSync(tmpAuth, { recursive: true });
  const createdAuth = await createApp({
    masterKey: "b".repeat(64),
    dbPath: path.join(tmpAuth, "halex.db"),
    mockDbPath: path.join(tmpAuth, "halex-mock.db"),
    port: 0,
    host: "127.0.0.1",
    mcpHttpEnabled: true,
    mcpApiKey: "k-mcp-e2e",
    uiPassword: "coach-pass",
    uiTotpSecret: "ABCDEFGHIJKLMNOP234567QRSTUVWXYZ",
    trustProxy: true,
    mock: { nolio: false, trainheroic: false },
  });
  const authApp = createdAuth.app;
  const authUrl = await authApp.listen({ port: 0, host: "127.0.0.1" });
  const authBase = authUrl.replace(/\/$/, "");
  const { totpCode } = await import("./src/auth/totp.js");
  const H = { "content-type": "application/json" };

  // 1. Sans session : API privée 401 ; /auth/status public.
  const noAuth = await fetch(authBase + "/api/v1/athletes");
  ok(noAuth.status === 401, "auth UI : API privée 401 sans session");
  const st = (await (await fetch(authBase + "/api/v1/auth/status")).json()) as {
    authEnabled: boolean;
    mfaEnabled: boolean;
    authenticated: boolean;
  };
  ok(
    st.authEnabled === true && st.mfaEnabled === true && st.authenticated === false,
    "auth UI : /auth/status public (auth + MFA actives, non authentifié)",
  );

  // 2. Mauvais mot de passe → 401 ; bon mot de passe + mauvais code → 401.
  const bad = await fetch(authBase + "/api/v1/auth/login", {
    method: "POST",
    headers: H,
    body: JSON.stringify({ password: "nope", totp: "000000" }),
  });
  ok(bad.status === 401, "auth UI : mot de passe invalide → 401");
  const badTotp = await fetch(authBase + "/api/v1/auth/login", {
    method: "POST",
    headers: H,
    body: JSON.stringify({ password: "coach-pass", totp: "000000" }),
  });
  ok(badTotp.status === 401, "auth UI : TOTP invalide → 401 (pas de distinction dans le message)");

  // 3. Login OK → cookie HttpOnly SameSite=Lax.
  const code = totpCode("ABCDEFGHIJKLMNOP234567QRSTUVWXYZ", new Date());
  const good = await fetch(authBase + "/api/v1/auth/login", {
    method: "POST",
    headers: H,
    body: JSON.stringify({ password: "coach-pass", totp: code }),
  });
  ok(good.status === 200, "auth UI : login OK (mot de passe + TOTP)");
  const setCookie = good.headers.get("set-cookie") ?? "";
  ok(/halex_session=/.test(setCookie) && /httponly/i.test(setCookie) && /samesite=lax/i.test(setCookie), "auth UI : cookie HttpOnly SameSite=Lax");
  const cookie = setCookie.split(";")[0] ?? "";
  const withC = { cookie };

  // 3b. Cookie `Secure` UNIQUE derrière le proxy TLS (X-Forwarded-Proto:
  //     https + trustProxy) — jamais en HTTP pur (le cookie serait jamais
  //     renvoyé par un navigateur HTTP).
  const noTls = await fetch(authBase + "/api/v1/auth/login", {
    method: "POST",
    headers: H,
    body: JSON.stringify({ password: "coach-pass", totp: totpCode("ABCDEFGHIJKLMNOP234567QRSTUVWXYZ", new Date()) }),
  });
  ok(!/secure/i.test(noTls.headers.get("set-cookie") ?? ""), "auth UI : sans proxy → pas de `Secure` sur le cookie");
  const tls = await fetch(authBase + "/api/v1/auth/login", {
    method: "POST",
    headers: { ...H, "x-forwarded-proto": "https" },
    body: JSON.stringify({ password: "coach-pass", totp: totpCode("ABCDEFGHIJKLMNOP234567QRSTUVWXYZ", new Date()) }),
  });
  ok(/secure/i.test(tls.headers.get("set-cookie") ?? ""), "auth UI : X-Forwarded-Proto: https + trustProxy → `Secure` posé");

  // 4. Avec session → 200 ; logout → invalide.
  const ath = await fetch(authBase + "/api/v1/athletes", { headers: withC });
  ok(ath.status === 200, "auth UI : API privée 200 avec session");
  const out = await fetch(authBase + "/api/v1/auth/logout", { method: "POST", headers: withC });
  ok(out.status === 200, "auth UI : logout");
  const afterOut = await fetch(authBase + "/api/v1/athletes", { headers: withC });
  ok(afterOut.status === 401, "auth UI : session invalide après logout");

  // 5. Clé MCP : sans → échec de connexion ; avec Bearer (requestInit) → tools.
  let noKeyErr: string | null = null;
  try {
    await new Client({ name: "e2e-mcp-nokey", version: "0" }).connect(
      new StreamableHTTPClientTransport(new URL(authBase + "/mcp")),
    );
  } catch (e) {
    noKeyErr = String(e);
  }
  ok(noKeyErr !== null, "MCP key : sans clé, la connexion échoue (401)");
  const mcpTransport = new StreamableHTTPClientTransport(new URL(authBase + "/mcp"), {
    requestInit: { headers: { authorization: "Bearer k-mcp-e2e" } },
  });
  const mcpClient = new Client({ name: "e2e-mcp-key", version: "0" });
  await mcpClient.connect(mcpTransport);
  ok(
    (await mcpClient.listTools()).tools.some((t) => t.name === "halex_plan_workout"),
    "MCP key : Bearer valide → outils listés",
  );
  await mcpClient.close();

  await authApp.close();
  createdAuth.ctx.db.raw.close();
}

await app.close();
ctx.db.raw.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} OK / ${fail} KO`);
process.exit(fail === 0 ? 0 : 1);

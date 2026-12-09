/** E2E — v3.1 : Nolio v2 (mock), suppression connexion, comptes non liés, MCP plan. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "halex-e2e-"));
process.env.HALEX_MOCK_CONNECTORS = "true";
process.env.HALEX_MCP_HTTP_ENABLED = "true";
process.env.HALEX_MASTER_KEY = "a".repeat(64);
process.env.HALEX_DB_PATH = path.join(tmp, "halex.db");
process.env.HALEX_LOG_LEVEL = "silent";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { createApp } = await import("./src/app.js");
const created = await createApp({
  masterKey: "a".repeat(64),
  dbPath: process.env.HALEX_DB_PATH,
  port: 0,
  host: "127.0.0.1",
  mcpHttpEnabled: true,
  mockConnectors: true,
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
    credentials: { client_id: "id", client_secret: "secret", base_url: "mock://th" },
  })) as { id: string };
  thConnId = thConn.id;
  const thSync = (await post(`/api/v1/connections/${thConn.id}/sync`, {})) as { accounts: number };
  ok(thSync.accounts === 2, `connexion TrainHeroic : ${thSync.accounts} comptes découverts`);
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
  const accs2 = JSON.parse(rows2.find((a) => a.opaque_code === "ATH-002")!.linked_accounts) as { source: string; name: string; public_url: string | null }[];
  ok(accs2.length === 1 && accs2[0].source === "nolio" && accs2[0].name.length > 0, "linked_accounts : nom par plateforme présent (prénom + nom)");
  ok(accs2[0].public_url === null || accs2[0].public_url === undefined, "linked_accounts : aucune URL publique inventée (Nolio n'en expose pas)");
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

// 4b. Ré-synchro après liaisons : les séances des comptes liés arrivent.
{
  const sync2 = (await post(`/api/v1/connections/${conn.id}/sync`, {})) as { workouts: number };
  ok(sync2.workouts > 0, `synchro post-liaison : ${sync2.workouts} séances mock`);
}

// 4c. Suppression d'une fiche du référentiel : LOCALE HALex uniquement.
{
  const ath2 = (await get("/api/v1/athletes")) as { opaque_code: string; id: string }[];
  const target = ath2.find((a) => a.opaque_code === "ATH-002")!;
  const del = await fetch(base + `/api/v1/athletes/${target.id}`, { method: "DELETE" });
  ok(del.ok, "DELETE /api/v1/athletes/:id (suppression de fiche)");
  const after = (await get("/api/v1/athletes")) as { opaque_code: string }[];
  ok(!after.some((a) => a.opaque_code === "ATH-002"), "fiche ATH-002 supprimée");
  const raw3 = (await import("./src/db/client.js")).openDb(process.env.HALEX_DB_PATH!).raw;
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
const raw2 = (await import("./src/db/client.js")).openDb(process.env.HALEX_DB_PATH!).raw;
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

await app.close();
ctx.db.raw.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} OK / ${fail} KO`);
process.exit(fail === 0 ? 0 : 1);

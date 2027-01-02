/**
 * E2E — v3.2 MULTI-COACH :
 *  - bootstrap 1er admin (env requis), création de coachs par l'admin ;
 *  - isolation totale entre coachs (UI, API, MCP — clés distinctes) ;
 *  - bootstrap FRAIS + auth (app dédiée, base vide) ;
 *  - pare-feu / plan / passthrough par coach ; brouillon + 2 instances.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "halex-e2e-"));
process.env.HALEX_MOCK_NOLIO = "true";
process.env.HALEX_MOCK_TRAINHEROIC = "true";
process.env.HALEX_MOCK_GARMIN = "true";
process.env.HALEX_MOCK_QUICKCOACH = "true";
process.env.HALEX_MASTER_KEY = "a".repeat(64);
process.env.HALEX_LOG_LEVEL = "silent";

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
const { createApp } = await import("./src/app.js");
const { totpCode } = await import("./src/auth/totp.js");
const { decryptCredentials } = await import("./src/crypto/vault.js");

let pass = 0;
let fail = 0;
function ok(cond: boolean, label: string): void {
  if (cond) { pass++; console.log("  ✓ " + label); } else { fail++; console.error("  ✗ " + label); }
}

type Json = { status: number; body: any };
interface ClientH {
  base: string;
  get: <T,>(p: string, cookie?: string) => Promise<Json>;
  post: (p: string, body: unknown, cookie?: string, headers?: Record<string, string>) => Promise<Json>;
  del: (p: string, cookie?: string, headers?: Record<string, string>) => Promise<Json>;
}
function client(base: string): ClientH {
  const jres = async (r: Response) => (await r.json().catch(() => null)) as any;
  return {
    base,
    get: async <T,>(p: string, cookie?: string) => {
      const r = await fetch(base + p, { headers: cookie ? { cookie } : {} });
      return { status: r.status, body: (await jres(r)) as T };
    },
    post: async (p: string, body: unknown, cookie?: string, headers: Record<string, string> = {}) => {
      const r = await fetch(base + p, {
        method: "POST",
        headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}), ...headers },
        body: JSON.stringify(body),
      });
      return { status: r.status, body: await jres(r) };
    },
    del: async (p: string, cookie?: string, headers: Record<string, string> = {}) => {
      const r = await fetch(base + p, { method: "DELETE", headers: { ...(cookie ? { cookie } : {}), ...headers } });
      return { status: r.status, body: await jres(r) };
    },
  };
}

async function login(base: string, username: string, password: string, totp: string): Promise<{ status: number; cookie: string }> {
  const r = await fetch(base + "/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username, password, totp }),
  });
  return { status: r.status, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0] ?? "" };
}

function mcpTransport(base: string, key: string): InstanceType<typeof StreamableHTTPClientTransport> {
  return new StreamableHTTPClientTransport(new URL(base + "/mcp"), {
    requestInit: { headers: { authorization: "Bearer " + key } },
  });
}

const BOOTSTRAP = { adminUser: "admin", adminPass: "admin-pass-123" };

// ============================================================================
// 1. APP PRINCIPALE (brouillon ON, base fraîche) — bootstrap 1er admin.
// ============================================================================
const created = await createApp({
  masterKey: "a".repeat(64),
  dbPath: path.join(tmp, "halex.db"),
  mockDbPath: path.join(tmp, "halex-mock.db"),
  port: 0,
  host: "127.0.0.1",
  mcpHttpEnabled: true,
  mock: { nolio: true, trainheroic: true, garmin: true, quickcoach: true },
  bootstrap: BOOTSTRAP,
});
const { app, ctx } = created;
const url = await app.listen({ port: 0, host: "127.0.0.1" });
const base = url.replace(/\/$/, "");
const api = client(base);

// 1a. Bootstrap : l'admin existe ; aucun coach (full version fraîche).
{
  const anon = await api.get("/api/v1/athletes");
  ok(anon.status === 401, "bootstrap : API privée 401 sans session (auth TOUJOURS active)");
  const admin = await login(base, "admin", "admin-pass-123", "");
  ok(admin.status === 200 && admin.cookie.length > 0, "bootstrap : login admin (mdp, pas de TOTP requis)");
  const me = await api.get("/api/v1/auth/me", admin.cookie);
  ok(me.body.username === "admin" && me.body.isAdmin === true && me.body.mfaRequired === false, "bootstrap : profil admin pur (MFA off)");
  const noAdmin = await login(base, "admin", "nope", "");
  ok(noAdmin.status === 401, "bootstrap : mdp admin invalide → 401");
}

let adminCookie = "";
{
  const a = await login(base, "admin", "admin-pass-123", "");
  adminCookie = a.cookie;
  // L'admin est pur : les routes coach lui sont refusées STRUCTURELLEMENT
  // (côté UI, ces onglets ne sont pas dans sa nav).
  const aths = await api.get("/api/v1/athletes", a.cookie);
  ok(aths.status === 403, "admin pur : /api/v1/athletes → 403 (ne gère pas de données)");
  const conns = await api.get("/api/v1/connections", a.cookie);
  ok(conns.status === 403, "admin pur : /api/v1/connections → 403");
  const priv = await api.get("/api/v1/privacy", a.cookie);
  ok(priv.status === 403, "admin pur : /api/v1/privacy → 403");
  const inst = await api.get("/api/v1/instance", a.cookie);
  ok(inst.status === 200, "admin pur : /api/v1/instance reste accessible (bande brouillon)");
}

// 1b. L'admin crée le coach A (clé MCP + OTP retournés UNE SEULE FOIS).
let keyA = "";
let coachACookie = "";
let totpA = "";
{
  const createdA = (await api.post("/api/v1/admin/coaches", {
    username: "coach-a",
    display_name: "Coach A",
    password: "pass-a-12345",
    mfa_required: true,
  }, adminCookie)).body as { coach: { id: string }; mcpApiKey: string; totpSecret?: string };
  ok(createdA.coach && createdA.mcpApiKey.length === 64, "admin : coach A créé (clé MCP 64 hex)");
  keyA = createdA.mcpApiKey;
  totpA = createdA.totpSecret ?? "";
  ok(totpA.length > 0, "admin : secret TOTP généré (affiché une seule fois)");
  const dup = await api.post("/api/v1/admin/coaches", { username: "coach-a", display_name: "x", password: "12345678" }, adminCookie);
  ok(dup.status === 409, "admin : identifiant déjà pris → 409");
  const ca = await login(base, "coach-a", "pass-a-12345", totpCode(totpA, new Date()));
  ok(ca.status === 200, "coach A : login (username + mdp + TOTP)");
  coachACookie = ca.cookie;
  const meA = await api.get("/api/v1/auth/me", coachACookie);
  ok(meA.body.username === "coach-a" && meA.body.isAdmin === false && meA.body.hasMcpKey === true, "coach A : profil (MFA requis, clé MCP obtenue)");
}

// 2. Connexion Nolio (mock) — vérification AUTOMATIQUE à la création + sync — session coach A.
const conn = (await api.post("/api/v1/connections", { source: "nolio", label: "Nolio E2E", credentials: { api_key: "nolio_sk_test", base_url: "mock://nolio" } }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number; error?: string } };
ok(!!conn.id, "connexion créée (session coach A)");
ok(conn.check?.ok === true && conn.check.accounts === 2, `création : vérification automatique d'office (${conn.check.accounts} comptes découverts, pas de bouton « Tester »)`);
const sync = (await api.post(`/api/v1/connections/${conn.id}/sync`, {}, coachACookie)).body as { source: string; accounts: number };
ok(sync.source === "nolio" && sync.accounts === 2, `vérification (passe unique) : ${sync.accounts} comptes découverts (aucune donnée copiée)`);

// 2b. Brouillon : catalogue + drapeau ligne.
{
  const ct = (await api.get("/api/v1/connectors", coachACookie)).body as { id: string; mockActive: boolean }[];
  ok(
    ct.find((c) => c.id === "nolio")!.mockActive === true &&
      ct.find((c) => c.id === "trainheroic")!.mockActive === true &&
      ct.find((c) => c.id === "garmin")!.mockActive === true &&
      ct.find((c) => c.id === "quickcoach")!.mockActive === true,
    "brouillon : catalogue — clés par source (ON : nolio + trainheroic + garmin + quickcoach)",
  );
  const rows = (await api.get("/api/v1/connections", coachACookie)).body as { mock: boolean }[];
  ok(rows.every((r) => r.mock === true), "brouillon : la connexion est marquée mock (drapeau UI)");
}

// 3. Comptes non liés + athlète + liaisons (session coach A).
let avail = (await api.get("/api/v1/links/available", coachACookie)).body as { source: string; external_name: string }[];
ok(avail.length === 2, `comptes non liés : ${avail.length} trouvés`);
ok(avail.some((a) => a.source === "nolio" && a.external_name.includes("personnel")), "compte propre présent dans la liste non liés");

const ath = (await api.post("/api/v1/athletes", { real_name: "Thierry Machin", alias: "Faucon" }, coachACookie)).body as { id: string; opaqueCode: string };
ok(ath.opaqueCode === "ATH-001", `opaque généré (référentiel de coach A) : ${ath.opaqueCode}`);
const accounts = (await api.get(`/api/v1/connections/${conn.id}/accounts`, coachACookie)).body as { id: string }[];
for (const acc of accounts) {
  await api.post(`/api/v1/athletes/${ath.id}/links`, { source: "nolio", platform_account_id: acc.id }, coachACookie);
}
avail = (await api.get("/api/v1/links/available", coachACookie)).body;
ok(avail.length === 0, "aucun compte non lié après liaisons");
{
  const athRows = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const linked = JSON.parse(athRows.find((a) => a.opaque_code === "ATH-001")!.linked) as { source: string }[];
  ok(linked.length === 2, `ATH-001 lié sur ${linked.length} sources`);
}

// 3c. Vue privacy « surcharge par athlète ».
{
  const priv = (await api.get(`/api/v1/privacy?scope=athlete&athlete_id=${ath.id}`, coachACookie)).body as { source: string; fieldKey: string; effectiveScope: "global" | "athlete"; isExposed: 0 | 1 }[];
  const srcSeen = new Set(priv.map((p) => p.source));
  ok(srcSeen.has("nolio") && srcSeen.has("trainheroic"), "privacy (athlète) : état effectif de TOUS les champs de toutes les sources");
  ok(priv.some((p) => p.source === "nolio" && p.fieldKey === "workouts.summary") && priv.some((p) => p.source === "trainheroic" && p.fieldKey === "metrics.rpe"), "privacy (athlète) : champs canoniques présents");
  ok(priv.length > 0 && priv.every((p) => p.effectiveScope === "global"), "privacy (athlète) : sans surcharge, tout hérite du global");
  const po = (await api.post("/api/v1/privacy", { scope: "athlete", athlete_id: ath.id, source: "trainheroic", field_key: "metrics.rpe", is_exposed: 0 }, coachACookie)).body as { ok: boolean };
  ok(po.ok === true, "privacy : surcharge athlète enregistrée");
  const priv2 = (await api.get(`/api/v1/privacy?scope=athlete&athlete_id=${ath.id}`, coachACookie)).body as { source: string; fieldKey: string; effectiveScope: "global" | "athlete"; isExposed: 0 | 1 }[];
  const rpe = priv2.find((p) => p.source === "trainheroic" && p.fieldKey === "metrics.rpe");
  ok(rpe?.effectiveScope === "athlete" && rpe?.isExposed === 0, "privacy (athlète) : provenance = surcharge, valeur appliquée");
}

// 3e. Unicité du pseudo IA DANS LE RÉFÉRENTIEL DU COACH.
{
  const dup = await api.post("/api/v1/athletes", { real_name: "Autre Personne", alias: "faUCON" }, coachACookie);
  ok(dup.status === 409, "pseudo déjà utilisé (insensible à la casse) : refusé (409)");
}

// 3b. Fiche ATH-002 + linked_accounts.
const ath2 = (await api.post("/api/v1/athletes", { real_name: "Autre Personne", alias: "Buse" }, coachACookie)).body as { id: string; opaqueCode: string };
ok(ath2.opaqueCode === "ATH-002", `fiche ATH-002 générée : ${ath2.opaqueCode}`);
await api.post(`/api/v1/athletes/${ath2.id}/links`, { source: "nolio", platform_account_id: accounts[0]!.id }, coachACookie);
{
  const rows2 = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const accs2 = JSON.parse(rows2.find((a) => a.opaque_code === "ATH-002")!.linked_accounts) as { source: string; name: string }[];
  ok(accs2.length === 1 && accs2[0]!.source === "nolio" && accs2[0]!.name.length > 0, "linked_accounts : nom par plateforme présent (prénom + nom)");
  ok("public_url" in accs2[0]! === false, "linked_accounts : notion « page publique » retirée (champ absent)");
}

// 3d. Connexion TrainHeroic (multi-sources sur ATH-001).
let thConnId = "";
{
  const thConn = (await api.post("/api/v1/connections", {
    source: "trainheroic",
    label: "TrainHeroic E2E",
    credentials: { email: "mock@th.mock", password: "mock", base_url: "mock://th" },
  }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number } };
  thConnId = thConn.id;
  ok(thConn.check?.ok === true && thConn.check.accounts === 2, `connexion TrainHeroic : vérif. auto à la création (${thConn.check.accounts} comptes découverts)`);
  const thRows = (await api.get("/api/v1/connections", coachACookie)).body as { id: string; mock: boolean }[];
  ok(thRows.find((r) => r.id === thConn.id)!.mock === true, "brouillon TH : la clé HALEX_MOCK_TRAINHEROIC active la fausse API");
  const thAccounts = (await api.get(`/api/v1/connections/${thConn.id}/accounts`, coachACookie)).body as { id: string }[];
  ok(thAccounts.length === 2, "comptes TrainHeroic découverts");
  await api.post(`/api/v1/athletes/${ath.id}/links`, { source: "trainheroic", platform_account_id: thAccounts[0]!.id }, coachACookie);
  const ath3 = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const linked3 = JSON.parse(ath3.find((a) => a.opaque_code === "ATH-001")!.linked) as { source: string }[];
  ok(linked3.some((s) => s.source === "nolio") && linked3.some((s) => s.source === "trainheroic"), "fiche ATH-001 liée sur nolio ET trainheroic (rattachement multi-sources)");
}

// 3g. Connexion GARMIN (mock) — 1 clé = 1 compte, lié à ATH-002.
let garminConnId = "";
{
  const gConn = (await api.post("/api/v1/connections", {
    source: "garmin",
    label: "Garmin E2E",
    credentials: { api_key: "mock-key", base_url: "mock://garmin" },
  }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number } };
  garminConnId = gConn.id;
  ok(gConn.check?.ok === true && gConn.check.accounts === 1, `connexion Garmin : vérif. auto à la création (1 clé = 1 compte, ${gConn.check.accounts} découvert)`);
  const gRows = (await api.get("/api/v1/connections", coachACookie)).body as { id: string; mock: boolean }[];
  ok(gRows.find((r) => r.id === gConn.id)!.mock === true, "brouillon Garmin : la clé HALEX_MOCK_GARMIN active la fausse API");
  const gAccounts = (await api.get(`/api/v1/connections/${gConn.id}/accounts`, coachACookie)).body as { id: string; label: string }[];
  ok(gAccounts.length === 1 && gAccounts[0]!.label.length > 0, "Garmin : 1 compte découvert (pas d'énumération d'athlètes)");
  await api.post(`/api/v1/athletes/${ath2.id}/links`, { source: "garmin", platform_account_id: gAccounts[0]!.id }, coachACookie);
  const athG = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const linkedG = JSON.parse(athG.find((a) => a.opaque_code === "ATH-002")!.linked) as { source: string }[];
  ok(linkedG.some((s) => s.source === "nolio") && linkedG.some((s) => s.source === "garmin"), "fiche ATH-002 liée sur nolio ET garmin (la clé de l'athlète)");
  // Confidentialité par défaut (Loi 25) : standard exposé, sensible masqué.
  const privG = (await api.get(`/api/v1/privacy?scope=athlete&athlete_id=${ath2.id}`, coachACookie)).body as { source: string; fieldKey: string; classification: string; isExposed: 0 | 1 }[];
  const gSteps = privG.find((p) => p.source === "garmin" && p.fieldKey === "metrics.steps");
  const gHrv = privG.find((p) => p.source === "garmin" && p.fieldKey === "metrics.hrv_rmssd");
  ok(gSteps?.classification === "standard" && gSteps?.isExposed === 1, "privacy Garmin : `metrics.steps` standard, exposé par défaut");
  ok(gHrv?.classification === "sensitive_hidden_by_default" && gHrv?.isExposed === 0, "privacy Garmin : `metrics.hrv_rmssd` sensible, masqué par défaut");
}

// 3f. Statut des comptes liés : initialisé d'office à la liaison, rafraîchi au sync.
{
  const athRows = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const linkedAccs = JSON.parse(athRows.find((a) => a.opaque_code === "ATH-001")!.linked_accounts) as { source: string; id: string; last_check_ok: number | null; last_check_at: number | null }[];
  ok(linkedAccs.length === 3, "statut comptes : 3 comptes liés à ATH-001 (2 nolio + 1 trainheroic)");
  ok(linkedAccs.every((a) => a.last_check_ok === 1 && a.last_check_at !== null), "statut comptes : initialisé d'office à la liaison (pastille verte, zéro appel réseau)");
  // Le sync (passe unique) rafraîchit le statut des comptes liés : présents → 1.
  const syncN = (await api.post(`/api/v1/connections/${conn.id}/sync`, {}, coachACookie)).body as { accounts: number };
  ok(syncN.accounts === 2, "sync : passe unique (comptes découverts + statut lié rafraîchi)");
  const athRows2 = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const linkedAccs2 = JSON.parse(athRows2.find((a) => a.opaque_code === "ATH-001")!.linked_accounts) as { last_check_ok: number | null; last_check_at: number | null }[];
  ok(linkedAccs2.length === 3 && linkedAccs2.every((a) => a.last_check_ok === 1) && linkedAccs2.every((a) => a.last_check_at !== null), "sync : statut persisté après passe (pastille verte)");
  const gone = await api.post(`/api/v1/accounts/${linkedAccs[0]!.id}/check`, {}, coachACookie);
  ok(gone.status === 404, "vérif. comptes : route /check retirée (404) — le sync est la passe unique");
}

// 3h. Délier / relier un compte d'une fiche (par athlète).
{
  // `accounts[1]` = le compte nolio lié UNIQUEMENT à ATH-001 (`accounts[0]` est
  // aussi lié à ATH-002 : un déliement y laisserait le compte hors « non liés »).
  const targetAcc = accounts[1]!;
  const rowsU = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const accsU = JSON.parse(rowsU.find((a) => a.opaque_code === "ATH-001")!.linked_accounts) as { source: string; id: string; link_id: string }[];
  const u = accsU.find((a) => a.id === targetAcc.id)!;
  const rU = await api.del(`/api/v1/athletes/${ath.id}/links/${u.link_id}`, coachACookie);
  ok(rU.status === 200, "délier : la liaison ATH-001 ↔ compte nolio est retirée (200)");
  // NB : `thAccounts[1]` (jamais lié) reste dans la liste « non liés » — on
  // check la présence/absence du compte ciblé, pas le total.
  const availU = (await api.get("/api/v1/links/available", coachACookie)).body as { source: string; id: string }[];
  ok(availU.some((a) => a.source === "nolio" && a.id === targetAcc.id), "délier : le compte réapparaît dans la liste « non liés »");
  const rowsU2 = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const accsU2 = JSON.parse(rowsU2.find((a) => a.opaque_code === "ATH-001")!.linked_accounts) as { source: string }[];
  ok(accsU2.length === 2, "délier : ATH-001 garde ses 2 autres comptes (pas de cascade)");
  await api.post(`/api/v1/athletes/${ath.id}/links`, { source: "nolio", platform_account_id: targetAcc.id }, coachACookie);
  const availU2 = (await api.get("/api/v1/links/available", coachACookie)).body as { id: string }[];
  ok(!availU2.some((a) => a.id === targetAcc.id), "relier : le compte est de nouveau lié (plus dans la liste « non liés »)");
}

// 3i. GARMIN : délier → libellé neutre (« n'est plus à personne ») ; relier → libellé du propriétaire courant.
{
  const rowsG = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const accsG = JSON.parse(rowsG.find((a) => a.opaque_code === "ATH-002")!.linked_accounts) as { source: string; link_id: string }[];
  const g = accsG.find((a) => a.source === "garmin")!;
  const rG = await api.del(`/api/v1/athletes/${ath2.id}/links/${g.link_id}`, coachACookie);
  ok(rG.status === 200, "garmin délier : la liaison ATH-002 ↔ compte garmin est retirée (200)");
  const connsG = (await api.get("/api/v1/connections", coachACookie)).body as { id: string; label: string }[];
  ok(connsG.find((c) => c.id === garminConnId)!.label === "Garmin — clé API", "garmin délier : libellé NEUTRE (le compte n'est plus à personne)");
  const availG = (await api.get("/api/v1/links/available", coachACookie)).body as { source: string; connection_id: string }[];
  ok(availG.some((a) => a.source === "garmin" && a.connection_id === garminConnId), "garmin délier : l'orphelin est dans « non liés » (avec connection_id, purgable)");
  // Re-liage : le libellé suit le PROPRIÉTAIRE COURANT (ATH-002 = « Buse »).
  const gAcc = (await api.get(`/api/v1/connections/${garminConnId}/accounts`, coachACookie)).body as { id: string }[];
  await api.post(`/api/v1/athletes/${ath2.id}/links`, { source: "garmin", platform_account_id: gAcc[0]!.id }, coachACookie);
  const connsG2 = (await api.get("/api/v1/connections", coachACookie)).body as { id: string; label: string }[];
  ok(connsG2.find((c) => c.id === garminConnId)!.label === "Garmin — Buse", "garmin relier : libellé = alias de la fiche courante");
  const availG2 = (await api.get("/api/v1/links/available", coachACookie)).body as { connection_id: string }[];
  ok(!availG2.some((a) => a.connection_id === garminConnId), "garmin relier : l'orphelin n'est plus dans « non liés »");
}

// 3j. Connexion QuickCoach (mock) — la fiche du COACH : les clients du coach,
//     chacun rattachable à une ATH-XXX (comme le roster Nolio/TrainHeroic).
let qcConnId = "";
{
  const qcConn = (await api.post("/api/v1/connections", {
    source: "quickcoach",
    label: "QuickCoach E2E",
    credentials: { email: "coach@mock.qc", code: "000000" },
  }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number } };
  qcConnId = qcConn.id;
  ok(qcConn.check?.ok === true && qcConn.check.accounts === 3, `connexion QuickCoach : vérif. auto à la création (${qcConn.check.accounts} comptes découverts — les clients du coach)`);
  const qcRows = (await api.get("/api/v1/connections", coachACookie)).body as { id: string; mock: boolean }[];
  ok(qcRows.find((r) => r.id === qcConnId)!.mock === true, "brouillon QuickCoach : la clé HALEX_MOCK_QUICKCOACH active la fausse API");
  const qcAccounts = (await api.get(`/api/v1/connections/${qcConnId}/accounts`, coachACookie)).body as { id: string; label: string }[];
  ok(qcAccounts.length === 3 && qcAccounts.every((a) => a.label.length > 0), "QuickCoach : 3 comptes découverts (1 self + 2 clients démo)");
  // « Envoyer le code » : en BROUILLON, refusé (zéro réseau — pas de boîte mail mock).
  const qcCode = await api.post("/api/v1/connections/quickcoach/login-code", { email: "coach@mock.qc" }, coachACookie);
  ok(qcCode.status === 400, "brouillon QuickCoach : « Envoyer le code » refusé (zéro réseau)");
  // Un CLIENT du coach se rattache à ATH-002 (déjà nolio + garmin).
  await api.post(`/api/v1/athletes/${ath2.id}/links`, { source: "quickcoach", platform_account_id: qcAccounts[1]!.id }, coachACookie);
  const athQ = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const linkedQ = JSON.parse(athQ.find((a) => a.opaque_code === "ATH-002")!.linked) as { source: string }[];
  ok(linkedQ.some((s) => s.source === "nolio") && linkedQ.some((s) => s.source === "garmin") && linkedQ.some((s) => s.source === "quickcoach"), "fiche ATH-002 liée sur nolio + garmin ET quickcoach (multi-sources)");
  // Confidentialité par défaut (Loi 25) : result + weight exposés (standard).
  const privQ = (await api.get(`/api/v1/privacy?scope=athlete&athlete_id=${ath2.id}`, coachACookie)).body as { source: string; fieldKey: string; classification: string; isExposed: 0 | 1 }[];
  const qResult = privQ.find((p) => p.source === "quickcoach" && p.fieldKey === "metrics.result");
  const qWeight = privQ.find((p) => p.source === "quickcoach" && p.fieldKey === "metrics.weight");
  ok(qResult?.classification === "standard" && qResult?.isExposed === 1, "privacy QuickCoach : `metrics.result` standard, exposé par défaut");
  ok(qWeight?.classification === "standard" && qWeight?.isExposed === 1, "privacy QuickCoach : `metrics.weight` standard, exposé par défaut");
}

// 3j. NOUVELLE FICHE VIDE : `POST /api/v1/athletes` (pseudo, sans compte lié) —
//   le bouton « Nouvelle fiche vide » de l'écran Athlètes.
{
  const blank = await api.post("/api/v1/athletes", { real_name: "Fiche Vide", alias: "fv_test" }, coachACookie);
  ok(blank.status === 200, "fiche vide : créée (POST /athletes, pseudo sans compte lié)");
  const blankRows = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const blankRow = blankRows.find((a) => a.opaque_code === blank.body.opaqueCode);
  ok(blankRow !== undefined && JSON.parse(blankRow.linked).length === 0, "fiche vide : sans aucun compte lié (rattachement plus tard)");
  const delBlank = await api.del(`/api/v1/athletes/${blank.body.id}`, coachACookie);
  ok(delBlank.status === 200, "fiche vide : supprimée (nettoyage)");
}

// 4. MCP HTTP — Bearer = CLÉ DU COACH A (l'identité du coach).
{
  const transport = mcpTransport(base, keyA);
  const clientM = new Client({ name: "e2e-a", version: "0" });
  await clientM.connect(transport);
  const toolsRes = await clientM.listTools();
  ok(toolsRes.tools.some((t) => t.name === "halex_plan_workout"), "outil halex_plan_workout présent (clé A)");
  const listRes = (await clientM.callTool({ name: "halex_list_athletes", arguments: {} })) as { content: { text: string }[] };
  const athletesA = JSON.parse(listRes.content[0]!.text) as { athleteId: string }[];
  ok(athletesA.length === 2 && athletesA.every((a) => a.athleteId.startsWith("ATH-")), "MCP (clé A) : list_athletes = 2 fiches pseudonymisées");
  const planRes = (await clientM.callTool({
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
  const planJson = JSON.parse(planRes.content[0]!.text) as { results: { source: string; ok: boolean }[]; alias: string };
  ok(!planRes.isError && planJson.alias === "Faucon" && planJson.results.every((r) => r.ok), "plan MCP : ATH-001 planifié sur nolio (mock)");
  ok(!/usr_|nolio_sk|Thierry/.test(planRes.content[0]!.text), "plan MCP : aucun identifiant externe ni PII dans le résultat");
  await clientM.close();
}

// 4d. MCP passthrough natif (clé A) : cible imposée, réponse épurée.
{
  const clientP = new Client({ name: "e2e-pt", version: "0" });
  await clientP.connect(mcpTransport(base, keyA));
  ok((await clientP.listTools()).tools.some((t) => t.name === "halex_platform_call"), "outil halex_platform_call présent");
  const call = (args: Record<string, unknown>) =>
    clientP.callTool({ name: "halex_platform_call", arguments: args }) as Promise<{ content: { text: string }[]; isError: boolean }>;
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
  const pt = JSON.parse(res.content[0]!.text) as any;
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
  ok(!/usr_|nolio_sk|Prénom Démo|Nom Démo/.test(res.content[0]!.text), "passthrough : aucun id externe ni PII dans le texte");
  // Portée par athlète, CÔTÉ CLIENT : l'API est « non-fiable » sur `?athlete=`
  // (même page avec ou sans le paramètre) — le brouillon renvoie la même page
  // (ligne du compte visé + ligne d'UN AUTRE ATHLÈTE) ; le connecteur doit
  // l'écarter : on ne voit jamais les séances d'un autre athlète.
  const getRes = await call({ source: "nolio", athleteId: "ATH-001", method: "GET", path: "/planned/trainings/" });
  const getJson = JSON.parse(getRes.content[0]!.text) as any;
  ok(
    !getRes.isError && getJson.status === 200 && Array.isArray(getJson.data.data) && getJson.data.data.length === 1 &&
      getJson.data.data[0]!.id === "ptn_usr_demo1_1",
    "passthrough GET : portée par athlète — seulement la ligne du compte visé",
  );
  ok(!/usr_autre|Autre Athlète|ptn_autre/.test(getRes.content[0]!.text), "passthrough GET : la séance d'un autre athlète est écartée (portée client)");
  const getSelfRes = await call({ source: "nolio", method: "GET", path: "/planned/trainings/" });
  const getSelfJson = JSON.parse(getSelfRes.content[0]!.text) as any;
  ok(
    !getSelfRes.isError && Array.isArray(getSelfJson.data.data) && getSelfJson.data.data.length === 1 &&
      getSelfJson.data.data[0]!.id === "ptn_self_1",
    "passthrough GET (compte propre) : jamais la ligne d'un autre athlète",
  );
  const selfRes = await call({ source: "nolio", method: "GET", path: "/me/" });
  const selfJson = JSON.parse(selfRes.content[0]!.text) as any;
  ok(!selfRes.isError && selfJson.target === "compte propre (self)", "passthrough : compte propre du coach A (athleteId omis)");
  const badSelf = await call({
    source: "nolio",
    method: "POST",
    path: "/planned/trainings/",
    body: { name: "X", date_start: "2026-12-21", sport: "spt_mock", athletes: ["usr_demo1"] },
  });
  ok(/retirer `athletes`/.test(badSelf.content[0]!.text), "passthrough : self ne peut pas cibler un athlète géré (refus explicite)");
  await clientP.close();
}

// 4b. Post-liaisons : les comptes liés se lisent EN DIRECT (LIVE, sans synchro).
{
  const clientL = new Client({ name: "e2e-live", version: "0" });
  await clientL.connect(mcpTransport(base, keyA));
  const t = new Date().toISOString().slice(0, 10);
  const s = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const liveRes = (await clientL.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: "ATH-001", source: "nolio", startDate: s, endDate: t },
  })) as { content: { text: string }[] };
  const liveJson = JSON.parse(liveRes.content[0]!.text) as { workouts: { source: string }[] };
  ok(liveJson.workouts.length > 0 && liveJson.workouts.every((w) => w.source === "nolio"), `LIVE post-liaison : ${liveJson.workouts.length} séances lues en direct (comptes Nolio liés)`);
  await clientL.close();
}

// 4e. Le brouillon est GÉRABLE (clé A) — les écritures se lisent EN DIRECT.
{
  const clientM = new Client({ name: "e2e-mock", version: "0" });
  await clientM.connect(mcpTransport(base, keyA));
  const call = (args: Record<string, unknown>) =>
    clientM.callTool({ name: "halex_platform_call", arguments: args }) as Promise<{ content: { text: string }[]; isError: boolean }>;
  const d = new Date(Date.now() - 5 * 86400000).toISOString().slice(0, 10);
  const liveCount = (source: string) =>
    clientM.callTool({ name: "halex_get_workouts", arguments: { athleteId: "ATH-001", source, startDate: d, endDate: d } })
      .then((r) => (JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as { workouts: unknown[] }).workouts.length);
  const nBase = await liveCount("nolio");
  const planRes = (await clientM.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "Sortie 8 km gérée", date: d, sportName: "Course", rpe: 6 },
  })) as { content: { text: string }[]; isError: boolean };
  const planJson = JSON.parse(planRes.content[0]!.text) as { results: { source: string; ok: boolean }[] };
  ok(!planRes.isError && planJson.results.length === 2 && planJson.results.every((r) => r.ok), "brouillon : plan (agent) écrit dans la fausse API (2 comptes Nolio)");
  ok((await liveCount("nolio")) === nBase + 2, "brouillon : les 2 séances ajoutées se lisent EN DIRECT (LIVE)");
  const add = await call({ source: "nolio", athleteId: "ATH-001", method: "POST", path: "/planned/trainings/", body: { name: "Suppression test", date_start: d, sport: "Course" } });
  const addJson = JSON.parse(add.content[0]!.text) as { data: { id: string } };
  ok(!add.isError && typeof addJson.data.id === "string" && addJson.data.id.length > 0, "brouillon : POST → id de l'événement créé retourné");
  ok((await liveCount("nolio")) === nBase + 3, "brouillon : le POST natif impacte la fausse API (1 compte visé) — lecture LIVE");
  const del = await call({ source: "nolio", athleteId: "ATH-001", method: "DELETE", path: `/planned/trainings/${addJson.data.id}/` });
  ok(!del.isError, "brouillon : DELETE de la séance");
  ok((await liveCount("nolio")) === nBase + 2, "brouillon : la séance supprimée n'est plus lue (LIVE)");
  const thBase = await liveCount("trainheroic");
  const thPlan = (await clientM.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "trainheroic", name: "Squat TH géré", date: d, sportName: "Squat", durationMin: 45 },
  })) as { content: { text: string }[]; isError: boolean };
  const thPlanJson = JSON.parse(thPlan.content[0]!.text) as { results: { ok: boolean }[] };
  ok(!thPlan.isError && thPlanJson.results.length === 1 && thPlanJson.results.every((r) => r.ok), "brouillon TH : plan écrit dans la fausse API");
  ok((await liveCount("trainheroic")) === thBase + 1, "brouillon TH : la séance se lit EN DIRECT (LIVE)");
  await clientM.close();
}

// 4f. BIBLIOTHÈQUE + planification STRUCTURÉE (clé A).
{
  const clientS = new Client({ name: "e2e-struct", version: "0" });
  await clientS.connect(mcpTransport(base, keyA));
  ok((await clientS.listTools()).tools.some((t) => t.name === "halex_search_exercises"), "outil halex_search_exercises présent");
  const searchRes = (await clientS.callTool({
    name: "halex_search_exercises",
    arguments: { athleteId: "ATH-001", query: "squat", limit: 5 },
  })) as { content: { text: string }[]; isError: boolean };
  const searchJson = JSON.parse(searchRes.content[0]!.text) as { alias: string; matches: { exerciseId: number; title: string; units: (string | null)[]; hasVideo?: boolean }[] };
  ok(
    !searchRes.isError && searchJson.alias === "Faucon" && searchJson.matches.length > 0 && searchJson.matches.every((m) => typeof m.exerciseId === "number" && m.units.length === 2),
    "bibliothèque : recherche « squat » → id + titre + unités (ATH-001)",
  );
  ok(searchJson.matches.every((m) => typeof m.hasVideo === "boolean"), "bibliothèque : chaque résultat porte `hasVideo` (vidéo de démo)");
  // La 1ʳᵉ version (avec vidéo) précède les versions sans : le squat brouillon
  // est marqué `video: true`.
  ok(searchJson.matches[0]!.hasVideo === true, "bibliothèque : la version avec vidéo est classée en premier");
  const sq = searchJson.matches.find((m) => /squat/i.test(m.title))!;
  const d2 = new Date(Date.now() - 4 * 86400000).toISOString().slice(0, 10);
  const liveCountTh = () =>
    clientS.callTool({ name: "halex_get_workouts", arguments: { athleteId: "ATH-001", source: "trainheroic", startDate: d2, endDate: d2 } })
      .then((r) => (JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as { workouts: unknown[] }).workouts.length);
  const structBase = await liveCountTh();
  const structRes = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-001",
      source: "trainheroic",
      name: "Squat structuré",
      date: d2,
      exercises: [
        { exerciseId: sq.exerciseId, sets: 5, reps: 5, weight: [100, 102.5, 105], weightUnit: "lb" },
        { exerciseId: sq.exerciseId, sets: 3, reps: 8, rpe: 8, superset: "Accessoires" },
        // Slot primaire TEMPS : `primary` + `primaryUnit` (exclusif avec `reps`).
        { exerciseId: sq.exerciseId, sets: 3, primary: 45, primaryUnit: "sec" },
      ],
      description: "Charge progressive sur les 3 premières séries.",
    },
  })) as { content: { text: string }[]; isError: boolean };
  const structJson = JSON.parse(structRes.content[0]!.text) as { results: { ok: boolean }[] };
  ok(!structRes.isError && structJson.results.length === 1 && structJson.results.every((r) => r.ok), "structurée TH : plan (agent) écrit dans la fausse API");
  ok((await liveCountTh()) === structBase + 1, "structurée TH : la séance se lit EN DIRECT (LIVE)");
  // Nolio : la référence CROISÉE est REFUSÉE — un `exerciseId` TrainHeroic ne
  // vaut rien sur Nolio (il faut le `nolioExerciseId` exf_… de SA bibliothèque).
  const structNolio = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "X struct", date: d2, sportName: "Force", exercises: [{ exerciseId: sq.exerciseId, sets: 1, reps: 1 }] },
  })) as { content: { text: string }[]; isError: boolean };
  const structNolioJson = JSON.parse(structNolio.content[0]!.text) as { results: { ok: boolean; message: string }[] };
  ok(
    !structNolio.isError && structNolioJson.results.length === 2 && structNolioJson.results.every((r) => !r.ok && /nolioExerciseId/.test(r.message)),
    "Nolio : la référence croisée (exerciseId TH) est REFUSÉE — il faut le nolioExerciseId",
  );
  // TEXTE sans sportName : Nolio refusé, TH accepte (bloc texte sans sport).
  const noSport = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "all", name: "Sans sport", date: d2 },
  })) as { content: { text: string }[]; isError: boolean };
  const noSportJson = JSON.parse(noSport.content[0]!.text) as { results: { source: string; ok: boolean; message: string }[] };
  ok(
    noSportJson.results.length === 3 &&
      noSportJson.results.filter((r) => r.source === "nolio").every((r) => !r.ok && /sportName/.test(r.message)) &&
      noSportJson.results.filter((r) => r.source === "trainheroic").every((r) => r.ok),
    "TEXTE sans sportName : Nolio refusé, TH accepté (bloc texte sans sport)",
  );
  await clientS.close();
}

// 4f-bis. DRY-RUN (valide SANS rien écrire) — symétrique Nolio/TH — clé A.
{
  const clientD = new Client({ name: "e2e-dryrun", version: "0" });
  await clientD.connect(mcpTransport(base, keyA));
  const d = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const liveCount = (source: string) =>
    clientD.callTool({ name: "halex_get_workouts", arguments: { athleteId: "ATH-001", source, startDate: d, endDate: d } })
      .then((r) => (JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as { workouts: unknown[] }).workouts.length);
  const nBase = await liveCount("nolio");
  const thBase = await liveCount("trainheroic");
  // Nolio TEXTE : dry-run valide le corps SANS rien écrire.
  const nDry = (await clientD.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "Sortie dry", date: d, sportName: "Course", distanceKm: 8, rpe: 5, dryRun: true },
  })) as { content: { text: string }[]; isError: boolean };
  const nDryJson = JSON.parse(nDry.content[0]!.text) as { results: { ok: boolean; dryRun?: boolean; preview?: string }[] };
  ok(
    !nDry.isError && nDryJson.results.length === 2 && nDryJson.results.every((r) => r.ok && r.dryRun === true && typeof r.preview === "string" && r.preview.length > 0),
    "dry-run Nolio TEXTE : validé (dryRun: true) + preview, 2 comptes",
  );
  ok((await liveCount("nolio")) === nBase, "dry-run Nolio : RIENT n'est écrit (compteur inchangé)");
  // TH STRUCTURÉE : dry-run valide les unités SANS rien écrire.
  const thDry = (await clientD.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-001",
      source: "trainheroic",
      name: "Squat dry",
      date: d,
      exercises: [{ exerciseId: 1, sets: 5, reps: 5, weight: [100, 102.5, 105], weightUnit: "lb" }],
      dryRun: true,
    },
  })) as { content: { text: string }[]; isError: boolean };
  const thDryJson = JSON.parse(thDry.content[0]!.text) as { results: { ok: boolean; dryRun?: boolean; preview?: string }[] };
  ok(
    !thDry.isError && thDryJson.results.length === 1 && thDryJson.results.every((r) => r.ok && r.dryRun === true && typeof r.preview === "string" && r.preview.length > 0),
    "dry-run TH STRUCTURÉE : validée (dryRun: true) + preview, 1 compte",
  );
  ok((await liveCount("trainheroic")) === thBase, "dry-run TH STRUCTURÉE : RIENT n'est écrit (compteur inchangé)");
  // TH TEXTE : dry-run (rien à valider) SANS rien écrire.
  const thTextDry = (await clientD.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "trainheroic", name: "Sortie dry TH", date: d, dryRun: true },
  })) as { content: { text: string }[]; isError: boolean };
  const thTextDryJson = JSON.parse(thTextDry.content[0]!.text) as { results: { ok: boolean; dryRun?: boolean; preview?: string }[] };
  ok(
    !thTextDry.isError && thTextDryJson.results.length === 1 && thTextDryJson.results.every((r) => r.ok && r.dryRun === true && typeof r.preview === "string"),
    "dry-run TH TEXTE : validé (dryRun: true) + preview",
  );
  ok((await liveCount("trainheroic")) === thBase, "dry-run TH TEXTE : RIENT n'est écrit (compteur inchangé)");
  await clientD.close();
}

// 4f-ter. STRUCTURÉE NOLIO (bibliothèque exf_… + écriture) — clé A.
{
  const clientN = new Client({ name: "e2e-nolio-struct", version: "0" });
  await clientN.connect(mcpTransport(base, keyA));
  const d = new Date(Date.now() - 6 * 86400000).toISOString().slice(0, 10);
  const liveCount = () =>
    clientN.callTool({ name: "halex_get_workouts", arguments: { athleteId: "ATH-001", source: "nolio", startDate: d, endDate: d } })
      .then((r) => (JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as { workouts: unknown[] }).workouts.length);
  // Recherche : la bibliothèque Nolio (catalogue exf_…) — nom uniquement.
  const searchRes = (await clientN.callTool({
    name: "halex_search_exercises",
    arguments: { athleteId: "ATH-001", source: "nolio", query: "squat", limit: 5 },
  })) as { content: { text: string }[]; isError: boolean };
  const searchJson = JSON.parse(searchRes.content[0]!.text) as { alias: string; matches: { nolioExerciseId?: string; title: string }[] };
  ok(
    !searchRes.isError && searchJson.alias === "Faucon" && searchJson.matches.length > 0 &&
      searchJson.matches.every((m) => typeof m.nolioExerciseId === "string" && m.nolioExerciseId.startsWith("exf_")),
    "Nolio bibliothèque : recherche « squat » → ids exf_… (ATH-001)",
  );
  const sq = searchJson.matches.find((m) => /squat/i.test(m.title))!;
  const nBase = await liveCount();
  // Écriture STRUCTURÉE : référence exf_… + sportName → la séance se lit LIVE.
  const structRes = (await clientN.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-001", source: "nolio", name: "Squat struct Nolio", date: d, sportName: "Force",
      exercises: [{ nolioExerciseId: sq.nolioExerciseId, sets: 3, reps: 8, weight: 60, weightUnit: "kg" }],
    },
  })) as { content: { text: string }[]; isError: boolean };
  const structJson = JSON.parse(structRes.content[0]!.text) as { results: { ok: boolean }[] };
  ok(!structRes.isError && structJson.results.length === 2 && structJson.results.every((r) => r.ok), "Nolio structurée : plan (agent) écrit dans la fausse API (2 comptes)");
  ok((await liveCount()) === nBase + 2, "Nolio structurée : les 2 séances se lisent EN DIRECT (LIVE)");
  // DRY-RUN : valide SANS rien écrire (compteur inchangé) + preview.
  const dryRes = (await clientN.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-001", source: "nolio", name: "Squat dry Nolio", date: d, sportName: "Force",
      exercises: [{ nolioExerciseId: sq.nolioExerciseId, sets: 3, reps: 8 }], dryRun: true,
    },
  })) as { content: { text: string }[]; isError: boolean };
  const dryJson = JSON.parse(dryRes.content[0]!.text) as { results: { ok: boolean; dryRun?: boolean; preview?: string }[] };
  ok(
    !dryRes.isError && dryJson.results.length === 2 && dryJson.results.every((r) => r.ok && r.dryRun === true && typeof r.preview === "string" && r.preview.length > 0),
    "dry-run Nolio STRUCTURÉE : validée (dryRun: true) + preview, 2 comptes",
  );
  ok((await liveCount()) === nBase + 2, "dry-run Nolio STRUCTURÉE : RIENT n'est écrit (compteur inchangé)");
  // CATALOGUE : un exf_… inconnu est REFUSÉ (rien d'écrit).
  const badRes = (await clientN.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-001", source: "nolio", name: "Squat bad Nolio", date: d, sportName: "Force",
      exercises: [{ nolioExerciseId: "exf_inconnu", sets: 1, reps: 1 }],
    },
  })) as { content: { text: string }[]; isError: boolean };
  const badJson = JSON.parse(badRes.content[0]!.text) as { results: { ok: boolean; message: string }[] };
  ok(
    !badRes.isError && badJson.results.length === 2 && badJson.results.every((r) => !r.ok && /inconnu du catalogue/.test(r.message)),
    "Nolio : un exf_… inconnu du catalogue est REFUSÉ (rien d'écrit)",
  );
  ok((await liveCount()) === nBase + 2, "Nolio : l'échec de catalogue n'écrit rien (compteur inchangé)");
  await clientN.close();
}

// 4g. HISTORIQUE TrainHeroic (lecture LIVE, au-delà de 90 j) — clé A.
{
  const clientH = new Client({ name: "e2e-history", version: "0" });
  await clientH.connect(mcpTransport(base, keyA));
  ok((await clientH.listTools()).tools.some((t) => t.name === "halex_get_training_history"), "outil halex_get_training_history présent");

  // (Les SÉANCES ne sont plus un kind d'historique : `halex_get_workouts`
  //  les lit en direct — couvert en 4b/4e/4f/4h.)

  // exercise : l'historique d'UN exercice (titre + occurrences séries/charges).
  const eRes = (await clientH.callTool({
    name: "halex_get_training_history",
    arguments: { athleteId: "ATH-001", source: "trainheroic", kind: "exercise", exerciseId: 1 },
  })) as { content: { text: string }[]; isError: boolean };
  const eJson = JSON.parse(eRes.content[0]!.text) as {
    exercise: { id: number; title: string; sessions: { date: string; sets: unknown[] }[]; personalRecords: unknown[] };
  };
  ok(
    !eRes.isError && eJson.exercise.title === "Barbell Back Squat" && eJson.exercise.sessions.length === 2 &&
      eJson.exercise.sessions.every((s) => typeof s.date === "string" && Array.isArray(s.sets)),
    "historique exercise : titre + 2 occurrences (séries/charges)",
  );

  // records : working max + PR / 1RM (jamais de nom réel).
  const rRes = (await clientH.callTool({
    name: "halex_get_training_history",
    arguments: { athleteId: "ATH-001", source: "trainheroic", kind: "records" },
  })) as { content: { text: string }[]; isError: boolean };
  const rJson = JSON.parse(rRes.content[0]!.text) as {
    records: { workingMaxes: { title: string; value: number; unit: string }[]; mainLiftPRs: { title: string; weight: number; reps: number }[] };
  };
  ok(
    !rRes.isError && rJson.records.workingMaxes.length === 1 && rJson.records.workingMaxes[0]!.value === 200 &&
      rJson.records.mainLiftPRs.length === 1 && rJson.records.mainLiftPRs[0]!.title === "Squat",
    "historique records : working max + PR / 1RM",
  );
  ok(!/Prénom/.test(rRes.content[0]!.text), "historique records : pas de nom réel");

  // analytics : rapport PAR ATHLÈTE (readiness).
  const aRes = (await clientH.callTool({
    name: "halex_get_training_history",
    arguments: { athleteId: "ATH-001", source: "trainheroic", kind: "analytics", metric: "readiness-athlete" },
  })) as { content: { text: string }[]; isError: boolean };
  const aJson = JSON.parse(aRes.content[0]!.text) as { analytics: { metric: string; data: unknown[] } };
  ok(
    !aRes.isError && aJson.analytics.metric === "readiness-athlete" && Array.isArray(aJson.analytics.data) && aJson.analytics.data.length === 2,
    "historique analytics : rapport readiness (2 jours)",
  );
  // Les colonnes d'identité du rapport brut (User Id, First/Last Name) sont
  // RETIRÉES avant Zone 2 — le scope athlète est déjà imposé par le
  // connecteur ; l'épureur final reste en filet.
  ok(!/user_id|name_first|name_last|Prénom|Démo/.test(aRes.content[0]!.text), "historique analytics : colonnes d'identité retirées (User Id, prénoms/noms)");

  // Nolio : REFUSÉ (pas de lecture d'historique — même avec un kind valide).
  const nRes = (await clientH.callTool({
    name: "halex_get_training_history",
    arguments: { athleteId: "ATH-001", source: "nolio", kind: "records" },
  })) as { content: { text: string }[]; isError: boolean };
  const nJson = JSON.parse(nRes.content[0]!.text) as { note?: string };
  ok(/sans historique/i.test(nJson.note ?? ""), "historique Nolio : refusé (pas de lecture d'historique)");
  await clientH.close();
}

// 4h. SÉANCES PLANIFIÉES (le « futur ») — Nolio ET TrainHeroic (clé A).
{
  const clientP = new Client({ name: "e2e-planned", version: "0" });
  await clientP.connect(mcpTransport(base, keyA));
  const future = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);

  // Planifier une séance à DATE FUTURE sur Nolio (TEXTE) et TrainHeroic.
  const planNolio = (await clientP.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "Sortie future Nolio", date: future, sportName: "Course", distanceKm: 10 },
  })) as { content: { text: string }[]; isError: boolean };
  const planNolioJson = JSON.parse(planNolio.content[0]!.text) as { results: { ok: boolean }[] };
  ok(!planNolio.isError && planNolioJson.results.length === 2 && planNolioJson.results.every((r) => r.ok), "futur : plan Nolio (date future) écrit (2 comptes Nolio)");

  const planTh = (await clientP.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "trainheroic", name: "Squat future TH", date: future, durationMin: 45 },
  })) as { content: { text: string }[]; isError: boolean };
  const planThJson = JSON.parse(planTh.content[0]!.text) as { results: { ok: boolean }[] };
  ok(!planTh.isError && planThJson.results.length === 1 && planThJson.results.every((r) => r.ok), "futur : plan TH (date future) écrit");

  // Lecture LIVE : la plage FUTURE renvoie les séances planifiées
  // (`planned: true`) — AUCUNE synchro préalable (la fausse API tient les
  // écritures ; 2 comptes Nolio + 1 compte TH = 3 séances).
  const fut = (await clientP.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: "ATH-001", source: "all", startDate: future, endDate: future },
  })) as { content: { text: string }[]; isError: boolean };
  const futJson = JSON.parse(fut.content[0]!.text) as { workouts: { source: string; planned: boolean }[] };
  // Minimums par source (le passthrough 4d a aussi pu planifier une date
  // « future » — la donnée extra est légitime, l'essentiel : les plans
  // Nolio (2) + TH (1) sont VISIBLES EN DIRECT et `planned: true`).
  const nCount = futJson.workouts.filter((w) => w.source === "nolio").length;
  const thCount = futJson.workouts.filter((w) => w.source === "trainheroic").length;
  ok(
    !fut.isError && nCount >= 2 && thCount >= 1 &&
      futJson.workouts.every((w) => w.planned === true),
    "futur : Nolio + TH — les séances planifiées sont visibles EN DIRECT (planned=true)",
  );

  // Un range PASSÉ ne contient PAS les séances planifiées.
  const past = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
  const pastRes = (await clientP.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: "ATH-001", source: "all", startDate: past, endDate: past },
  })) as { content: { text: string }[]; isError: boolean };
  const pastJson = JSON.parse(pastRes.content[0]!.text) as { workouts: { planned: boolean }[] };
  ok(!pastRes.isError && pastJson.workouts.every((w) => w.planned === false), "passé : les séances sont planned=false (pas de fuite du futur)");

  await clientP.close();
}

// 4i. GARMIN (clé A) : LECTURE SEULE, 1 clé = 1 compte, GPS/PII jamais.
{
  const clientG = new Client({ name: "e2e-garmin", version: "0" });
  await clientG.connect(mcpTransport(base, keyA));
  const g30 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const gToday = new Date().toISOString().slice(0, 10);
  const gRes = (await clientG.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: "ATH-002", source: "garmin", startDate: g30, endDate: gToday },
  })) as { content: { text: string }[] };
  const gJson = JSON.parse(gRes.content[0]!.text) as { workouts: { source: string }[] };
  ok(
    gJson.workouts.length > 0 &&
      gJson.workouts.every((w) => w.source === "garmin") &&
      !/latitude|longitude/i.test(gRes.content[0]!.text),
    "Garmin : lectures LIVE (1 clé = 1 compte) + zéro GPS dans le payload",
  );
  const mRes = (await clientG.callTool({
    name: "halex_get_metrics",
    arguments: { athleteId: "ATH-002", source: "garmin", days: 14 },
  })) as { content: { text: string }[] };
  const mJson = JSON.parse(mRes.content[0]!.text) as { metrics: { values: Record<string, unknown> }[] };
  const gKeys = new Set(mJson.metrics.flatMap((m) => Object.keys(m.values)));
  ok(
    mJson.metrics.length > 0 &&
      gKeys.has("steps") && gKeys.has("calories") && gKeys.has("stress") &&
      ![...gKeys].some((k) => ["hrv_rmssd", "resting_hr", "sleep", "body_battery", "body_weight"].includes(k)),
    "Garmin : métriques standard exposées (pas/calories/stress), sensibles masquées par défaut",
  );
  // Écriture REFUSÉE : le MODE CLÉ API est lecture seule (pas d'écriture).
  // (Le mode SSO — e-mail + mot de passe — porte l'écriture : voir §4j.)
  const pRes = (await clientG.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-002", source: "garmin", name: "X", date: gToday, sportName: "Course" },
  })) as { content: { text: string }[]; isError: boolean };
  const pJson = JSON.parse(pRes.content[0]!.text) as { results: { source: string; ok: boolean; message: string }[] };
  ok(
    !pRes.isError && pJson.results.length === 1 &&
      pJson.results.every((r) => r.source === "garmin" && r.ok === false) &&
      /lecture seule/i.test(JSON.stringify(pJson.results)),
    "Garmin (clé API) : planification REFUSÉE (mode clé = lecture seule — refus explicite)",
  );
  // Passthrough `self` REFUSÉ : le compte Garmin est rattaché par athlète
  // (jamais de « compte propre ») — il faut nommer l'ATH-XXX.
  const ptRes = (await clientG.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", method: "GET", path: "/me/" },
  })) as { content: { text: string }[]; isError: boolean };
  ok(ptRes.isError && /rattaché par athlète/i.test(ptRes.content[0]!.text), "Garmin : passthrough `self` REFUSÉ (compte rattaché par athlète — nommez l'ATH-XXX)");
  // Historique REFUSÉ (pas de history sur la source).
  const hRes = (await clientG.callTool({
    name: "halex_get_training_history",
    arguments: { athleteId: "ATH-002", source: "garmin", kind: "records" },
  })) as { content: { text: string }[] };
  const hJson = JSON.parse(hRes.content[0]!.text) as { note?: string };
  ok(/sans historique/i.test(hJson.note ?? ""), "Garmin : historique REFUSÉ (pas de lecture d'historique)");
  await clientG.close();
}

// 4j. GARMIN SSO (clé A) : mode par ATHLÈTE (e-mail + mot de passe, lecture +
//     écriture) — le compte tenu est CELUI du login, rattaché à la fiche.
{
  const clientS = new Client({ name: "e2e-sso", version: "0" });
  await clientS.connect(mcpTransport(base, keyA));
  const sso30 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const ssoToday = new Date().toISOString().slice(0, 10);

  // 1. Connexion SSO (brouillon) : la « vérif. » = le login aboutit (pas de
  //    SSO réel) — 1 compte = le compte du login.
  const ssoConn = (await api.post("/api/v1/connections", {
    source: "garmin",
    label: "Garmin SSO E2E",
    credentials: { username: "mock@garmin.com", password: "pw-ss0", base_url: "mock://garmin" },
  }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number } };
  ok(ssoConn.check?.ok === true && ssoConn.check.accounts === 1, "Garmin SSO : connexion créée, vérif. auto (1 compte = le compte du login)");
  const ssoAccounts = (await api.get(`/api/v1/connections/${ssoConn.id}/accounts`, coachACookie)).body as { id: string; label: string }[];
  ok(ssoAccounts.length === 1 && /SSO/i.test(ssoAccounts[0]!.label), "Garmin SSO : 1 compte découvert (libellé « SSO »)");

  // 2. 1 mode par athlète : ATH-002 a DÉJÀ un lien Garmin (clé API) → 409.
  const dup = await api.post(`/api/v1/athletes/${ath2.id}/links`, { source: "garmin", platform_account_id: ssoAccounts[0]!.id }, coachACookie);
  ok(dup.status === 409 && /un seul mode par athlète/i.test(JSON.stringify(dup.body)), "Garmin SSO : 2ᵉ liaison Garmin sur la même fiche REFUSÉE (409 — 1 mode par athlète)");

  // 3. Fiche ATH-003 + liaison du compte SSO.
  const ath3 = (await api.post("/api/v1/athletes", { real_name: "Troisième Personne", alias: "Chouette" }, coachACookie)).body as { id: string; opaqueCode: string };
  ok(ath3.opaqueCode === "ATH-003", "Garmin SSO : fiche ATH-003 générée");
  await api.post(`/api/v1/athletes/${ath3.id}/links`, { source: "garmin", platform_account_id: ssoAccounts[0]!.id }, coachACookie);

  // 4. ÉCRITURE par le chemin opaque standard : ATH-XXX → connexion SSO.
  const planRes = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-003", source: "garmin", name: "Sortie 10 km SSO", date: ssoToday, sportName: "Course", distanceKm: 10 },
  })) as { content: { text: string }[]; isError: boolean };
  const planJson = JSON.parse(planRes.content[0]!.text) as { alias: string; results: { source: string; ok: boolean; message: string }[] };
  ok(!planRes.isError && planJson.alias === "Chouette" && planJson.results.length === 1 && planJson.results.every((r) => r.source === "garmin" && r.ok === true), "Garmin SSO : séance planifiée via ATH-003 (chemin opaque standard)");
  ok(/planifiée sur le compte Garmin \(SSO\)/.test(planJson.results[0]!.message), "Garmin SSO : confirmation du compte rattaché (pas de « compte propre »)");
  ok(!/mock@garmin|pw-ss0|Troisième Personne/.test(planRes.content[0]!.text), "Garmin SSO : aucune PII ni credential dans le résultat");

  // 5. La séance se lit LIVE (état partagé du brouillon).
  const wRes = (await clientS.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: "ATH-003", source: "garmin", startDate: sso30, endDate: ssoToday },
  })) as { content: { text: string }[] };
  const wJson = JSON.parse(wRes.content[0]!.text) as { workouts: { source: string; title: string; planned: boolean }[] };
  ok(wJson.workouts.some((w) => w.source === "garmin" && w.title === "Sortie 10 km SSO"), "Garmin SSO : la séance planifiée est lue LIVE sur la fiche");
  ok(wJson.workouts.some((w) => w.title === "Sortie 10 km SSO" && w.planned === true), "Garmin SSO : la séance porte `planned` (date ≥ aujourd'hui)");

  // 4quater. ÉCRITURE STRUCTURÉE (force) — le catalogue EMBARQUÉ (garminExercise).
  const gLiveCount = () =>
    clientS.callTool({ name: "halex_get_workouts", arguments: { athleteId: "ATH-003", source: "garmin", startDate: sso30, endDate: ssoToday } })
      .then((r) => (JSON.parse((r as { content: { text: string }[] }).content[0]!.text) as { workouts: unknown[] }).workouts.length);
  const gStructBase = await gLiveCount();
  // Recherche : le catalogue EMBARQUÉ (nom / groupe musculaire → category + exerciseName).
  const gSearchRes = (await clientS.callTool({
    name: "halex_search_exercises",
    arguments: { athleteId: "ATH-003", source: "garmin", query: "squat", limit: 5 },
  })) as { content: { text: string }[]; isError: boolean };
  const gSearchJson = JSON.parse(gSearchRes.content[0]!.text) as { alias: string; matches: { garminExercise?: { category: string; exerciseName: string }; title: string }[] };
  ok(
    !gSearchRes.isError && gSearchJson.alias === "Chouette" && gSearchJson.matches.length > 0 &&
      gSearchJson.matches.every((m) => m.garminExercise && typeof m.garminExercise.category === "string" && typeof m.garminExercise.exerciseName === "string"),
    "Garmin bibliothèque : recherche « squat » → { category, exerciseName } (catalogue embarqué)",
  );
  const gSq = gSearchJson.matches[0]!;
  // Écriture STRUCTURÉE : référence du catalogue → la séance se lit LIVE.
  const gStructRes = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-003", source: "garmin", name: "Force struct Garmin", date: ssoToday,
      exercises: [{ garminExercise: gSq.garminExercise, sets: 3, reps: 8, weight: 60, weightUnit: "kg" }],
    },
  })) as { content: { text: string }[]; isError: boolean };
  const gStructJson = JSON.parse(gStructRes.content[0]!.text) as { results: { ok: boolean }[] };
  ok(!gStructRes.isError && gStructJson.results.length === 1 && gStructJson.results.every((r) => r.ok), "Garmin SSO structurée : plan (agent) écrit (1 compte SSO)");
  ok((await gLiveCount()) === gStructBase + 1, "Garmin SSO structurée : la séance se lit EN DIRECT (LIVE)");
  // DRY-RUN : valide SANS rien écrire (preview + advisories).
  const gDryRes = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-003", source: "garmin", name: "Force dry Garmin", date: ssoToday,
      exercises: [{ garminExercise: gSq.garminExercise, sets: 3, reps: 8 }], dryRun: true,
    },
  })) as { content: { text: string }[]; isError: boolean };
  const gDryJson = JSON.parse(gDryRes.content[0]!.text) as { results: { ok: boolean; dryRun?: boolean; preview?: string; advisories?: { notes: string[]; warnings: string[] } }[] };
  ok(
    !gDryRes.isError && gDryJson.results.length === 1 && gDryJson.results.every((r) => r.ok && r.dryRun === true && typeof r.preview === "string" && r.preview.length > 0 && Array.isArray(r.advisories?.notes)),
    "dry-run Garmin STRUCTURÉE : validée (dryRun: true) + preview + advisories",
  );
  ok((await gLiveCount()) === gStructBase + 1, "dry-run Garmin STRUCTURÉE : RIENT n'est écrit (compteur inchangé)");
  // CATALOGUE : une clé inconnue est REFUSÉE (rien d'écrit).
  const gBadRes = (await clientS.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-003", source: "garmin", name: "Force bad Garmin", date: ssoToday,
      exercises: [{ garminExercise: { category: "FAUX", exerciseName: "INO" }, sets: 1, reps: 1 }],
    },
  })) as { content: { text: string }[]; isError: boolean };
  const gBadJson = JSON.parse(gBadRes.content[0]!.text) as { results: { ok: boolean; message: string }[] };
  ok(
    !gBadRes.isError && gBadJson.results.length === 1 && gBadJson.results.every((r) => !r.ok && /inconnu du catalogue/.test(r.message)),
    "Garmin : une clé inconnue du catalogue embarqué est REFUSÉE (rien d'écrit)",
  );
  ok((await gLiveCount()) === gStructBase + 1, "Garmin : l'échec de catalogue n'écrit rien (compteur inchangé)");

  // 5bis. MÉTRIQUES SSO : parité LECTURE avec le mode clé — le Bearer SSO lit
  //   les mêmes services ; les champs standard (pas/calories/stress) remontent,
  //   les sensibles (HRV/FC repos/sommeil/Body Battery/poids) restent MASQUÉS
  //   par défaut (gouvernance Loi 25 inchangée).
  const ssoMRes = (await clientS.callTool({
    name: "halex_get_metrics",
    arguments: { athleteId: "ATH-003", source: "garmin", days: 14 },
  })) as { content: { text: string }[] };
  const ssoMJson = JSON.parse(ssoMRes.content[0]!.text) as { metrics: { values: Record<string, unknown> }[] };
  const ssoKeys = new Set(ssoMJson.metrics.flatMap((m) => Object.keys(m.values)));
  ok(
    ssoMJson.metrics.length > 0 &&
      ssoKeys.has("steps") && ssoKeys.has("calories") && ssoKeys.has("stress") &&
      ![...ssoKeys].some((k) => ["hrv_rmssd", "resting_hr", "sleep", "body_battery", "body_weight"].includes(k)),
    "Garmin SSO : métriques lues (parité lecture) — standard exposées, sensibles masquées par défaut",
  );

  // 6. PASSTHROUGH par ATH-XXX (le compte rattaché) — jamais `self`.
  const ptRes = (await clientS.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", athleteId: "ATH-003", method: "GET", path: "/workout-service/workouts?start=0&limit=100" },
  })) as { content: { text: string }[]; isError: boolean };
  const ptJson = JSON.parse(ptRes.content[0]!.text) as { target: string; status: number; data: Record<string, unknown>[] };
  ok(!ptRes.isError && ptJson.target === "ATH-003" && ptJson.status === 200 && Array.isArray(ptJson.data) && ptJson.data.length > 0, "Garmin SSO : passthrough via ATH-003 (200, liste de workouts)");
  // La fuite « author » (rapport Claude) : le bloc `author` (nom réel, PK,
  // images de profil) et l'`ownerId` sont masqués EN ENTIER avant Zone 2.
  const ptRow = ptJson.data[0]!;
  ok(ptRow.author === "[masqué]" && ptRow.ownerId === "[masqué]", "Garmin SSO : passthrough — le profil `author` (nom réel, PK) et `ownerId` sont masqués avant Zone 2");
  ok(!JSON.stringify(ptJson.data).includes("Prénom Démo"), "Garmin SSO : passthrough — aucun nom réel dans la liste épurée");
  // L'ÉCRITURE brute du rapport : POST /workout-service/workout — le MÊME
  // `author` traverse, et est masqué de la même façon.
  const ptPostRes = (await clientS.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", athleteId: "ATH-003", method: "POST", path: "/workout-service/workout", body: { workoutName: "Vélo passthrough", workoutSegments: [] } },
  })) as { content: { text: string }[]; isError: boolean };
  const ptPostJson = JSON.parse(ptPostRes.content[0]!.text) as { status: number; data: Record<string, unknown> };
  ok(!ptPostRes.isError && ptPostJson.status === 200 && ptPostJson.data.author === "[masqué]", "Garmin SSO : passthrough POST /workout-service/workout — `author` masqué (le cas rapporté)");

  // 6bis. Deuxième vague (cas rapportés) : les endpoints de profil/dispositif
  //   (100 % PII/identifiants) sont BLOQUÉS PAR DÉFAUT — la réponse entière
  //   est masquée ; les clés PII des activités sont masquées par clé.
  const spRes = (await clientS.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", athleteId: "ATH-003", method: "GET", path: "/userprofile-service/socialProfile" },
  })) as { content: { text: string }[]; isError: boolean };
  const spJson = JSON.parse(spRes.content[0]!.text) as { status: number; data: { note: string; data: string } };
  ok(!spRes.isError && spJson.status === 200 && spJson.data.data === "[masqué]", "Garmin SSO : socialProfile — réponse BLOQUÉE PAR DÉFAUT (endpoint 100 % PII)");
  ok(/bloquée par défaut/.test(spJson.data.note), "Garmin SSO : socialProfile — la note lisible l'explique");
  const devRes = (await clientS.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", athleteId: "ATH-003", method: "GET", path: "/device-service/deviceregistration/devices" },
  })) as { content: { text: string }[]; isError: boolean };
  const devJson = JSON.parse(devRes.content[0]!.text) as { data: { data: string } };
  ok(!devRes.isError && devJson.data.data === "[masqué]", "Garmin SSO : enregistrement des dispositifs — BLOQUÉ PAR DÉFAUT (séries, deviceId, registrationId)");
  const actsRes = (await clientS.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", athleteId: "ATH-003", method: "GET", path: "/activitylist-service/social/activitylist/activities?start=0&limit=5" },
  })) as { content: { text: string }[]; isError: boolean };
  const actsJson = JSON.parse(actsRes.content[0]!.text) as { status: number; data: { ownerFullName: string; profileImgNameSmall: string }[] };
  ok(
    !actsRes.isError && actsJson.data.length === 1 &&
      actsJson.data[0]!.ownerFullName === "[masqué]" && actsJson.data[0]!.profileImgNameSmall === "[masqué]",
    "Garmin SSO : activités — `ownerFullName` + photos de profil masqués par clé",
  );
  const actRes = (await clientS.callTool({
    name: "halex_platform_call",
    arguments: { source: "garmin", athleteId: "ATH-003", method: "GET", path: "/activity-service/activity/1001" },
  })) as { content: { text: string }[]; isError: boolean };
  const actJson = JSON.parse(actRes.content[0]!.text) as { status: number; data: { fullname: string; userProfileId: string; sensorSerialNumber: string } };
  ok(
    !actRes.isError && actJson.data.fullname === "[masqué]" && actJson.data.userProfileId === "[masqué]" &&
      actJson.data.sensorSerialNumber === "[masqué]",
    "Garmin SSO : activity/{id} — nom complet, id du profil, N° de série capteur masqués",
  );

  await clientS.close();

  // 7. Nettoyage (les compteurs §5d/§5f restent intacts) : fiche + connexion.
  //    La connexion SSO est LIÉE à ATH-003 : sa suppression cascade sur le
  //    compte + la liaison (plus de Garmin sur la fiche) — le « Supprimer »
  //    de la fiche (pas de « Délier » pour Garmin).
  const delSsoConn = await api.del(`/api/v1/connections/${ssoConn.id}`, coachACookie);
  ok(delSsoConn.status === 200, "Garmin SSO : connexion supprimée (cascade sur le compte + la liaison)");
  const ath3Rows = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const ath3After = ath3Rows.find((a) => a.opaque_code === "ATH-003");
  ok(ath3After !== undefined && JSON.parse(ath3After.linked).length === 0, "Garmin SSO : plus de lien Garmin sur ATH-003 (cascade)");
  const delAth3 = await api.del(`/api/v1/athletes/${ath3.id}`, coachACookie);
  ok(delAth3.status === 200, "Garmin SSO : fiche ATH-003 supprimée (nettoyage)");
}

// 4m. QuickCoach (mock) — MCP : bibliothèque du COACH, plan STRUCTURÉ
//     (développé couché + dips en superset, comme le plan de test), lecture
//     LIVE des performances, métriques filtrées, passthrough REFUSÉ.
{
  const clientQ = new Client({ name: "e2e-quickcoach", version: "0" });
  await clientQ.connect(mcpTransport(base, keyA));
  const qcSearch = (await clientQ.callTool({
    name: "halex_search_exercises",
    arguments: { athleteId: "ATH-002", source: "quickcoach", query: "dips", limit: 5 },
  })) as { content: { text: string }[] };
  const qcSearchJson = JSON.parse(qcSearch.content[0]!.text) as { alias: string; matches: { title: string; quickcoachExerciseId?: string }[] };
  ok(
    qcSearchJson.matches.length === 1 && qcSearchJson.matches[0]!.title === "Dips" && typeof qcSearchJson.matches[0]!.quickcoachExerciseId === "string",
    "QuickCoach : la bibliothèque du coach répond (réf quickcoachExerciseId)",
  );
  const qcPlan = (await clientQ.callTool({
    name: "halex_plan_workout",
    arguments: {
      athleteId: "ATH-002", source: "quickcoach", name: "Force Pecs E2E", date: "2026-12-26",
      exercises: [
        { quickcoachExerciseId: qcSearchJson.matches[0]!.quickcoachExerciseId, sets: 3, reps: 8, superset: "S1" },
        { quickcoachExerciseId: "qcex_bench", sets: 4, reps: 5, superset: "S1" },
      ],
    },
  })) as { content: { text: string }[]; isError: boolean };
  const qcPlanJson = JSON.parse(qcPlan.content[0]!.text) as { alias: string; results: { source: string; ok: boolean }[] };
  ok(!qcPlan.isError && qcPlanJson.alias === "Buse" && qcPlanJson.results.length === 1 && qcPlanJson.results.every((r) => r.source === "quickcoach" && r.ok === true), "QuickCoach : plan STRUCTURÉ (dips+bench superset) écrit côté mock");
  ok(!/qcex_|client|Client QuickCoach/.test(qcPlan.content[0]!.text), "QuickCoach : aucun identifiant externe ni PII dans le résultat");
  const qcW = (await clientQ.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: "ATH-002", source: "quickcoach", startDate: "2026-12-01", endDate: "2026-12-31" },
  })) as { content: { text: string }[] };
  const qcWJson = JSON.parse(qcW.content[0]!.text) as { workouts: { title: string; source: string }[] };
  ok(qcWJson.workouts.some((w) => w.source === "quickcoach" && w.title === "Force Pecs E2E"), "QuickCoach : la séance planifiée est lue LIVE sur la fiche");
  const qcM = (await clientQ.callTool({
    name: "halex_get_metrics",
    arguments: { athleteId: "ATH-002", source: "quickcoach", days: 14 },
  })) as { content: { text: string }[] };
  const qcMJson = JSON.parse(qcM.content[0]!.text) as { metrics: { values: Record<string, unknown> }[] };
  const qcKeys = new Set(qcMJson.metrics.flatMap((m) => Object.keys(m.values)));
  ok(qcMJson.metrics.length > 0 && qcKeys.has("result") && qcKeys.has("weight"), "QuickCoach : métriques — result + weight exposés (clés du manifeste)");
  const qcPt = (await clientQ.callTool({
    name: "halex_platform_call",
    arguments: { source: "quickcoach", athleteId: "ATH-002", method: "GET", path: "/app/clients" },
  })) as { content: { text: string }[]; isError: boolean };
  ok(qcPt.isError === true && /Passthrough natif non implémenté/.test(qcPt.content[0]!.text), "QuickCoach : passthrough natif REFUSÉ (lecture seule DDP + ampt — pas d'API publique)");
  // LISTING DES PLANS (MCP, lecture) — les plans du client, avec le plan
  //     planifié tout à l'heure. Jamais d'id externe (planId = la cible de
  //     halex_delete_plan, title + le statut).
  const qcPlans = (await clientQ.callTool({
    name: "halex_list_plans",
    arguments: { athleteId: "ATH-002", source: "quickcoach" },
  })) as { content: { text: string }[] };
  const qcPlansJson = JSON.parse(qcPlans.content[0]!.text) as { alias: string; plans: { planId: string; title: string }[] };
  ok(qcPlansJson.alias === "Buse" && qcPlansJson.plans.some((p) => p.title === "Force Pecs E2E" && p.planId.length > 0), "QuickCoach plans (MCP) : le listing porte le plan (planId + titre)");
  // SUPPRESSION DE PLAN (MCP, écriture DESTRUCTIVE) — la validation par TITRE
  //     EXACT : un seul match exact, sinon RIEN n'est supprimé.
  const qcDel = (await clientQ.callTool({
    name: "halex_delete_plan",
    arguments: { athleteId: "ATH-002", source: "quickcoach", title: "Force Pecs E2E" },
  })) as { content: { text: string }[]; isError: boolean };
  const qcDelJson = JSON.parse(qcDel.content[0]!.text) as { ok: boolean; title: string };
  ok(!qcDel.isError && qcDelJson.ok === true && qcDelJson.title === "Force Pecs E2E", "QuickCoach suppression (MCP) : titre exact → le plan est supprimé");
  const qcPlans2 = (await clientQ.callTool({
    name: "halex_list_plans",
    arguments: { athleteId: "ATH-002", source: "quickcoach" },
  })) as { content: { text: string }[] };
  const qcPlans2Json = JSON.parse(qcPlans2.content[0]!.text) as { plans: { title: string }[] };
  ok(!qcPlans2Json.plans.some((p) => p.title === "Force Pecs E2E"), "QuickCoach suppression (MCP) : le plan a disparu du listing");
  const qcDelBad = (await clientQ.callTool({
    name: "halex_delete_plan",
    arguments: { athleteId: "ATH-002", source: "quickcoach", title: "Force Pecs E2E !" },
  })) as { content: { text: string }[]; isError: boolean };
  ok(qcDelBad.isError === true && /ne correspond pas à un seul plan/.test(qcDelBad.content[0]!.text), "QuickCoach suppression (MCP) : titre ≠ plan → refusé (rien n'est supprimé)");
  // PERFORMANCE PAR EXERCICE (MCP, lecture) — les logs de réponses du client
  //     pour l'exercice (gouverné par metrics.result / metrics.weight).
  const qcPerf = (await clientQ.callTool({
    name: "halex_get_exercise_performance",
    arguments: { athleteId: "ATH-002", source: "quickcoach", exerciseId: "qcex_bench" },
  })) as { content: { text: string }[] };
  const qcPerfJson = JSON.parse(qcPerf.content[0]!.text) as { logs: { date: string; result: string; weight: number | null }[] };
  ok(qcPerfJson.logs.length > 0 && qcPerfJson.logs.every((l) => l.date.length === 10 && l.result.length > 0), "QuickCoach performance par exercice (MCP) : les logs de réponses (date + result)");
  // RETOURS DU CLIENT (MCP, lecture — SENSIBLE, masqué par défaut Loi 25).
  const qcFb = (await clientQ.callTool({
    name: "halex_get_client_feedback",
    arguments: { athleteId: "ATH-002", source: "quickcoach" },
  })) as { content: { text: string }[] };
  const qcFbJson = JSON.parse(qcFb.content[0]!.text) as { feedback: unknown[]; maskedNote?: string };
  ok(qcFbJson.feedback.length === 0 && typeof qcFbJson.maskedNote === "string", "QuickCoach retours du client (MCP) : sensible → masqué par défaut (liste vide + note)");
  await clientQ.close();
}

// 4k. GARMIN SSO — LIEN TEMPORAIRE (mode « sans mot de passe ») : le coach
//     génère un code à usage unique, l'athlète l'ouvre SANS session et y
//     saisit SON e-mail + mot de passe Garmin ; HALex fait le flux SSO
//     d'office puis JETTE l'e-mail + le mdp (seul le refresh_token
//     persiste, chiffré AES-256-GCM). Le code n'est JAMAIS stocké en clair
//     (SHA-256) ; usage unique, TTL 30 min, 3 tentatives.
{
  // 1. Fiche ATH-004 (sans lien Garmin).
  const ath4 = (await api.post("/api/v1/athletes", { real_name: "Quatrième Personne", alias: "Lapin" }, coachACookie)).body as { id: string; opaqueCode: string };
  ok(ath4.opaqueCode.startsWith("ATH-"), `lien temp. : fiche ${ath4.opaqueCode} générée`);

  // 2. Coach génère le lien temporaire (code + CHEMIN de la page publique —
  //    l'UI le résout contre l'URL de la page, préfixe /halex inclus si
  //    derrière Caddy, cf. src/web/ui/src/api.ts).
  const inv = (await api.post(`/api/v1/athletes/${ath4.id}/garmin-invite`, {}, coachACookie)).body as { code: string; url: string };
  ok(typeof inv.code === "string" && inv.code.length > 10, "lien temp. : code à usage unique généré");
  ok(inv.url.startsWith("/garmin-link/") && inv.url.includes(inv.code), "lien temp. : chemin /garmin-link/<code> renvoyé (résolu par l'UI)");

  // 3. L'athlète OUVRE le lien SANS session : la page montre le pseudo
  //    ATH-XXX (jamais le nom réel).
  // Langue auto = l'en-tête Accept-Language (règle identique à l'UI coach :
  // préfixe fr → français, sinon anglais) + option de langue sur la page.
  const page = await fetch(base + "/garmin-link/" + inv.code, { headers: { "accept-language": "fr-CA,fr;q=0.9,en;q=0.8" } });
  const html = await page.text();
  ok(page.status === 200 && /Lapin/.test(html) && /E-mail Garmin/.test(html), "lien temp. : page publique FR (sans session) — le pseudo, jamais le nom réel");
  ok(!/Quatrième Personne/.test(html), "lien temp. : le nom réel n'apparaît PAS sur la page publique");
  const pageEn = await fetch(base + "/garmin-link/" + inv.code, { headers: { "accept-language": "en-US,en;q=0.9" } });
  const htmlEn = await pageEn.text();
  ok(/Garmin e-mail/.test(htmlEn) && /Connect my Garmin account/.test(htmlEn), "lien temp. : page publique EN (langue auto = le navigateur)");

  // 4. L'athlète saisit SON e-mail + mdp (brouillon : mock/mock).
  const connect = await api.post("/garmin-link/" + inv.code, { username: "mock", password: "mock" });
  ok(connect.status === 200 && connect.body.ok === true, "lien temp. : connexion d'office aboutie (SSO + DI)");

  // 5. RETENTION « sans mot de passe » : seul le refresh_token persiste —
  //    l'e-mail + le mdp sont JETÉS (jamais écrits).
  const connRow = ctx.db.raw
    .prepare(
      `SELECT pc.credentials_ciphertext, pc.id AS conn_id
       FROM platform_connections pc
       JOIN platform_accounts pa ON pa.connection_id = pc.id
       JOIN athlete_links l ON l.platform_account_id = pa.id
       WHERE l.athlete_id = ? AND l.source = 'garmin'`,
    )
    .get(ath4.id) as { credentials_ciphertext: string; conn_id: string } | undefined;
  ok(!!connRow, "lien temp. : connexion créée + liée à la fiche");
  const dec = decryptCredentials(connRow!.credentials_ciphertext, "a".repeat(64));
  ok(!!dec.refresh_token && !!dec.client_id, "lien temp. : refresh_token + client_id persistés (chiffrés)");
  ok(dec.username === undefined && dec.password === undefined, "lien temp. : e-mail + mot de passe JETÉS (non persistés)");

  // 6. La fiche est liée (le compte SSO rattaché à ATH-004).
  const ath4Rows = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked: string }[];
  const ath4After = ath4Rows.find((a) => a.opaque_code === ath4.opaqueCode);
  ok(ath4After !== undefined && (JSON.parse(ath4After.linked) as { source: string }[]).some((s) => s.source === "garmin"), "lien temp. : la fiche a un compte Garmin lié");

  // 7. USAGE UNIQUE : une 2ᵉ POST sur le lien consommé → 404.
  const replay = await api.post("/garmin-link/" + inv.code, { username: "mock", password: "mock" });
  ok(replay.status === 404, "lien temp. : usage unique — 2ᵉ POST refusée (consommé)");
  const page2 = await fetch(base + "/garmin-link/" + inv.code, { headers: { "accept-language": "fr" } });
  ok(/déjà été utilisé/.test(await page2.text()), "lien temp. : page « consommé » après usage");

  // 8. ÉCHECS de credentials : 3 échecs = lien VERROUILLÉ (nouveau lien).
  const ath5 = (await api.post("/api/v1/athletes", { real_name: "Cinquième Personne", alias: "Renard" }, coachACookie)).body as { id: string; opaqueCode: string };
  const inv2 = (await api.post(`/api/v1/athletes/${ath5.id}/garmin-invite`, {}, coachACookie)).body as { code: string };
  const bad1 = await api.post("/garmin-link/" + inv2.code, { username: "x@y.z", password: "pw123" });
  const bad2 = await api.post("/garmin-link/" + inv2.code, { username: "x@y.z", password: "pw123" });
  const bad3 = await api.post("/garmin-link/" + inv2.code, { username: "x@y.z", password: "pw123" });
  ok(bad1.status === 401 && bad2.status === 401 && bad3.status === 401, "lien temp. : credentials invalides → 401 (3×)");
  const bad4 = await api.post("/garmin-link/" + inv2.code, { username: "x@y.z", password: "pw123" });
  ok(bad4.status === 423, "lien temp. : 3 échecs = lien VERROUILLÉ (423)");
  const pageLock = await fetch(base + "/garmin-link/" + inv2.code, { headers: { "accept-language": "fr" } });
  ok(/verrouillé/.test(await pageLock.text()), "lien temp. : page « verrouillé » après 3 échecs");

  // 9. XOR à la génération : une fiche avec lien Garmin → pas de 2ᵉ lien.
  const invDup = await api.post(`/api/v1/athletes/${ath4.id}/garmin-invite`, {}, coachACookie);
  ok(invDup.status === 409, "lien temp. : XOR — pas de lien si la fiche a déjà un compte Garmin");

  // 10. Nettoyage : la connexion (cascade compte + lien) + les fiches.
  const delConn = await api.del(`/api/v1/connections/${connRow!.conn_id}`, coachACookie);
  ok(delConn.status === 200, "lien temp. : connexion supprimée (cascade compte + lien)");
  const delAth4 = await api.del(`/api/v1/athletes/${ath4.id}`, coachACookie);
  const delAth5 = await api.del(`/api/v1/athletes/${ath5.id}`, coachACookie);
  ok(delAth4.status === 200 && delAth5.status === 200, "lien temp. : fiches supprimées (nettoyage)");
}

// 4l. GARMIN SSO — RÉVOCATION (auto-service) : l'athlète ouvre
//     /garmin-revoke/<code> (sans session) et révoque l'accès à SON compte
//     Garmin. Effet : la connexion PERSISTE (le compte reste visible ROUGE
//     « Révoqué » dans l'UI) mais le refresh_token est jeté au repos
//     (re-chiffrage vide) → plus aucune donnée ne transite (Loi 25). Le
//     « Supprimer » reste le purge total.
{
  // 1. Fiche + connexion SSO (brouillon) + liaison (chemin opaque standard).
  const athR = (await api.post("/api/v1/athletes", { real_name: "Sixième Personne", alias: "Roussette" }, coachACookie)).body as { id: string; opaqueCode: string };
  const ssoConnR = (await api.post("/api/v1/connections", {
    source: "garmin",
    label: "Garmin SSO Révo E2E",
    credentials: { username: "mock@garmin.com", password: "pw-ss0", base_url: "mock://garmin" },
  }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number } };
  ok(ssoConnR.check?.ok === true, "révocation : connexion SSO créée (brouillon)");
  const ssoAccR = (await api.get(`/api/v1/connections/${ssoConnR.id}/accounts`, coachACookie)).body as { id: string }[];
  await api.post(`/api/v1/athletes/${athR.id}/links`, { source: "garmin", platform_account_id: ssoAccR[0]!.id }, coachACookie);

  // 2. Coach génère le lien de révocation (1 par connexion vivante).
  const rev = (await api.post(`/api/v1/athletes/${athR.id}/garmin-revoke`, {}, coachACookie)).body as { code: string; url: string };
  ok(typeof rev.code === "string" && rev.code.length > 10, "révocation : code généré");
  ok(rev.url.startsWith("/garmin-revoke/") && rev.url.includes(rev.code), "révocation : chemin /garmin-revoke/<code> renvoyé");

  // 3. L'athlète OUVRE le lien SANS session : la page montre le pseudo
  //    (jamais le nom réel) + le bouton de révocation.
  // Langue auto = Accept-Language (règle identique à l'UI coach) + option
  // de langue sur la page (sélecteur persisté `halex-ui-lang`).
  const revPage = await fetch(base + rev.url, { headers: { "accept-language": "fr" } });
  const revHtml = await revPage.text();
  ok(revPage.status === 200 && /Roussette/.test(revHtml) && /Révoquer l'accès/.test(revHtml), "révocation : page publique FR (sans session) — le pseudo + bouton");
  ok(!/Sixième Personne/.test(revHtml), "révocation : le nom réel n'apparaît PAS sur la page");
  const revPageEn = await fetch(base + rev.url, { headers: { "accept-language": "en-US,en;q=0.9" } });
  ok(/Revoke access to my Garmin account/.test(await revPageEn.text()), "révocation : page publique EN (langue auto = le navigateur)");

  // 4. RÉVOCATION : la connexion PERSISTE (pas de suppression) mais la
  //    refresh_token est jeté au repos (re-chiffrage vide).
  const revPost = await api.post("/garmin-revoke/" + rev.code, {});
  ok(revPost.status === 200 && revPost.body.ok === true, "révocation : POST aboutie");
  const connRowR = ctx.db.raw
    .prepare(
      `SELECT pc.revoked_at, pc.credentials_ciphertext
       FROM platform_connections pc WHERE pc.id = ?`,
    )
    .get(ssoConnR.id) as { revoked_at: number | null; credentials_ciphertext: string } | undefined;
  ok(connRowR !== undefined && connRowR.revoked_at !== null, "révocation : connexion MARQUÉE revoked_at (PERSISTE, pas de suppression)");
  const decR = decryptCredentials(connRowR!.credentials_ciphertext, "a".repeat(64));
  ok(Object.keys(decR).length === 0, "révocation : refresh_token jeté au repos (re-chiffrage vide)");

  // 5. L'UI voit le compte ROUGE : le JSON linked_accounts porte `revoked: 1`.
  const athRRows = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string; linked_accounts: string }[];
  const athRAfter = athRRows.find((a) => a.opaque_code === athR.opaqueCode);
  const linkedR = (JSON.parse(athRAfter!.linked_accounts) as { source: string; revoked: number }[]).filter((a) => a.source === "garmin");
  ok(linkedR.length === 1 && linkedR[0]!.revoked === 1, "révocation : le compte Garmin est ROUGE dans l'UI (linked_accounts.revoke = 1)");

  // 6. Plus aucune donnée ne transite : les lectures MCP reviennent VIDE.
  const clientR = new Client({ name: "e2e-revoke", version: "0" });
  await clientR.connect(mcpTransport(base, keyA));
  const r30 = new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
  const rToday = new Date().toISOString().slice(0, 10);
  const wR = (await clientR.callTool({
    name: "halex_get_workouts",
    arguments: { athleteId: athR.opaqueCode, source: "garmin", startDate: r30, endDate: rToday },
  })) as { content: { text: string }[] };
  const wJsonR = JSON.parse(wR.content[0]!.text) as { workouts: unknown[] };
  ok(Array.isArray(wJsonR.workouts) && wJsonR.workouts.length === 0, "révocation : les lectures LIVE reviennent VIDE (plus rien ne transite)");
  await clientR.close();

  // 7. Le sync SAUTE la connexion révoquée (pas d'erreur, pas d'appel).
  const syncR = (await api.post(`/api/v1/connections/${ssoConnR.id}/sync`, {}, coachACookie)).body as { ok: boolean; revoked: boolean };
  ok(syncR.ok === true && syncR.revoked === true, "révocation : le sync saute la connexion (revoked: true)");

  // 8. Idempotence : la page « déjà révoqué » + 2ᵉ POST = succès.
  const revPage2 = await fetch(base + rev.url, { headers: { "accept-language": "fr" } });
  ok(/déjà été révoqué/.test(await revPage2.text()), "révocation : page « déjà révoqué »");
  const revPost2 = await api.post("/garmin-revoke/" + rev.code, {});
  ok(revPost2.status === 200 && revPost2.body.ok === true, "révocation : idempotence (2ᵉ POST = succès)");

  // 9. Plus de lien à générer une fois révoquée (409).
  const revDup = await api.post(`/api/v1/athletes/${athR.id}/garmin-revoke`, {}, coachACookie);
  ok(revDup.status === 409, "révocation : pas de lien à générer si déjà révoquée (409)");

  // 10. Nettoyage : le « Supprimer » (purge total) + la fiche.
  const delConnR = await api.del(`/api/v1/connections/${ssoConnR.id}`, coachACookie);
  ok(delConnR.status === 200, "révocation : « Supprimer » (purge total)");
  const delAthR = await api.del(`/api/v1/athletes/${athR.id}`, coachACookie);
  ok(delAthR.status === 200, "révocation : fiche supprimée (nettoyage)");
}

// ============================================================================
// 5. ISOLATION MULTI-COACH : coach B, sa propre clé, son propre référentiel.
// ============================================================================
let keyB = "";
let coachBCookie = "";
let coachBId = "";
{
  const createdB = (await api.post("/api/v1/admin/coaches", {
    username: "coach-b",
    display_name: "Coach B",
    password: "pass-b-12345",
    mfa_required: true,
  }, adminCookie)).body as { coach: { id: string }; mcpApiKey: string; totpSecret?: string };
  coachBId = createdB.coach.id;
  keyB = createdB.mcpApiKey;
  const cb = await login(base, "coach-b", "pass-b-12345", totpCode(createdB.totpSecret ?? "", new Date()));
  ok(cb.status === 200, "coach B : login (son propre mdp + son propre TOTP)");
  coachBCookie = cb.cookie;
  const meB = await api.get("/api/v1/auth/me", coachBCookie);
  ok(meB.body.username === "coach-b" && meB.body.hasMcpKey === true, "coach B : profil (clé MCP obtenue)");
}

// 5a. Coach B : SON référentiel repart de SON ATH-001 (unicité par coach).
{
  const connB = (await api.post("/api/v1/connections", { source: "nolio", label: "Nolio B", credentials: { api_key: "nolio_sk_b", base_url: "mock://nolio" } }, coachBCookie)).body as { id: string };
  ok(!!connB.id, "coach B : sa connexion");
  await api.post(`/api/v1/connections/${connB.id}/sync`, {}, coachBCookie);
  const athB = (await api.post("/api/v1/athletes", { real_name: "Bruno B", alias: "Bélier" }, coachBCookie)).body as { id: string; opaqueCode: string };
  ok(athB.opaqueCode === "ATH-001", `coach B : SON ATH-001 (référentiel propre) : ${athB.opaqueCode}`);
  const accountsB = (await api.get(`/api/v1/connections/${connB.id}/accounts`, coachBCookie)).body as { id: string }[];
  for (const acc of accountsB) {
    await api.post(`/api/v1/athletes/${athB.id}/links`, { source: "nolio", platform_account_id: acc.id }, coachBCookie);
  }
  // Le compte B ne voit QUE SON ATH-001 — jamais la fiche de A.
  const bAthletes = (await api.get("/api/v1/athletes", coachBCookie)).body as { opaque_code: string }[];
  ok(bAthletes.length === 1 && bAthletes[0]!.opaque_code === "ATH-001", "coach B : /athletes = 1 fiche (pas celles de A)");
  // L'alias « Buse » de A est libre pour B (unicité PAR COACH).
  const aliasDup = (await api.post("/api/v1/athletes", { real_name: "X", alias: "Faucon" }, coachBCookie)).status;
  ok(aliasDup === 200, "coach B : l'alias « Faucon » de A est LIBRE pour B (unicité par coach)");
}

// 5b. MCP : la clé B ne voit que B ; la clé A ne voit que A.
{
  const clientB = new Client({ name: "e2e-b", version: "0" });
  await clientB.connect(mcpTransport(base, keyB));
  const listB = JSON.parse(((await clientB.callTool({ name: "halex_list_athletes", arguments: {} })) as { content: { text: string }[] }).content[0]!.text) as { athleteId: string; alias: string }[];
  ok(listB.length === 2 && listB.every((a) => a.athleteId.startsWith("ATH-")), "MCP (clé B) : list_athletes = les 2 fiches de B");
  const planB = (await clientB.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "Séance B", date: "2026-12-18", sportName: "Course", distanceKm: 5 },
  })) as { content: { text: string }[]; isError: boolean };
  const planBJson = JSON.parse(planB.content[0]!.text) as { alias: string; results: { ok: boolean }[] };
  ok(!planB.isError && planBJson.alias === "Bélier", "MCP (clé B) : plan de SON ATH-001 (alias B)");
  // Un code absent du RÉFÉRENTIEL DE B (ATH-003) est inconnu pour B — sans
  // fuite d'identité (les codes sont par coach : l'ATH-003 de A, s'il
  // existait, n'est pas le ATH-003 de B).
  const cross = (await clientB.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-003", source: "all", name: "X", date: "2026-12-18", sportName: "Course", distanceKm: 1 },
  })) as { content: { text: string }[] };
  ok(!/Faucon/.test(cross.content[0]!.text), "MCP (clé B) : l'ATH-003 est INCONNU pour B (pas de fuite d'identité)");
  await clientB.close();
  // Et inversement : la clé A sur l'ATH-001 de B.
  const clientA = new Client({ name: "e2e-a2", version: "0" });
  await clientA.connect(mcpTransport(base, keyA));
  const crossA = (await clientA.callTool({
    name: "halex_plan_workout",
    arguments: { athleteId: "ATH-001", source: "nolio", name: "Y", date: "2026-12-19", sportName: "Course", distanceKm: 1 },
  })) as { content: { text: string }[]; isError: boolean };
  const crossAJson = JSON.parse(crossA.content[0]!.text) as { alias: string };
  ok(!crossA.isError && crossAJson.alias === "Faucon", "MCP (clé A) : SON ATH-001 (jamais celui de B)");
  await clientA.close();
}

// 5c. Compte propre (self) de B ≠ celui de A : la cible self est SCOPE B.
{
  const clientB = new Client({ name: "e2e-self", version: "0" });
  await clientB.connect(mcpTransport(base, keyB));
  const selfB = (await clientB.callTool({ name: "halex_platform_call", arguments: { source: "nolio", method: "GET", path: "/me/" } })) as { content: { text: string }[]; isError: boolean };
  ok(!selfB.isError && JSON.parse(selfB.content[0]!.text).target === "compte propre (self)", "passthrough (clé B) : le self de B = LA connexion de B");
  await clientB.close();
}

// 5d. Admin : les COMPTEURS (charge) — jamais les données.
{
  const coachesList = (await api.get("/api/v1/admin/coaches", adminCookie)).body as { username: string; athleteCount: number; connectionCount: number; isAdmin: boolean }[];
  const a = coachesList.find((c) => c.username === "coach-a")!;
  const b = coachesList.find((c) => c.username === "coach-b")!;
  ok(a.athleteCount === 2 && a.connectionCount === 4, "admin : compteurs coach A (2 athlètes, 4 connexions)");
  ok(b.athleteCount === 2 && b.connectionCount === 1, "admin : compteurs coach B (2 athlètes, 1 connexion)");
  ok(!/real_name|opaque_code/.test(JSON.stringify(coachesList)), "admin : jamais de donnée athlète dans la liste");
}

// 5e. Suppression de fiche coach B : LOCALE (rien à A).
{
  const rowsB = (await api.get("/api/v1/athletes", coachBCookie)).body as { opaque_code: string; id: string }[];
  const targetB = rowsB.find((a) => a.opaque_code === "ATH-002")!;
  const del = await api.del(`/api/v1/athletes/${targetB.id}`, coachBCookie);
  ok(del.status === 200, "coach B : DELETE de sa fiche ATH-002");
  const rowsB2 = (await api.get("/api/v1/athletes", coachBCookie)).body as { opaque_code: string }[];
  ok(rowsB2.length === 1, "coach B : 1 fiche restante");
  const rowsA = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string }[];
  ok(rowsA.length === 2, "coach A : INTACT (2 fiches) — isolation");
}

// 5f. Suppression du COACH B par l'admin : CASCADE de tout ce qui est à B.
{
  const delB = await api.del(`/api/v1/admin/coaches/${coachBId}`, adminCookie);
  ok(delB.status === 200, "admin : suppression du coach B");
  const rowsA = (await api.get("/api/v1/athletes", coachACookie)).body as { opaque_code: string }[];
  ok(rowsA.length === 2, "coach A : INTACT après suppression de B");
  const rawM = (await import("./src/db/client.js")).openDb(path.join(tmp, "halex-mock.db")).raw;
  ok((rawM.prepare("SELECT COUNT(*) c FROM athletes").get() as { c: number }).c === 2, "cascade : athletes = 2 (ceux de A)");
  ok((rawM.prepare("SELECT COUNT(*) c FROM platform_connections").get() as { c: number }).c === 4, "cascade : connexions = 4 (celles de A)");
  rawM.close();
  const goneB = await login(base, "coach-b", "pass-b-12345", totpCode(totpA, new Date()));
  ok(goneB.status === 401, "coach B : plus connectable après suppression");
}

// 5g. Garde : on ne supprime/désactive pas le dernier admin.
{
  const me = (await api.get("/api/v1/auth/me", adminCookie)).body as { username: string };
  const coachesList = (await api.get("/api/v1/admin/coaches", adminCookie)).body as { username: string; id: string }[];
  const adminRow = coachesList.find((c) => c.username === me.username)!;
  const delAdmin = await api.del(`/api/v1/admin/coaches/${adminRow.id}`, adminCookie);
  ok(delAdmin.status === 409, "garde : suppression du dernier admin refusée (409)");
  const deact = (await api.post(`/api/v1/admin/coaches/${adminRow.id}/active`, { is_active: false }, adminCookie)).status;
  ok(deact === 409, "garde : désactivation du dernier admin refusée (409)");
}

// 6. Suppression de la connexion + cascade (session coach A).
{
  const tmpC = (await api.post("/api/v1/connections", { source: "nolio", label: "Tmp", credentials: { api_key: "k", base_url: "mock://x" } }, coachACookie)).body as { id: string };
  const withCT = await fetch(base + `/api/v1/connections/${tmpC.id}`, { method: "DELETE", headers: { "content-type": "application/json", cookie: coachACookie } });
  ok(withCT.status === 400, "contrat : DELETE + content-type sans corps = 400 Fastify (le bug de l'UI d'origine)");
  const r = await api.del(`/api/v1/connections/${tmpC.id}`, coachACookie);
  ok(r.status === 200, "DELETE /api/v1/connections/:id (sans content-type, comme l'UI corrigée)");
  const r2 = await api.del(`/api/v1/connections/${conn.id}`, coachACookie);
  ok(r2.status === 200, "DELETE de la connexion principale");
  const r4 = await api.del(`/api/v1/connections/${thConnId}`, coachACookie);
  ok(r4.status === 200, "DELETE de la connexion TrainHeroic");
  const r5 = await api.del(`/api/v1/connections/${garminConnId}`, coachACookie);
  ok(r5.status === 200, "DELETE de la connexion Garmin");
  const r6 = await api.del(`/api/v1/connections/${qcConnId}`, coachACookie);
  ok(r6.status === 200, "DELETE de la connexion QuickCoach");
}
{
  const conns = (await api.get("/api/v1/connections", coachACookie)).body as unknown[];
  ok(conns.length === 0, "connexions supprimées (coach A)");
  const raw2 = (await import("./src/db/client.js")).openDb(path.join(tmp, "halex-mock.db")).raw;
  ok((raw2.prepare("SELECT COUNT(*) c FROM platform_accounts").get() as { c: number }).c === 0, "cascade : platform_accounts vidé");
  ok((raw2.prepare("SELECT COUNT(*) c FROM athlete_links").get() as { c: number }).c === 0, "cascade : athlete_links vidé");
  raw2.close();
  avail = (await api.get("/api/v1/links/available", coachACookie)).body;
  ok(avail.length === 0, "links/available vide après suppression");
}

// 7. DEUX INSTANCES : brouillon (app 1) vs réelle (app 2, fraîche, bootstrap).
{
  const cMock = (await api.post("/api/v1/connections", { source: "nolio", label: "Nolio — Brouillon", credentials: { api_key: "mock", base_url: "mock://nolio" } }, coachACookie)).body as { id: string };
  ok(cMock.id.length > 0, "deux instances : connexion brouillon acceptée (clés ON, instance mock)");
  const inst1 = (await api.get("/api/v1/instance", coachACookie)).body as { instance: string };
  ok(inst1.instance === "mock", "deux instances : /api/v1/instance = mock (clés ON)");
  const created2 = await createApp({
    masterKey: "a".repeat(64),
    dbPath: path.join(tmp, "halex-real.db"),
    mockDbPath: path.join(tmp, "halex-mock.db"),
    port: 0,
    host: "127.0.0.1",
    mcpHttpEnabled: false,
    mock: { nolio: false, trainheroic: false, garmin: false, quickcoach: false },
    bootstrap: BOOTSTRAP,
  });
  const app2 = created2.app;
  const url2 = await app2.listen({ port: 0, host: "127.0.0.1" });
  const api2 = client(url2.replace(/\/$/, ""));
  const base2 = url2.replace(/\/$/, "");
  // L'admin est pur : il ne gère PAS de connexions (403) — le « vide » et la
  // porte `mock://` se vérifient avec un COACH créé sur l'instance réelle.
  const a2 = await login(base2, "admin", "admin-pass-123", "");
  ok(a2.status === 200, "deux instances : l'instance réelle bootstrappe son admin");
  const createdR = (await api2.post("/api/v1/admin/coaches", { username: "coach-r", display_name: "R", password: "pass-r-12345", mfa_required: false }, a2.cookie)).body as { coach: { id: string } };
  ok(!!createdR.coach, "deux instances : coach réel créé (admin)");
  const c2 = await login(base2, "coach-r", "pass-r-12345", "");
  ok(c2.status === 200 && c2.cookie.length > 0, "deux instances : coach réel (login)");
  const rows2 = (await api2.get("/api/v1/connections", c2.cookie)).body as unknown[];
  ok(Array.isArray(rows2) && rows2.length === 0, "deux instances : l'instance réelle (clés off) est VIDE");
  const inst2 = (await api2.get("/api/v1/instance", c2.cookie)).body as { instance: string };
  ok(inst2.instance === "real", "deux instances : /api/v1/instance = real (clés off)");
  const bad = await api2.post("/api/v1/connections", { source: "nolio", label: "x", credentials: { api_key: "k", base_url: "mock://nolio" } }, c2.cookie);
  ok(bad.status === 400, "deux instances : `mock://` refusé à la création quand les clés sont off (400)");
  const rows1 = (await api.get("/api/v1/connections", coachACookie)).body as { id: string; mock: boolean }[];
  ok(rows1.length === 1 && rows1.every((r) => r.mock === true), "deux instances : l'instance brouillon est intacte (isolation)");
  // Nettoyage : la connexion brouillon de cette section est supprimée.
  const delMock = await api.del(`/api/v1/connections/${cMock.id}`, coachACookie);
  ok(delMock.status === 200, "deux instances : nettoyage (suppression de la connexion brouillon)");
  await app2.close();
  created2.ctx.db.raw.close();
}

// 8. RÉGRESSION UI : formulaire `base_url = ""` (parse Zod, pas de 500).
{
  const c2 = (await api.post("/api/v1/connections", { source: "nolio", label: "Nolio (url vide)", credentials: { api_key: "nolio_sk_test", base_url: "" } }, coachACookie)).body as { id: string; check: { ok: boolean; accounts?: number } };
  ok(c2.check?.ok === true && c2.check.accounts === 2, "création : base_url vide acceptée (→ URL de référence, vérif. auto, pas de 500)");
  const r3 = await api.del(`/api/v1/connections/${c2.id}`, coachACookie);
  ok(r3.status === 200, "suppression de la connexion « url vide »");
}
{
  const conns2 = (await api.get("/api/v1/connections", coachACookie)).body as unknown[];
  ok(conns2.length === 0, "aucune connexion résiduelle (coach A)");
}

// ============================================================================
// 9. BOOTSTRAP FRAIS + AUTH (app dédiée, base vide).
//    L'admin (env requis) crée le coach : clé MCP + TOTP générés à la
//    création, retournés UNE SEULE FOIS.
// ============================================================================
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
    trustProxy: true,
    mock: { nolio: false, trainheroic: false, garmin: false, quickcoach: false },
    bootstrap: {
      adminUser: "admin2",
      adminPass: "admin-pass-2-123",
    },
  });
  const authApp = createdAuth.app;
  const authUrl = await authApp.listen({ port: 0, host: "127.0.0.1" });
  const authBase = authUrl.replace(/\/$/, "");
  const apiAuth = client(authBase);
  const H = { "content-type": "application/json" };

  // 1. Bootstrap frais : `admin2` existe (créé par env — pur : PAS de MFA,
  //    PAS de clé MCP).
  const bootAdmin = await login(authBase, "admin2", "admin-pass-2-123", "");
  ok(bootAdmin.status === 200, "fresh : login admin (env, base vide)");
  const meBoot = (await apiAuth.get("/api/v1/auth/me", bootAdmin.cookie)).body as { isAdmin: boolean; mfaRequired: boolean; hasMcpKey: boolean };
  ok(meBoot.isAdmin === true && meBoot.mfaRequired === false && meBoot.hasMcpKey === false, "fresh : profil admin pur (pas de MFA, pas de clé MCP)");

  // 2. L'admin crée le coach : clé MCP + TOTP retournés UNE SEULE FOIS.
  const createdC = (await apiAuth.post("/api/v1/admin/coaches", {
    username: "coach",
    display_name: "Coach",
    password: "coach-pass",
    mfa_required: true,
  }, bootAdmin.cookie)).body as { coach: { id: string }; mcpApiKey: string; totpSecret?: string };
  const COACH_KEY = createdC.mcpApiKey;
  const COACH_TOTP = createdC.totpSecret ?? "";
  ok(COACH_KEY.length === 64, "fresh : coach créé (clé MCP 64 hex, affichée une seule fois)");
  ok(COACH_TOTP.length > 0, "fresh : secret TOTP généré (affiché une seule fois)");
  const coachC = await login(authBase, "coach", "coach-pass", totpCode(COACH_TOTP, new Date()));
  ok(coachC.status === 200 && coachC.cookie.length > 0, "fresh : login du coach (mdp + TOTP)");
  const meC = (await apiAuth.get("/api/v1/auth/me", coachC.cookie)).body as { hasMcpKey: boolean; mfaRequired: boolean };
  ok(meC.hasMcpKey === true && meC.mfaRequired === true, "fresh : profil (MFA requise, clé MCP obtenue)");
  const athC = (await apiAuth.post("/api/v1/athletes", { real_name: "Léa Exemple", alias: "Héron" }, coachC.cookie)).body as { opaqueCode: string };
  ok(athC.opaqueCode === "ATH-001", "fresh : référentiel du coach (ATH-001)");

  // 3. Mauvais mdp / mauvais TOTP → 401 (message unique, pas de distinction).
  const bad = await fetch(authBase + "/api/v1/auth/login", { method: "POST", headers: H, body: JSON.stringify({ username: "coach", password: "nope", totp: "000000" }) });
  ok(bad.status === 401, "auth : mdp invalide → 401");
  const badTotp = await fetch(authBase + "/api/v1/auth/login", { method: "POST", headers: H, body: JSON.stringify({ username: "coach", password: "coach-pass", totp: "000000" }) });
  ok(badTotp.status === 401, "auth : TOTP invalide → 401 (pas de distinction)");

  // 4. Login OK → cookie HttpOnly SameSite=Lax ; `Secure` UNIQUE derrière proxy TLS.
  const good = await fetch(authBase + "/api/v1/auth/login", { method: "POST", headers: H, body: JSON.stringify({ username: "coach", password: "coach-pass", totp: totpCode(COACH_TOTP, new Date()) }) });
  ok(good.status === 200, "auth : login OK (username + mdp + TOTP)");
  const setCookie = good.headers.get("set-cookie") ?? "";
  ok(/halex_session=/.test(setCookie) && /httponly/i.test(setCookie) && /samesite=lax/i.test(setCookie), "auth : cookie HttpOnly SameSite=Lax");
  const cookie = setCookie.split(";")[0] ?? "";
  const noTls = await fetch(authBase + "/api/v1/auth/login", { method: "POST", headers: H, body: JSON.stringify({ username: "coach", password: "coach-pass", totp: totpCode(COACH_TOTP, new Date()) }) });
  ok(!/secure/i.test(noTls.headers.get("set-cookie") ?? ""), "auth : sans proxy → pas de `Secure` sur le cookie");
  const tls = await fetch(authBase + "/api/v1/auth/login", { method: "POST", headers: { ...H, "x-forwarded-proto": "https" }, body: JSON.stringify({ username: "coach", password: "coach-pass", totp: totpCode(COACH_TOTP, new Date()) }) });
  ok(/secure/i.test(tls.headers.get("set-cookie") ?? ""), "auth : X-Forwarded-Proto: https + trustProxy → `Secure` posé");

  // 5. Session : API privée 200 ; logout → invalide.
  const ath = await fetch(authBase + "/api/v1/athletes", { headers: { cookie } });
  ok(ath.status === 200, "auth : API privée 200 avec session");
  const out = await fetch(authBase + "/api/v1/auth/logout", { method: "POST", headers: { cookie } });
  ok(out.status === 200, "auth : logout");
  const afterOut = await fetch(authBase + "/api/v1/athletes", { headers: { cookie } });
  ok(afterOut.status === 401, "auth : session invalide après logout");

  // 6. MCP : la CLÉ GÉNÉRÉE identifie le coach → tools.
  let noKeyErr: string | null = null;
  try {
    await new Client({ name: "e2e-mcp-nokey", version: "0" }).connect(new StreamableHTTPClientTransport(new URL(authBase + "/mcp")));
  } catch (e) {
    noKeyErr = String(e);
  }
  ok(noKeyErr !== null, "MCP : sans clé, la connexion échoue (401)");
  let badKeyErr: string | null = null;
  try {
    await new Client({ name: "e2e-mcp-badkey", version: "0" }).connect(new StreamableHTTPClientTransport(new URL(authBase + "/mcp"), {
      requestInit: { headers: { authorization: "Bearer key-invalide" } },
    }));
  } catch (e) {
    badKeyErr = String(e);
  }
  ok(badKeyErr !== null, "MCP : clé inconnue → 401 (pas de distinction)");
  const mcpTransport = new StreamableHTTPClientTransport(new URL(authBase + "/mcp"), {
    requestInit: { headers: { authorization: "Bearer " + COACH_KEY } },
  });
  const mcpClient = new Client({ name: "e2e-mcp-key", version: "0" });
  await mcpClient.connect(mcpTransport);
  const freshList = JSON.parse(((await mcpClient.callTool({ name: "halex_list_athletes", arguments: {} })) as { content: { text: string }[] }).content[0]!.text) as { athleteId: string }[];
  ok(freshList.length === 1 && freshList[0]!.athleteId === "ATH-001", "MCP : la CLÉ GÉNÉRÉE identifie le coach (ATH-001)");
  await mcpClient.close();

  await authApp.close();
  createdAuth.ctx.db.raw.close();
}

await app.close();
ctx.db.raw.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} OK / ${fail} KO`);
process.exit(fail === 0 ? 0 : 1);

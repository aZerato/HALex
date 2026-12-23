import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { PolicyService } from "../src/privacy/policy-service.js";
import { PrivacyFilter } from "../src/privacy/filter.js";
import { SyncOrchestrator, loadConnectionCredentials, persistGarminRefreshOnly, resolveLiveCredentials } from "../src/sync/orchestrator.js";
import { encryptCredentials } from "../src/crypto/vault.js";
import type { SsoTokens } from "../src/connectors/garmin/sso.js";
import { _resetConfigForTests } from "../src/config-loader.js";

/**
 * Pipeline complet (mock) : connexion chiffrée → vérification (COMPTES) →
 * lectures LIVE du pare-feu.
 *
 * Plus de copie locale : le sync n'ingère que la liste des comptes
 * découverts ; les séances/métriques sont lues EN DIRECT par le pare-feu
 * (fausse API du brouillon), sans aucune synchro préalable.
 */

const KEY = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

let tmpDir: string;
let db: ReturnType<typeof openDb>;
let policy: PolicyService;
let filter: PrivacyFilter;
let sync: SyncOrchestrator;
let connectionId = "conn-nolio";
const COACH_ID = "coach-1";

beforeAll(async () => {
  process.env.HALEX_MOCK_NOLIO = "true";
  process.env.HALEX_MASTER_KEY = KEY;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "halex-sync-"));
  db = openDb(path.join(tmpDir, "halex.db"));
  db.raw
    .prepare("INSERT INTO coaches (id, username, display_name, is_admin, is_active, password_hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run(COACH_ID, "coach", "Coach Test", 0, 1, "salt:hash", Date.now());
  policy = new PolicyService(db, COACH_ID);
  policy.seedGlobalDefaults();
  filter = new PrivacyFilter(db, KEY, COACH_ID);
  sync = new SyncOrchestrator(db, KEY);

  const creds = { api_key: "k-123", base_url: "mock://nolio" };
  db.raw
    .prepare(
      "INSERT INTO platform_connections (id, coach_id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    )
    .run(connectionId, COACH_ID, "nolio", "Nolio démo", encryptCredentials(creds, KEY), Date.now());

  db.raw
    .prepare("INSERT INTO athletes (id, coach_id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
    .run("ath-1", COACH_ID, "Jean Fortin", "Aigle", "ATH-001", null, Date.now());

  // Vérification de connexion : upsert des comptes découverts (PAS de
  // séances/métriques à ingérer).
  await sync.syncConnection(connectionId, creds);

  // Lier le compte mock (l'athlète, pas le compte propre) à l'athlète.
  const account = db.raw
    .prepare("SELECT id FROM platform_accounts WHERE connection_id = ? AND external_id = ?")
    .get(connectionId, "usr_demo1") as { id: string };
  db.raw
    .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
    .run("link-1", "ath-1", "nolio", account.id, Date.now());
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

describe("vérification de connexion (comptes uniquement, lecture LIVE)", () => {
  it("le sync ne persiste que les comptes découverts", () => {
    const rows = db.raw
      .prepare("SELECT external_id FROM platform_accounts ORDER BY external_id")
      .all() as { external_id: string }[];
    // Mock Nolio : `self` + `usr_demo1` (aucune donnée de séances).
    expect(rows.map((r) => r.external_id)).toEqual(["self", "usr_demo1"]);
  });

  it("plus de copie locale : les tables workouts/metrics n'existent pas (base fraîche)", () => {
    const tables = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('workouts', 'metrics')")
      .all() as { name: string }[];
    expect(tables).toHaveLength(0);
  });

  it("l'idempotence : une re-vérification ne duplique pas les comptes", async () => {
    const creds = loadConnectionCredentials(db, KEY, connectionId);
    const before = db.raw.prepare("SELECT COUNT(*) AS n FROM platform_accounts").get() as { n: number };
    await sync.syncConnection(connectionId, creds);
    const after = db.raw.prepare("SELECT COUNT(*) AS n FROM platform_accounts").get() as { n: number };
    expect(after.n).toEqual(before.n);
  });

  it("le pare-feu lit les séances EN DIRECT (aucune synchro préalable)", async () => {
    const today = new Date().toISOString().slice(0, 10);
    const start = new Date(Date.now() - 90 * 86400000).toISOString().slice(0, 10);
    const res = await filter.getWorkouts({
      opaqueCode: "ATH-001",
      source: "nolio",
      startDate: start,
      endDate: today,
      summaryOnly: true,
    });
    expect(res.ok).toBe(true);
    expect(res.data!.workouts.length).toBeGreaterThan(0);
    for (const w of res.data!.workouts) {
      expect(w.source).toBe("nolio");
      // Jamais de PII brute ni d'ID externe dans le payload Zone 2.
      expect(JSON.stringify(w)).not.toContain("brut");
      expect(JSON.stringify(w)).not.toContain("EXT");
    }
  });

  it("le pare-feu lit les métriques EN DIRECT", async () => {
    const res = await filter.getMetrics({ opaqueCode: "ATH-001", source: "nolio", days: 90 });
    expect(res.ok).toBe(true);
    expect(res.data!.metrics.length).toBeGreaterThan(0);
    for (const m of res.data!.metrics) {
      expect(m.source).toBe("nolio");
    }
  });

  it("les credentials ne sont jamais persistés en clair", () => {
    const row = db.raw
      .prepare("SELECT credentials_ciphertext FROM platform_connections WHERE id = ?")
      .get(connectionId) as { credentials_ciphertext: string };
    expect(row.credentials_ciphertext).not.toContain("k-123");
    expect(row.credentials_ciphertext.startsWith("v1:")).toBe(true);
  });
});

/**
 * Garmin SSO (e-mail + mot de passe) : après le 1er login abouti (la
 * vérification d'office), l'app JETTE l'e-mail + le mdp et ne persiste QUE
 * la `refresh_token` DI — la ligne converge vers le mode lien temporaire :
 * le résolveur (le SEUL point par lequel les credentials atteignent les
 * connecteurs) passe par le refresh silencieux, plus de re-login.
 */
describe("Garmin SSO — jet de l'e-mail + du mdp (seule la refresh_token persiste)", () => {
  it("la ligne re-chiffrée ne porte QUE la refresh_token ; le résolveur résout l'access_token", async () => {
    // Brouillon Garmin actif : le branch mock du résolveur (pas de réseau).
    process.env.HALEX_MOCK_GARMIN = "true";
    _resetConfigForTests();
    const connId = "conn-garmin-sso";
    const ssoCreds = { username: "mock@garmin.com", password: "pw-ss0", base_url: "mock://garmin" };
    db.raw
      .prepare(
        "INSERT INTO platform_connections (id, coach_id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .run(connId, COACH_ID, "garmin", "Garmin SSO test", encryptCredentials(ssoCreds, KEY), Date.now());
    const tokens: SsoTokens = {
      accessToken: "mock-access-token",
      refreshToken: "mock-refresh-token",
      expiresAt: Date.now() + 7_200_000,
      clientId: "GARMIN_CONNECT_MOBILE_IOS_DI",
    };
    persistGarminRefreshOnly(db, KEY, connId, tokens, "mock://garmin");
    // L'e-mail + le mdp sont JETÉS : la ligne ne porte QUE la refresh_token
    // (la MÊME forme que le mode lien temporaire).
    const persisted = loadConnectionCredentials(db, KEY, connId);
    expect(persisted.username).toBeUndefined();
    expect(persisted.password).toBeUndefined();
    expect(persisted.refresh_token).toBe("mock-refresh-token");
    expect(persisted.client_id).toBe("GARMIN_CONNECT_MOBILE_IOS_DI");
    expect(persisted.base_url).toBe("mock://garmin");
    // Le résolveur : forme `refresh_token` → refresh silencieux (brouillon :
    // token factice, pas de réseau) + l'access_token en mémoire.
    const live = await resolveLiveCredentials(db, KEY, connId);
    expect(live.access_token).toBe("mock-access-token");
    expect(live.username).toBeUndefined();
    expect(live.password).toBeUndefined();
  });
});

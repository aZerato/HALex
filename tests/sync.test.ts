import { describe, it, expect, beforeAll, afterAll } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openDb } from "../src/db/client.js";
import { PolicyService } from "../src/privacy/policy-service.js";
import { PrivacyFilter } from "../src/privacy/filter.js";
import { SyncOrchestrator, loadConnectionCredentials } from "../src/sync/orchestrator.js";
import { encryptCredentials } from "../src/crypto/vault.js";

/**
 * Pipeline complet (mock) : connexion chiffrée → sync → SQLite → pare-feu.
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
  filter = new PrivacyFilter(db, COACH_ID);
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

  await sync.syncConnection(connectionId, creds);

  // Lier le compte mock à l'athlète, puis resynchroniser (les comptes liés sont ingérés).
  const account = db.raw
    .prepare("SELECT id FROM platform_accounts WHERE connection_id = ? LIMIT 1")
    .get(connectionId) as { id: string };
  db.raw
    .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
    .run("link-1", "ath-1", "nolio", account.id, Date.now());
  await sync.syncConnection(connectionId, creds);
});

afterAll(() => {
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch {
    /* best-effort */
  }
});

describe("pipeline de synchronisation (mode brouillon)", () => {
  it("ingère les séances en conservant la provenance `source`", () => {
    const rows = db.raw
      .prepare("SELECT source, COUNT(*) AS n FROM workouts GROUP BY source")
      .all() as { source: string; n: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "nolio" });
    expect(rows[0]!.n).toBeGreaterThan(0);
  });

  it("ingère les métriques", () => {
    const n = db.raw.prepare("SELECT COUNT(*) AS n FROM metrics").get() as { n: number };
    expect(n.n).toBeGreaterThan(0);
  });

  it("l'idempotence : une re-synchronisation ne duplique pas", async () => {
    const creds = loadConnectionCredentials(db, KEY, connectionId);
    const before = db.raw.prepare("SELECT COUNT(*) AS n FROM workouts").get() as { n: number };
    await sync.syncConnection(connectionId, creds);
    const after = db.raw.prepare("SELECT COUNT(*) AS n FROM workouts").get() as { n: number };
    expect(after.n).toEqual(before.n);
  });

  it("le pare-feu expose l'ATH-001 avec les séances Nolio (résumé seulement)", () => {
    const res = filter.getWorkouts({
      opaqueCode: "ATH-001",
      source: "nolio",
      startDate: "2026-09-01",
      endDate: "2026-12-31",
      summaryOnly: true,
    });
    expect(res.ok).toBe(true);
    expect(res.data!.workouts.length).toBeGreaterThan(0);
    for (const w of res.data!.workouts) {
      expect(w.source).toBe("nolio");
      expect(JSON.stringify(w)).not.toContain("EXT");
      expect(JSON.stringify(w)).not.toContain("brut");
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

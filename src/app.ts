import Fastify, { LogController, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { mockModeOf, selectDbPath, type Config } from "./config.js";
import { openDb } from "./db/client.js";
import { bootstrapIfFresh } from "./db/migrate.js";
import { CoachService } from "./coaches.js";
import { PolicyService, SensitiveFieldError } from "./privacy/policy-service.js";
import { PrivacyFilter } from "./privacy/filter.js";
import { SyncOrchestrator, loadConnectionCredentials } from "./sync/orchestrator.js";
import { Planner } from "./planner.js";
import { PassthroughGateway } from "./passthrough.js";
import { HistoryReader } from "./history.js";
import { registry } from "./connectors/registry.js";
import type { SourceId } from "./connectors/contract.js";
import { encryptCredentials } from "./crypto/vault.js";
import { createHalexMcpServer } from "./mcp/server.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { parseCookieHeader, sessionCookieHeader, SESSION_COOKIE } from "./auth/cookies.js";
import { SessionStore, type SessionData } from "./auth/session.js";

/**
 * Application Fastify : UI Coach (serveur statique), API privées Zone 1
 * (exclusivement 127.0.0.1) et — option — MCP Streamable HTTP sur `/mcp`.
 *
 * MULTI-COACH : la session cookie porte `{ coachId, isAdmin }` (le `coaches`
 * est l'autorité du scoping). Chaque route `/api/v1/*` ne touche que les
 * lignes DE CE COACH ; le MCP, lui, est identifié par la CLÉ Bearer du coach
 * (recherche par SHA-256) et construit des instances pare-feu/planification
 * SCOPÉES à ce `coach_id`. L'admin (pur) gère les comptes : jamais de donnée
 * athlète/connexion à lui.
 */
export interface AppContext {
  config: Config;
  /** Instance courante : « mock » (brouillon, sandbox) ou « real ». */
  instance: "mock" | "real";
  db: ReturnType<typeof openDb>;
  coaches: CoachService;
  sync: SyncOrchestrator;
}

export async function createApp(config: Config): Promise<{ app: Awaited<ReturnType<typeof buildApp>>; ctx: AppContext }> {
  // Deux instances : au moins une clé brouillon ON ⇒ instance brouillon
  // dédiée (sandbox) ; sinon instance réelle (selectDbPath).
  const db = openDb(selectDbPath(config));
  // Bootstrap multi-coach (IDEMPOTENT) : le 1er ADMIN (pur) — version
  // fraîche, PAS de migration legacy / « héritier ». Au 1er lancement,
  // `HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` sont requis — sinon
  // refus de démarrage (env « obligatoire »).
  bootstrapIfFresh(db.raw, {
    adminUser: config.bootstrap?.adminUser,
    adminPass: config.bootstrap?.adminPass,
  });
  const coaches = new CoachService(db, config.masterKey);
  const sync = new SyncOrchestrator(db, config.masterKey);
  const ctx: AppContext = { config, db, coaches, sync, instance: mockModeOf(config) ? "mock" : "real" };
  const app = await buildApp(ctx);
  return { app, ctx };
}

async function buildApp(ctx: AppContext) {
  const { config, db, coaches, sync, instance } = ctx;
  const app = Fastify({
    logger: { level: process.env.HALEX_LOG_LEVEL ?? "info" },
    // Logs de requêtes coupés (aucune URL / payload de PII dans les journaux).
    logController: new LogController({ disableRequestLogging: true }),
    // Derrière Caddy : `req.ip` = le VRAI client (X-Forwarded-For), pas
    // l'IP du proxy — le rate-limiter du login (429) en dépend.
    trustProxy: config.trustProxy ?? false,
  });
  app.log.info(
    instance === "mock"
      ? `Instance BROUILLON (sandbox) active : ${config.mockDbPath} — ré-initialisation : npm run mock:reset.`
      : `Instance réelle active : ${config.dbPath}.`,
  );
  // --- UI Coach (statique, build Vite) -------------------------------------
  const uiDist = path.join(path.dirname(fileURLToPath(import.meta.url)), "web/ui/dist");
  if (fs.existsSync(uiDist)) {
    await app.register(fastifyStatic, { root: uiDist, prefix: "/" });
  } else {
    app.setNotFoundHandler((req, res) => {
      res.code(404).send({
        error: "UI non construite. Lancez `npm run build` (ou `npm run dev:ui` en développement).",
        route: req.url,
      });
    });
  }

  // --- Healthcheck (liveness du container) — aucune donnée, aucun PII. ---
  app.get("/healthz", async () => ({ ok: true }));

  // --- Authentification multi-coach (Zone 1) ------------------------------
  //   Login = username + mot de passe (scrypt) + TOTP (si le compte en a).
  //   La session cookie porte { coachId, isAdmin } — l'autorité du scoping.
  //   Garde anti force-brute PAR IP inchangée (10 échecs / 10 min).
  const sessions = new SessionStore();
  const loginAttempts = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();
  const LOGIN_WINDOW_MS = 10 * 60 * 1000; // 10 échecs / 10 min ⇒ 10 min de pause
  const LOGIN_MAX_ATTEMPTS = 10;

  /** Session courante de la requête (`null` si absente/expirée). */
  const authed = (req: FastifyRequest): SessionData | null => {
    const cookies = parseCookieHeader(req.headers.cookie);
    return sessions.validate(cookies[SESSION_COOKIE]);
  };

  // État public (l'UI en décide l'affichage du formulaire de login).
  app.get("/api/v1/auth/status", async (req) => {
    const me = authed(req);
    return {
      authEnabled: true,
      authenticated: !!me,
      username: me?.username,
      isAdmin: me?.isAdmin ?? false,
    };
  });

  const loginSchema = z.object({ username: z.string().min(1), password: z.string().min(1), totp: z.string().optional() });
  app.post("/api/v1/auth/login", async (req, reply) => {
    const ip = req.ip;
    const now = Date.now();
    let attempt = loginAttempts.get(ip);
    if (attempt && now - attempt.windowStart > LOGIN_WINDOW_MS) attempt = undefined; // fenêtre écoulee
    if (attempt?.lockedUntil && now < attempt.lockedUntil) {
      return reply.code(429).send({ error: "Trop de tentatives échouées — réessayez dans quelques minutes." });
    }
    const body = loginSchema.parse(req.body);
    // Le champ TOTP est TOUJOURS saisi (pas de fuite « qui a MFA ») : il est
    // ignoré si le compte n'a pas de MFA. Échec : message UNIQUE.
    const data = coaches.verifyLogin(body.username, body.password, body.totp ?? "");
    if (!data) {
      attempt = attempt ?? { count: 0, windowStart: now, lockedUntil: 0 };
      attempt.count += 1;
      if (attempt.count >= LOGIN_MAX_ATTEMPTS) {
        attempt.count = 0;
        attempt.lockedUntil = now + LOGIN_WINDOW_MS;
      }
      loginAttempts.set(ip, attempt);
      return reply.code(401).send({ error: "Identifiants invalides." });
    }
    loginAttempts.delete(ip);
    const token = sessions.create(data);
    // `Secure` UNIQUE derrière le proxy TLS (Caddy pose X-Forwarded-Proto :
    // https) — un cookie Secure servi en HTTP pur ne serait jamais renvoyé.
    const behindTls = (req.headers["x-forwarded-proto"] ?? "").includes("https");
    reply.header("set-cookie", sessionCookieHeader(token, behindTls && !!config.trustProxy));
    return { ok: true };
  });

  app.post("/api/v1/auth/logout", async (req, reply) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    sessions.destroy(cookies[SESSION_COOKIE] ?? "");
    reply.header("set-cookie", `${SESSION_COOKIE}=; Path=/; Max-Age=0`);
    return { ok: true };
  });

  // Garde d'auth TOUJOURS active : il y a toujours au moins un admin.
  app.addHook("preHandler", async (req, reply) => {
    const u = req.url.split("?")[0] ?? "";
    // Seuls /auth/status (GET) et /auth/login (POST) sont publics.
    if (u === "/api/v1/auth/status" && req.method === "GET") return;
    if (u === "/api/v1/auth/login" && req.method === "POST") return;
    if (!u.startsWith("/api/v1/")) return;
    const me = authed(req);
    if (!me) {
      return reply.code(401).send({ error: "Authentification requise." });
    }
    // Zone ADMIN (CRUD comptes) : session ADMIN uniquement — l'admin est pur
    // (il gère les comptes, il n'a aucune donnée athlète/connexion à lui).
    if (u.startsWith("/api/v1/admin") && !me.isAdmin) {
      return reply.code(403).send({ error: "Réservé à l'administration." });
    }
    // L'admin est pur : les écrans coach (connexions, athlètes, gouvernance)
    // ne le concernent PAS — 403 structurel (jamais de donnée à lui). Sa
    // session ne touche que /auth/* (« Ma sécurité »), /instance (bande
    // brouillon) et /admin/*.
    if (
      me.isAdmin &&
      !u.startsWith("/api/v1/auth") &&
      u !== "/api/v1/instance" &&
      !u.startsWith("/api/v1/admin")
    ) {
      return reply
        .code(403)
        .send({ error: "L'admin ne gère pas de données — écrans coach réservés." });
    }
  });

  // --- Profil & auto-service (« Ma sécurité ») ----------------------------
  app.get("/api/v1/auth/me", async (req) => {
    const me = authed(req)!;
    const c = coaches.getById(me.coachId);
    return {
      username: me.username,
      isAdmin: me.isAdmin,
      mfaRequired: c?.mfaRequired ?? false,
      hasMcpKey: c?.hasMcpKey ?? false,
      mcpKeyCreatedAt: c?.mcpKeyCreatedAt ?? null,
    };
  });

  // Changement de mot de passe AUTO-SERVICE : le mdp actuel est exigé.
  app.post("/api/v1/auth/password", async (req, reply) => {
    const me = authed(req)!;
    const body = z.object({ current: z.string().min(1), next: z.string().min(8) }).parse(req.body);
    try {
      coaches.changePassword(me.coachId, body.current, body.next);
      return { ok: true };
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // Activation/ré-enrôlement MFA : le secret est retourné UNE SEULE FOIS.
  app.post("/api/v1/auth/mfa", async (req) => {
    const me = authed(req)!;
    const r = coaches.resetTotp(me.coachId);
    return { ok: true, totpSecret: r.totpSecret, totpUri: r.totpUri };
  });

  // Réinitialisation de SA clé MCP : retournée UNE SEULE FOIS (l'ancienne
  // est immédiatement morte — lookup par SHA-256).
  app.post("/api/v1/auth/mcp-key", async (req) => {
    const me = authed(req)!;
    const r = coaches.resetMcpKey(me.coachId);
    return { ok: true, mcpApiKey: r.mcpApiKey };
  });

  // --- Instance courante (UI : bande « instance brouillon ») -------------
  app.get("/api/v1/instance", async () => ({
    instance,
    dbPath: selectDbPath(config),
    mockDbPath: config.mockDbPath,
  }));

  // --- Catalogue connecteurs (pour le formulaire dynamique) --------------
  app.get("/api/v1/connectors", async () => {
    return registry.list().map((c) => ({
      id: c.id,
      label: c.label,
      authSchema: c.authSchema,
      // Brouillon actif pour cette source (clé env — autorité UNIQUE) : la
      // carte l'affiche. Au moins une clé ON ⇒ la session opère sur
      // l'instance brouillon dédiée (selectDbPath) : les artefacts de
      // brouillon ne polluent jamais l'instance réelle.
      mockActive: config.mock?.[c.id] ?? false,
    }));
  });

  // --- Connexions plateformes (Zone 1 — SCOPÉES au coach de session) -----
  /**
   * Garmin : une connexion ORPHELINÉE (aucun compte lié) ne doit plus
   * référencer de personne — le libellé est normalisé selon le MODE
   * (dérivé de la forme des credentials, Zone 1) : SSO → `Garmin — SSO`,
   * clé API → `Garmin — clé API`.
   * Normalisation à la LECTURE : couvre aussi les orphelins créés AVANT
   * cette règle (le re-liage remet l'alias de la fiche courante ; voir
   * POST /athletes/:id/links).
   *
   * Libellé NEUTRE d'une connexion ORPHELINÉE : dérivé du MODE.
   */
  function garminOrphanLabel(connectionId: string): string {
    try {
      const creds = loadConnectionCredentials(db, config.masterKey, connectionId);
      const isSso = !!(creds.username && creds.password) && !creds.api_key;
      return isSso ? "Garmin — SSO" : "Garmin — clé API";
    } catch {
      return "Garmin — clé API";
    }
  }

  function neutralizeOrphanGarminLabels(): void {
    const rows = db.raw
      .prepare(
        `SELECT pc.id, pc.label
         FROM platform_connections pc
         WHERE pc.source = 'garmin'
           AND NOT EXISTS (
             SELECT 1
             FROM platform_accounts pa
             WHERE pa.connection_id = pc.id
           )`,
      )
      .all() as { id: string; label: string }[];
    for (const row of rows) {
      const target = garminOrphanLabel(row.id);
      if (row.label !== target) {
        db.raw.prepare("UPDATE platform_connections SET label = ? WHERE id = ?").run(target, row.id);
      }
    }
  }

  app.get("/api/v1/connections", async (req) => {
    const me = authed(req)!;
    neutralizeOrphanGarminLabels();
    // Le drapeau `mock` distingue visuellement les connexions BROUILLON
    // (fausse API en mémoire) des OFFICIELLES : l'autorité UNIQUE est la clé
    // env par source (clé OFF ⇒ aucune connexion n'est en brouillon).
    return db.raw
      .prepare(
        "SELECT id, source, label, last_sync_at, last_sync_error, created_at FROM platform_connections WHERE coach_id = ? ORDER BY created_at",
      )
      .all(me.coachId)
      .map((row) => {
        const r = row as {
          id: string;
          source: string;
          label: string;
          last_sync_at: number | null;
          last_sync_error: string | null;
          created_at: number;
        };
        const connector = registry.get(r.source as SourceId);
        return { ...r, mock: connector.isMockConnection?.() ?? false };
      });
  });

  const connectionSchema = z.object({
    source: z.enum(["nolio", "trainheroic", "garmin"]),
    label: z.string().min(1),
    credentials: z.record(z.string(), z.string()),
  });

  app.post("/api/v1/connections", async (req, reply) => {
    const me = authed(req)!;
    const body = connectionSchema.parse(req.body);
    // Porte brouillon : `mock://…` n'est utilisable QUE lorsque la clé env
    // de la source est ON — sinon la connexion ne pourrait être ni officielle
    // (URL invalide) ni brouillon (désactivé) : refus explicite.
    const usesMockUrl = Object.values(body.credentials).some((v) => v.startsWith("mock://"));
    if (usesMockUrl && !(config.mock?.[body.source] ?? false)) {
      return reply.code(400).send({
        error: `« mock://… » n'est utilisable que lorsque le brouillon est actif pour ${body.source} (clé HALEX_MOCK_${body.source.toUpperCase()}).`,
      });
    }
    const id = randomUUID();
    const ciphertext = encryptCredentials(body.credentials, config.masterKey);
    db.raw
      .prepare("INSERT INTO platform_connections (id, coach_id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, me.coachId, body.source, body.label, ciphertext, Date.now());
    // Vérification AUTOMATIQUE à la création : plus de bouton « Tester » ni
    // « Vérifier » séparés — le sync (listAccounts) prouve que les
    // credentials fonctionnent ET découvre les comptes d'office. Le
    // résultat remonte dans la réponse (l'UI l'affiche) ; en échec, la
    // connexion persiste (re-vérifiable depuis l'écran Athlètes).
    let check: { ok: true; accounts: number } | { ok: false; error: string };
    try {
      const result = await sync.syncConnection(id, body.credentials);
      check = { ok: true, accounts: result.accounts };
    } catch (e) {
      check = { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
    return { id, source: body.source, label: body.label, check };
  });

  app.post("/api/v1/connections/:id/sync", async (req) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const conn = db.raw
      .prepare("SELECT coach_id FROM platform_connections WHERE id = ?")
      .get(id) as { coach_id: string } | undefined;
    if (!conn || conn.coach_id !== me.coachId) throw new Error("Connexion introuvable.");
    try {
      const creds = loadConnectionCredentials(db, config.masterKey, id);
      const result = await sync.syncConnection(id, creds);
      return result;
    } catch (e) {
      // Une erreur de connecteur (réseau, auth, quota) ne doit pas devenir un
      // 500 opaque : le message lisible remonte à l'UI.
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Comptes *découverts* de la connexion (IDs internes ; le nom externe
  // est affiché en Zone 1 uniquement). La liaison ATH-XXX utilise ces IDs.
  app.get("/api/v1/connections/:id/accounts", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const conn = db.raw
      .prepare("SELECT coach_id FROM platform_connections WHERE id = ?")
      .get(id) as { coach_id: string } | undefined;
    if (!conn || conn.coach_id !== me.coachId) {
      return reply.code(404).send({ error: "Connexion introuvable." });
    }
    const rows = db.raw
      .prepare("SELECT id, external_name FROM platform_accounts WHERE connection_id = ? ORDER BY external_name")
      .all(id) as { id: string; external_name: string }[];
    return rows.map((r) => ({ id: r.id, label: r.external_name }));
  });

  // Suppression d'une connexion (cascade : comptes → liens).
  app.delete("/api/v1/connections/:id", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const exists = db.raw
      .prepare("SELECT coach_id FROM platform_connections WHERE id = ?")
      .get(id) as { coach_id: string } | undefined;
    if (!exists || exists.coach_id !== me.coachId) {
      return reply.code(404).send({ error: "Connexion introuvable." });
    }
    db.raw.prepare("DELETE FROM platform_connections WHERE id = ?").run(id);
    return { ok: true };
  });

  // Comptes découverts mais NON liés à aucun ATH-XXX (liaison prioritaire).
  app.get("/api/v1/links/available", async (req) => {
    const me = authed(req)!;
    neutralizeOrphanGarminLabels();
    return db.raw
      .prepare(
        `SELECT pa.id, pa.external_name, pa.source, pc.id AS connection_id, pc.label AS connection_label
         FROM platform_accounts pa
         JOIN platform_connections pc ON pc.id = pa.connection_id
         WHERE pc.coach_id = ? AND NOT EXISTS (
           SELECT 1 FROM athlete_links l WHERE l.platform_account_id = pa.id
         )
         ORDER BY pa.source, pa.external_name`,
      )
      .all(me.coachId) as { id: string; external_name: string; source: string; connection_id: string; connection_label: string }[];
  });

  // --- Athlètes (référentiel privé — SCOPÉ au coach de session) -----------
  app.get("/api/v1/athletes", async (req) => {
    const me = authed(req)!;
    return db.raw
      .prepare(
        `SELECT a.id, a.real_name, a.alias, a.opaque_code, a.coach_notes, a.created_at,
                COALESCE((SELECT json_group_array(json_object('source', l.source)) FROM athlete_links l WHERE l.athlete_id = a.id), '[]') AS linked,
                COALESCE((SELECT json_group_array(json_object('source', l.source, 'name', pa.external_name,
                                                        'id', pa.id, 'link_id', l.id,
                                                        'connection_id', pa.connection_id,
                                                        'last_check_at', pa.last_check_at,
                                                        'last_check_ok', pa.last_check_ok))
                          FROM athlete_links l JOIN platform_accounts pa ON pa.id = l.platform_account_id
                          WHERE l.athlete_id = a.id), '[]') AS linked_accounts
         FROM athletes a WHERE a.coach_id = ? ORDER BY a.opaque_code`,
      )
      .all(me.coachId) as {
      id: string;
      real_name: string;
      alias: string;
      opaque_code: string;
      coach_notes: string | null;
      created_at: number;
      linked: string;
      linked_accounts: string;
    }[];
  });

  const athleteSchema = z.object({
    real_name: z.string().min(1),
    alias: z.string().min(1),
    coach_notes: z.string().optional(),
  });

  app.post("/api/v1/athletes", async (req, reply) => {
    const me = authed(req)!;
    const body = athleteSchema.parse(req.body);
    // Unicité du pseudo IA DANS LE RÉFÉRENTIEL DE CE COACH (insensible à la
    // casse) : chaque coach repart de SON ATH-001.
    const dup = db.raw
      .prepare("SELECT alias FROM athletes WHERE coach_id = ? AND LOWER(TRIM(alias)) = LOWER(TRIM(?))")
      .get(me.coachId, body.alias.trim()) as { alias: string } | undefined;
    if (dup) {
      return reply.code(409).send({ error: `Ce pseudo IA est déjà utilisé par la fiche ${dup.alias}.` });
    }
    const id = randomUUID();
    const opaqueCode = nextOpaqueCode(db.raw, me.coachId);
    db.raw
      .prepare("INSERT INTO athletes (id, coach_id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, me.coachId, body.real_name, body.alias, opaqueCode, body.coach_notes ?? null, Date.now());
    return { id, opaqueCode, alias: body.alias };
  });

  app.patch("/api/v1/athletes/:id", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const owned = db.raw
      .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string } | undefined;
    if (!owned) return reply.code(404).send({ error: "Fiche introuvable." });
    const body = z.object({ alias: z.string().min(1), coach_notes: z.string().nullable() }).parse(req.body);
    const dup = db.raw
      .prepare("SELECT id FROM athletes WHERE coach_id = ? AND LOWER(TRIM(alias)) = LOWER(TRIM(?)) AND id != ?")
      .get(me.coachId, body.alias.trim(), id) as { id: string } | undefined;
    if (dup) {
      return reply.code(409).send({ error: "Ce pseudo IA est déjà utilisé par une autre fiche du référentiel." });
    }
    db.raw
      .prepare("UPDATE athletes SET alias = ?, coach_notes = ? WHERE id = ? AND coach_id = ?")
      .run(body.alias, body.coach_notes, id, me.coachId);
    return { ok: true };
  });

  app.delete("/api/v1/athletes/:id", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const owned = db.raw
      .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string } | undefined;
    if (!owned) return reply.code(404).send({ error: "Fiche introuvable." });
    db.raw.prepare("DELETE FROM athletes WHERE id = ? AND coach_id = ?").run(id, me.coachId);
    return { ok: true };
  });

  // --- Liaison de comptes (unification ATH-XXX) ----------------------------
  const linkSchema = z.object({ source: z.enum(["nolio", "trainheroic", "garmin"]), platform_account_id: z.string() });

  app.post("/api/v1/athletes/:id/links", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const owned = db.raw
      .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string } | undefined;
    if (!owned) return reply.code(404).send({ error: "Fiche introuvable." });
    const body = linkSchema.parse(req.body);
    // Garde : le compte de plateforme doit appartenir à CE coach (sinon la
    // liaison pointerait la donnée d'un autre — jamais).
    const conn = db.raw
      .prepare(
        `SELECT pc.id
         FROM platform_accounts pa
         JOIN platform_connections pc ON pc.id = pa.connection_id
         WHERE pa.id = ? AND pc.coach_id = ?`,
      )
      .get(body.platform_account_id, me.coachId) as { id: string } | undefined;
    if (!conn) return reply.code(404).send({ error: "Compte de plateforme introuvable." });
    // Garmin : 1 mode par athlète (clé API OU SSO — pas les deux). Le compte
    // est unique par connexion (clé = 1 compte ; SSO = le compte du login) :
    // si l'athlète a DÉJÀ un lien Garmin, la 2ᵉ liaison (de l'autre mode) est
    // refusée — le coach doit d'abord délier l'existant.
    if (body.source === "garmin") {
      const existing = db.raw
        .prepare("SELECT id FROM athlete_links WHERE athlete_id = ? AND source = 'garmin'")
        .get(id) as { id: string } | undefined;
      if (existing) {
        return reply.code(409).send({
          error:
            "Cet athlète a déjà un compte Garmin lié (clé API ou SSO) — un seul mode par athlète. Déliez d'abord l'existant.",
        });
      }
    }
    const idLink = randomUUID();
    db.raw
      .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
      .run(idLink, id, body.source, body.platform_account_id, Date.now());
    // Statut initialisé D'OFFICE : le compte vient de la liste découverte
    // (donc présent côté plateforme sous ces identifiants) — plus de bouton
    // « Vérifier » par compte : la pastille naît verte, et le sync suivant
    // (écran Athlètes) la rafraîchit (présence re-confirmée ou absence).
    db.raw
      .prepare("UPDATE platform_accounts SET last_check_at = ?, last_check_ok = 1 WHERE id = ?")
      .run(Date.now(), body.platform_account_id);
    // Garmin (1 mode par athlète) : le libellé de la connexion suit le
    // PROPRIÉTAIRE COURANT — la fiche à qui le compte est rattaché.
    if (body.source === "garmin") {
      const aliasRow = db.raw
        .prepare("SELECT alias FROM athletes WHERE id = ?")
        .get(id) as { alias: string } | undefined;
      const connRow = db.raw
        .prepare("SELECT connection_id FROM platform_accounts WHERE id = ?")
        .get(body.platform_account_id) as { connection_id: string } | undefined;
      if (aliasRow && connRow) {
        db.raw
          .prepare("UPDATE platform_connections SET label = ? WHERE id = ? AND source = 'garmin'")
          .run(`Garmin — ${aliasRow.alias}`, connRow.connection_id);
      }
    }
    return { id: idLink, source: body.source, platform_account_id: body.platform_account_id };
  });

  app.delete("/api/v1/athletes/:id/links/:linkId", async (req, reply) => {
    const me = authed(req)!;
    const { id, linkId } = req.params as { id: string; linkId: string };
    const owned = db.raw
      .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string } | undefined;
    if (!owned) return reply.code(404).send({ error: "Fiche introuvable." });
    // La liaison avant retrait : pour Garmin, le libellé de la connexion doit
    // perdre l'alias de l'athlète dès que le compte devient orphelin (clé API
    // ou SSO) — il n'est plus à personne.
    const link = db.raw
      .prepare("SELECT source, platform_account_id FROM athlete_links WHERE id = ? AND athlete_id = ?")
      .get(linkId, id) as { source: string; platform_account_id: string } | undefined;
    db.raw.prepare("DELETE FROM athlete_links WHERE id = ? AND athlete_id = ?").run(linkId, id);
    if (link && link.source === "garmin") {
      const stillLinked = db.raw
        .prepare("SELECT COUNT(*) c FROM athlete_links WHERE platform_account_id = ?")
        .get(link.platform_account_id) as { c: number };
      if (stillLinked.c === 0) {
        const connRow = db.raw
          .prepare("SELECT connection_id FROM platform_accounts WHERE id = ?")
          .get(link.platform_account_id) as { connection_id: string } | undefined;
        if (connRow) {
          db.raw
            .prepare("UPDATE platform_connections SET label = ? WHERE id = ? AND source = 'garmin'")
            .run(garminOrphanLabel(connRow.connection_id), connRow.connection_id);
        }
      }
    }
    return { ok: true };
  });

  // --- Gouvernance & confidentialité (SCOPÉ au coach de session) -----------
  app.get("/api/v1/privacy", async (req, reply) => {
    const me = authed(req)!;
    const q = z.object({
      scope: z.enum(["global", "athlete"]).default("global"),
      athlete_id: z.string().optional(),
    }).parse(req.query as Record<string, unknown>);
    if (q.scope === "athlete" && !q.athlete_id) throw new Error("athlete_id requis.");
    if (q.scope === "athlete") {
      const owned = db.raw
        .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
        .get(q.athlete_id, me.coachId) as { id: string } | undefined;
      if (!owned) return reply.code(404).send({ error: "Athlète introuvable." });
    }
    const policy = new PolicyService(db, me.coachId);
    const states = policy.listForView({ scope: q.scope, athleteId: q.athlete_id });
    return states;
  });

  const exposureSchema = z.object({
    scope: z.enum(["global", "athlete"]),
    athlete_id: z.string().optional(),
    source: z.string(),
    field_key: z.string(),
    is_exposed: z.union([z.literal(0), z.literal(1)]),
    acknowledged: z.boolean().optional(),
  });

  app.post("/api/v1/privacy", async (req, reply) => {
    const me = authed(req)!;
    const body = exposureSchema.parse(req.body);
    // Échouer BRUYAMMENT au lieu d'écrire une surcharge orpheline
    // (`athlete_id` NULL) que la lecture ignorerait silencieusement.
    if (body.scope === "athlete" && !body.athlete_id) {
      return reply.code(400).send({ error: "athlete_id requis pour un scope athlète." });
    }
    const policy = new PolicyService(db, me.coachId);
    if (body.scope === "athlete") {
      const owned = db.raw
        .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
        .get(body.athlete_id, me.coachId) as { id: string } | undefined;
      if (!owned) return reply.code(404).send({ error: "Athlète introuvable." });
    }
    try {
      policy.setExposure({
        scope: body.scope,
        athleteId: body.athlete_id,
        source: body.source,
        fieldKey: body.field_key,
        isExposed: body.is_exposed,
        acknowledged: body.acknowledged,
      });
      return { ok: true };
    } catch (e) {
      if (e instanceof SensitiveFieldError) {
        return { ok: false, requiresAcknowledgement: true, error: e.message };
      }
      throw e;
    }
  });

  // --- Prévisualisation « Ce que voit l'IA » (pare-feu MCP) ---------------
  app.get("/api/v1/preview", async (req, reply) => {
    const me = authed(req)!;
    const q = z
      .object({
        athlete_id: z.string(),
        view: z.enum(["athletes", "workouts", "metrics", "manifest"]).default("workouts"),
        source: z.string().default("all"),
        start_date: z.string().optional(),
        end_date: z.string().optional(),
        days: z.coerce.number().int().min(1).max(90).default(14),
        summary_only: z.coerce.boolean().default(true),
      })
      .parse(req.query as Record<string, unknown>);
    const athlete = db.raw
      .prepare("SELECT opaque_code FROM athletes WHERE id = ? AND coach_id = ?")
      .get(q.athlete_id, me.coachId) as { opaque_code: string } | undefined;
    if (!athlete) throw new Error("Athlète introuvable.");
    // Le pare-feu lit en DIRECT (LIVE) : il a besoin de la master key
    // (déchiffrement des credentials, Zone 1).
    const filter = new PrivacyFilter(db, config.masterKey, me.coachId);
    const code = athlete.opaque_code;
    const today = new Date().toISOString().slice(0, 10);
    const start = q.start_date ?? new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    if (q.view === "athletes") {
      return filter.listAthletes();
    }
    if (q.view === "workouts") {
      const r = await filter.getWorkouts({ opaqueCode: code, source: q.source, startDate: start, endDate: q.end_date ?? today, summaryOnly: q.summary_only });
      return r.ok ? r.data : { note: r.note };
    }
    if (q.view === "metrics") {
      const r = await filter.getMetrics({ opaqueCode: code, source: q.source, days: q.days });
      return r.ok ? r.data : { note: r.note };
    }
    const r = filter.getPrivacyManifest(code);
    return r.ok ? r.data : { note: r.note };
  });

  // --- Administration (session ADMIN uniquement) ---------------------------
  //   L'admin gère les COMPTES : création (clé MCP + OTP générés une seule
  //   fois), réinitialisations, activer/désactiver, supprimer (CASCADE).
  //   Jamais de donnée athlète/connexion ici — l'isolation est structurelle.
  app.get("/api/v1/admin/coaches", async () => coaches.listCoaches());

  const createCoachSchema = z.object({
    username: z.string().min(2).max(64),
    display_name: z.string().min(1),
    password: z.string().min(8),
    is_admin: z.boolean().optional(),
    mfa_required: z.boolean().optional(),
  });

  app.post("/api/v1/admin/coaches", async (req, reply) => {
    const body = createCoachSchema.parse(req.body);
    try {
      const r = coaches.create({
        username: body.username,
        displayName: body.display_name,
        password: body.password,
        isAdmin: body.is_admin ?? false,
        mfaRequired: body.mfa_required ?? true,
      });
      // `mcpApiKey` / `totpSecret` (+ URI `otpauth://`) : affichés UNE SEULE
      // FOIS — jamais re-téléchargeables (le plaintext n'est jamais stocké).
      return r;
    } catch (e) {
      return reply.code(409).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // Réinitialisation de la clé MCP d'un coach : retournée UNE SEULE FOIS.
  app.post("/api/v1/admin/coaches/:id/mcp-key", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return coaches.resetMcpKey(id);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // Ré-enrôlement TOTP d'un coach : secret retourné UNE SEULE FOIS.
  app.post("/api/v1/admin/coaches/:id/totp", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      return coaches.resetTotp(id);
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post("/api/v1/admin/coaches/:id/password", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ next: z.string().min(8) }).parse(req.body);
    try {
      coaches.resetPassword(id, body.next);
      return { ok: true };
    } catch (e) {
      return reply.code(404).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  app.post("/api/v1/admin/coaches/:id/active", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ is_active: z.boolean() }).parse(req.body);
    try {
      coaches.setActive(id, body.is_active, true);
      return { ok: true };
    } catch (e) {
      return reply.code(409).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // Suppression d'un compte (CASCADE : ses athlètes, connexions, politiques).
  app.delete("/api/v1/admin/coaches/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    try {
      coaches.deleteCoach(id, true);
      return { ok: true };
    } catch (e) {
      return reply.code(409).send({ error: e instanceof Error ? e.message : String(e) });
    }
  });

  // --- MCP Streamable HTTP (optionnel) ------------------------------------
  if (config.mcpHttpEnabled) {
    app.log.info(
      "MCP HTTP active : la clé Bearer est l'IDENTITÉ du coach (recherche par SHA-256 — le plaintext n'est jamais stocké).",
    );
    // Un transport par session MCP : `initialize` (sans Mcp-Session-Id) en
    // crée un, les frames suivantes sont routées par l'en-tête Mcp-Session-Id.
    const mcpSessions = new Map<string, StreamableHTTPServerTransport>();
    app.route({
      url: "/mcp",
      method: ["POST", "GET", "DELETE"],
      handler: async (req, reply) => {
        // La clé est TOUJOURS requise : elle IDENTIFIE le coach. Un compte
        // désactivé est refusé (401, pas de distinction).
        const provided = req.headers.authorization ?? "";
        const key = provided.startsWith("Bearer ") ? provided.slice("Bearer ".length) : "";
        const coach = key ? coaches.lookupByMcpKey(key) : undefined;
        if (!coach || coach.is_active !== 1) {
          return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "Clé MCP invalide." });
        }
        const coachId = coach.id;
        // La réponse est écrite directement par le transport (pas de reply
        // Fastify) : on tient les bruts Node.
        const rawReq = req.raw as unknown as import("node:http").IncomingMessage;
        const rawRes = reply.raw as unknown as import("node:http").ServerResponse;
        const headerSession = (req.headers["mcp-session-id"] as string | undefined) ?? undefined;

        if (req.method === "POST" && !headerSession) {
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
          });
          // Instances SCOPÉES à CE coach : l'agent de A ne voit que les
          // ATH-XXX de A (référentiel, politique, passthrough compris).
          const server = createHalexMcpServer(
            new PrivacyFilter(db, config.masterKey, coachId),
            new Planner(db, config.masterKey, coachId),
            new PassthroughGateway(db, config.masterKey, coachId),
            new HistoryReader(db, config.masterKey, coachId),
          );
          await server.connect(transport);
          transport.onclose = () => {
            const id = transport.sessionId;
            if (id) mcpSessions.delete(id);
          };
          await transport.handleRequest(rawReq, rawRes, req.body as never);
          const id = transport.sessionId;
          if (id) mcpSessions.set(id, transport);
          return;
        }

        const session = headerSession ? mcpSessions.get(headerSession) : undefined;
        if (!session) {
          reply.code(404).send({
            jsonrpc: "2.0",
            id: null,
            error: { code: -32001, message: "Session not found" },
          });
          return;
        }
        await session.handleRequest(rawReq, rawRes, req.method === "POST" ? (req.body as never) : undefined);
      },
    });
  }

  return app;
}

/** Prochain code opaque DANS LE RÉFÉRENTIEL DE CE COACH (`ATH-XXX`). */
function nextOpaqueCode(raw: import("better-sqlite3").Database, coachId: string): string {
  const row = raw
    .prepare("SELECT MAX(CAST(SUBSTR(opaque_code, 5) AS INTEGER)) AS max FROM athletes WHERE coach_id = ?")
    .get(coachId) as { max: number | null } | undefined;
  const next = (row?.max ?? 0) + 1;
  return `ATH-${String(next).padStart(3, "0")}`;
}

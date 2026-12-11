import Fastify, { LogController } from "fastify";
import fastifyStatic from "@fastify/static";
import crypto, { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { mockModeOf, selectDbPath, type Config } from "./config.js";
import { openDb } from "./db/client.js";
import { PolicyService, SensitiveFieldError } from "./privacy/policy-service.js";
import { PrivacyFilter } from "./privacy/filter.js";
import { SyncOrchestrator, loadConnectionCredentials } from "./sync/orchestrator.js";
import { Planner } from "./planner.js";
import { PassthroughGateway } from "./passthrough.js";
import { registry } from "./connectors/registry.js";
import { encryptCredentials } from "./crypto/vault.js";
import { createHalexMcpServer } from "./mcp/server.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { parseCookieHeader, sessionCookieHeader, SESSION_COOKIE } from "./auth/cookies.js";
import { SessionStore } from "./auth/session.js";
import { verifyTotp } from "./auth/totp.js";

/**
 * Application Fastify : UI Coach (serveur statique), API privées Zone 1
 * (exclusivement 127.0.0.1) et — option — MCP Streamable HTTP sur `/mcp`.
 *
 * Garde-fous : le bind est `127.0.0.1` par défaut (auto-hébergement locale) ;
 * l'API n'expose aucun secret (tokens masqués), et la prévisualisation
 * « Ce que voit l'IA » passe par le MÊME pare-feu que le MCP.
 */
export interface AppContext {
  config: Config;
  /** Instance courante : « mock » (brouillon, sandbox) ou « real ». */
  instance: "mock" | "real";
  db: ReturnType<typeof openDb>;
  policy: PolicyService;
  filter: PrivacyFilter;
  sync: SyncOrchestrator;
  planner: Planner;
  gateway: PassthroughGateway;
}

export async function createApp(config: Config): Promise<{ app: Awaited<ReturnType<typeof buildApp>>; ctx: AppContext }> {
  // Deux instances : au moins une clé brouillon ON ⇒ instance brouillon
  // dédiée (sandbox) ; sinon instance réelle (selectDbPath).
  const db = openDb(selectDbPath(config));
  const policy = new PolicyService(db);
  policy.seedGlobalDefaults();
  const filter = new PrivacyFilter(db, policy);
  const sync = new SyncOrchestrator(db, config.masterKey);
  const planner = new Planner(db, config.masterKey);
  const gateway = new PassthroughGateway(db, config.masterKey, policy);
  const ctx: AppContext = { config, db, policy, filter, sync, planner, gateway, instance: mockModeOf(config) ? "mock" : "real" };
  const app = await buildApp(ctx);
  return { app, ctx };
}

async function buildApp(ctx: AppContext) {
  const { config, db, policy, filter, sync, planner, gateway, instance } = ctx;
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

  // --- Authentification UI Coach (Zone 1) — optionnelle, pilotée par env ---
  //   HALEX_UI_PASSWORD    → toute l'API privée /api/v1/* exige une session ;
  //   HALEX_UI_TOTP_SECRET → + code MFA (TOTP, RFC 6238) au login ;
  //   HALEX_MCP_API_KEY   → clé Bearer du /mcp (plus bas).
  // Absentes = comportements d'origine (développement 127.0.0.1).
  const authEnabled = !!config.uiPassword;
  const mfaEnabled = !!config.uiTotpSecret;
  if (authEnabled) {
    app.log.info(
      mfaEnabled
        ? "Authentification UI active : mot de passe + MFA (TOTP)."
        : "Authentification UI active : mot de passe — MFA DÉSACTIVÉE (HALEX_UI_TOTP_SECRET absente).",
    );
  }
  const sessions = new SessionStore();
  const loginAttempts = new Map<string, { count: number; windowStart: number; lockedUntil: number }>();
  const LOGIN_WINDOW_MS = 10 * 60 * 1000; // 10 échecs / 10 min ⇒ 10 min de pause
  const LOGIN_MAX_ATTEMPTS = 10;

  // État public (l'UI en décide l'affichage du formulaire de login).
  app.get("/api/v1/auth/status", async (req) => {
    const cookies = parseCookieHeader(req.headers.cookie);
    return {
      authEnabled,
      mfaEnabled,
      authenticated: sessions.validate(cookies[SESSION_COOKIE]),
    };
  });

  const loginSchema = z.object({ password: z.string().min(1), totp: z.string().optional() });
  app.post("/api/v1/auth/login", async (req, reply) => {
    const ip = req.ip;
    const now = Date.now();
    let attempt = loginAttempts.get(ip);
    if (attempt && now - attempt.windowStart > LOGIN_WINDOW_MS) attempt = undefined; // fenêtre écoulee
    if (attempt?.lockedUntil && now < attempt.lockedUntil) {
      return reply.code(429).send({ error: "Trop de tentatives échouées — réessayez dans quelques minutes." });
    }
    const body = loginSchema.parse(req.body);
    // Comparaison en temps constant (SHA-256 → longueurs égales).
    const passwordOk = crypto.timingSafeEqual(
      crypto.createHash("sha256").update(body.password).digest(),
      crypto.createHash("sha256").update(config.uiPassword!).digest(),
    );
    const totpOk = !mfaEnabled || verifyTotp(config.uiTotpSecret!, body.totp ?? "");
    if (!passwordOk || !totpOk) {
      // Pas de distinction « mauvais mot de passe » / « mauvais code » :
      // un message unique. Compteur par IP (anti force brute LAN) : 10
      // échecs sur la fenêtre ⇒ pause forcée.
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
    const token = sessions.create();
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

  if (authEnabled) {
    app.addHook("preHandler", async (req, reply) => {
      const u = req.url.split("?")[0] ?? "";
      // Seuls /auth/status (GET) et /auth/login (POST) sont publics.
      if (u === "/api/v1/auth/status" && req.method === "GET") return;
      if (u === "/api/v1/auth/login" && req.method === "POST") return;
      if (!u.startsWith("/api/v1/")) return;
      const cookies = parseCookieHeader(req.headers.cookie);
      if (!sessions.validate(cookies[SESSION_COOKIE])) {
        reply.code(401).send({ error: "Authentification requise." });
      }
    });
  }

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
      mockActive: config.mock?.[c.id as "nolio" | "trainheroic"] ?? false,
    }));
  });

  // --- Connexions plateformes (Zone 1) ------------------------------------
  app.get("/api/v1/connections", async () => {
    // Le drapeau `mock` distingue visuellement les connexions BROUILLON
    // (fausse API en mémoire) des OFFICIELLES : l'autorité UNIQUE est la clé
    // env par source (clé OFF ⇒ aucune connexion n'est en brouillon).
    return db.raw
      .prepare("SELECT id, source, label, last_sync_at, last_sync_error, created_at FROM platform_connections ORDER BY created_at")
      .all()
      .map((row) => {
        const r = row as {
          id: string;
          source: string;
          label: string;
          last_sync_at: number | null;
          last_sync_error: string | null;
          created_at: number;
        };
        const connector = registry.get(r.source as "nolio" | "trainheroic");
        return { ...r, mock: connector.isMockConnection?.() ?? false };
      });
  });

  const connectionSchema = z.object({
    source: z.enum(["nolio", "trainheroic"]),
    label: z.string().min(1),
    credentials: z.record(z.string(), z.string()),
  });

  app.post("/api/v1/connections", async (req, reply) => {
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
      .prepare("INSERT INTO platform_connections (id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, body.source, body.label, ciphertext, Date.now());
    return { id, source: body.source, label: body.label };
  });

  app.post("/api/v1/connections/:id/test", async (req) => {
    const { id } = req.params as { id: string };
    const creds = loadConnectionCredentials(db, config.masterKey, id);
    const conn = db.raw.prepare("SELECT source FROM platform_connections WHERE id = ?").get(id) as
      | { source: string }
      | undefined;
    if (!conn) throw new Error("Connexion introuvable.");
    const connector = registry.get(conn.source as "nolio" | "trainheroic");
    try {
      await connector.testConnection(creds);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  app.post("/api/v1/connections/:id/sync", async (req) => {
    const { id } = req.params as { id: string };
    try {
      const creds = loadConnectionCredentials(db, config.masterKey, id);
      const result = await sync.syncConnection(id, creds);
      return result;
    } catch (e) {
      // Une erreur de connecteur (réseau, auth, quota) ne doit pas devenir un
      // 500 opaque : le message lisible remonte à l'UI (comme le /test).
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

  // Comptes *synchronisés* de la connexion (IDs internes ; le nom externe
  // est affiché en Zone 1 uniquement). La liaison ATH-XXX utilise ces IDs.
  app.get("/api/v1/connections/:id/accounts", async (req) => {
    const { id } = req.params as { id: string };
    const rows = db.raw
      .prepare("SELECT id, external_name FROM platform_accounts WHERE connection_id = ? ORDER BY external_name")
      .all(id) as { id: string; external_name: string }[];
    return rows.map((r) => ({ id: r.id, label: r.external_name }));
  });

  // Suppression d'une connexion (cascade : comptes → séances/métriques/liens).
  app.delete("/api/v1/connections/:id", async (req) => {
    const { id } = req.params as { id: string };
    const exists = db.raw.prepare("SELECT id FROM platform_connections WHERE id = ?").get(id) as
      | { id: string }
      | undefined;
    if (!exists) throw new Error("Connexion introuvable.");
    db.raw.prepare("DELETE FROM platform_connections WHERE id = ?").run(id);
    return { ok: true };
  });

  // Comptes découverts mais NON liés à aucun ATH-XXX (liaison prioritaire).
  app.get("/api/v1/links/available", async () => {
    return db.raw
      .prepare(
        `SELECT pa.id, pa.external_name, pa.source, pc.label AS connection_label
         FROM platform_accounts pa
         JOIN platform_connections pc ON pc.id = pa.connection_id
         WHERE NOT EXISTS (
           SELECT 1 FROM athlete_links l WHERE l.platform_account_id = pa.id
         )
         ORDER BY pa.source, pa.external_name`,
      )
      .all() as { id: string; external_name: string; source: string; connection_label: string }[];
  });

  // --- Athlètes (référentiel privé) ----------------------------------------
  app.get("/api/v1/athletes", async () => {
    return db.raw
      .prepare(
        `SELECT a.id, a.real_name, a.alias, a.opaque_code, a.coach_notes, a.created_at,
                COALESCE((SELECT json_group_array(json_object('source', l.source)) FROM athlete_links l WHERE l.athlete_id = a.id), '[]') AS linked,
                COALESCE((SELECT json_group_array(json_object('source', l.source, 'name', pa.external_name))
                          FROM athlete_links l JOIN platform_accounts pa ON pa.id = l.platform_account_id
                          WHERE l.athlete_id = a.id), '[]') AS linked_accounts
         FROM athletes a ORDER BY a.opaque_code`,
      )
      .all() as {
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
    const body = athleteSchema.parse(req.body);
    // Unicité du pseudo IA dans le référentiel (insensible à la casse).
    const dup = db.raw
      .prepare("SELECT alias FROM athletes WHERE LOWER(TRIM(alias)) = LOWER(TRIM(?))")
      .get(body.alias.trim()) as { alias: string } | undefined;
    if (dup) {
      return reply.code(409).send({ error: `Ce pseudo IA est déjà utilisé par la fiche ${dup.alias}.` });
    }
    const id = randomUUID();
    const opaqueCode = nextOpaqueCode(db.raw);
    db.raw
      .prepare("INSERT INTO athletes (id, real_name, alias, opaque_code, coach_notes, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, body.real_name, body.alias, opaqueCode, body.coach_notes ?? null, Date.now());
    return { id, opaqueCode, alias: body.alias };
  });

  app.patch("/api/v1/athletes/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const body = z.object({ alias: z.string().min(1), coach_notes: z.string().nullable() }).parse(req.body);
    const dup = db.raw
      .prepare("SELECT id FROM athletes WHERE LOWER(TRIM(alias)) = LOWER(TRIM(?)) AND id != ?")
      .get(body.alias.trim(), id) as { id: string } | undefined;
    if (dup) {
      return reply.code(409).send({ error: "Ce pseudo IA est déjà utilisé par une autre fiche du référentiel." });
    }
    db.raw
      .prepare("UPDATE athletes SET alias = ?, coach_notes = ? WHERE id = ?")
      .run(body.alias, body.coach_notes, id);
    return { ok: true };
  });

  app.delete("/api/v1/athletes/:id", async (req) => {
    const { id } = req.params as { id: string };
    db.raw.prepare("DELETE FROM athletes WHERE id = ?").run(id);
    return { ok: true };
  });

  // --- Liaison de comptes (unification ATH-XXX) ----------------------------
  const linkSchema = z.object({ source: z.enum(["nolio", "trainheroic"]), platform_account_id: z.string() });

  app.post("/api/v1/athletes/:id/links", async (req) => {
    const { id } = req.params as { id: string };
    const body = linkSchema.parse(req.body);
    const idLink = randomUUID();
    db.raw
      .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, ?, ?, ?)")
      .run(idLink, id, body.source, body.platform_account_id, Date.now());
    return { id: idLink, source: body.source, platform_account_id: body.platform_account_id };
  });

  app.delete("/api/v1/athletes/:id/links/:linkId", async (req) => {
    const { id, linkId } = req.params as { id: string; linkId: string };
    db.raw.prepare("DELETE FROM athlete_links WHERE id = ? AND athlete_id = ?").run(linkId, id);
    return { ok: true };
  });

  // Vue d'ensemble des séances récentes par source (UI privée — Zone 1,
  // le nom réel est autorisé ici, jamais en Zone 2).
  app.get("/api/v1/athletes/:id/workouts", async (req) => {
    const { id } = req.params as { id: string };
    const q = z.object({ days: z.coerce.number().int().min(1).max(90).default(14) }).parse(req.query as Record<string, unknown>);
    const startIso = new Date(Date.now() - q.days * 86400000).toISOString().slice(0, 10);
    const rows = db.raw
      .prepare(
        `SELECT w.date, w.title, w.source, w.duration_min,
                a.external_name AS external_name_brut
         FROM workouts w
         JOIN platform_accounts a ON a.id = w.platform_account_id
         JOIN athlete_links l ON l.platform_account_id = a.id
         WHERE l.athlete_id = ? AND w.date >= ?
         ORDER BY w.date DESC
         LIMIT 30`,
      )
      .all(id, startIso) as { date: string; title: string; source: string; duration_min: number | null }[];
    return rows;
  });

  // --- Gouvernance & confidentialité ---------------------------------------
  app.get("/api/v1/privacy", async (req) => {
    const q = z.object({
      scope: z.enum(["global", "athlete"]).default("global"),
      athlete_id: z.string().optional(),
    }).parse(req.query as Record<string, unknown>);
    if (q.scope === "athlete" && !q.athlete_id) throw new Error("athlete_id requis.");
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
    const body = exposureSchema.parse(req.body);
    // Échouer BRUYAMMENT au lieu d'écrire une surcharge orpheline
    // (`athlete_id` NULL) que la lecture ignorerait silencieusement.
    if (body.scope === "athlete" && !body.athlete_id) {
      return reply.code(400).send({ error: "athlete_id requis pour un scope athlète." });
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
  app.get("/api/v1/preview", async (req) => {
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
      .prepare("SELECT opaque_code FROM athletes WHERE id = ?")
      .get(q.athlete_id) as { opaque_code: string } | undefined;
    if (!athlete) throw new Error("Athlète introuvable.");
    const code = athlete.opaque_code;
    const today = new Date().toISOString().slice(0, 10);
    const start = q.start_date ?? new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    if (q.view === "athletes") {
      return filter.listAthletes();
    }
    if (q.view === "workouts") {
      const r = filter.getWorkouts({ opaqueCode: code, source: q.source, startDate: start, endDate: q.end_date ?? today, summaryOnly: q.summary_only });
      return r.ok ? r.data : { note: r.note };
    }
    if (q.view === "metrics") {
      const r = filter.getMetrics({ opaqueCode: code, source: q.source, days: q.days });
      return r.ok ? r.data : { note: r.note };
    }
    const r = filter.getPrivacyManifest(code);
    return r.ok ? r.data : { note: r.note };
  });

  // --- MCP Streamable HTTP (optionnel) ------------------------------------
  if (config.mcpHttpEnabled) {
    if (config.mcpApiKey) {
      app.log.info("MCP HTTP PROTÉGÉ : HALEX_MCP_API_KEY active (en-tête `Authorization: Bearer <clé>`).");
    } else {
      app.log.warn(
        "MCP HTTP SANS CLÉ : HALEX_MCP_API_KEY absente — /mcp est interrogeable par toute la " +
          "LAN (données anonymisées, mais restreignez si besoin : posez la clé dans le .env).",
      );
    }
    // Un transport par session MCP : `initialize` (sans Mcp-Session-Id) en crée
    // un, les frames suivantes sont routées par l'en-tête Mcp-Session-Id.
    const sessions = new Map<string, StreamableHTTPServerTransport>();
    app.route({
      url: "/mcp",
      method: ["POST", "GET", "DELETE"],
      handler: async (req, reply) => {
        // Clé optionnelle (HALEX_MCP_API_KEY) : `Authorization: Bearer <clé>`
        // sur TOUS les frames (POST/GET/DELETE). Comparaison en temps
        // constant. Sans effet sur le MCP STDIO (processus local).
        if (config.mcpApiKey) {
          const provided = req.headers.authorization ?? "";
          const expected = `Bearer ${config.mcpApiKey}`;
          const ok = crypto.timingSafeEqual(
            crypto.createHash("sha256").update(provided).digest(),
            crypto.createHash("sha256").update(expected).digest(),
          );
          if (!ok) {
            return reply.code(401).header("WWW-Authenticate", "Bearer").send({ error: "Clé MCP invalide." });
          }
        }
        // La réponse est écrite directement par le transport (pas de reply Fastify).
        const rawReq = req.raw as unknown as import("node:http").IncomingMessage;
        const rawRes = reply.raw as unknown as import("node:http").ServerResponse;
        const headerSession = (req.headers["mcp-session-id"] as string | undefined) ?? undefined;

        if (req.method === "POST" && !headerSession) {
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
          });
          const server = createHalexMcpServer(filter, planner, gateway);
          await server.connect(transport);
          transport.onclose = () => {
            const id = transport.sessionId;
            if (id) sessions.delete(id);
          };
          await transport.handleRequest(rawReq, rawRes, req.body as never);
          const id = transport.sessionId;
          if (id) sessions.set(id, transport);
          return;
        }

        const session = headerSession ? sessions.get(headerSession) : undefined;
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

function nextOpaqueCode(raw: { prepare: (s: string) => { get: () => { max: number | null } | undefined } }): string {
  const row = raw
    .prepare("SELECT MAX(CAST(SUBSTR(opaque_code, 5) AS INTEGER)) AS max FROM athletes")
    .get() as { max: number | null } | undefined;
  const next = (row?.max ?? 0) + 1;
  return `ATH-${String(next).padStart(3, "0")}`;
}

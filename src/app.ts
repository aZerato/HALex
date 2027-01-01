import Fastify, { LogController, type FastifyRequest } from "fastify";
import fastifyStatic from "@fastify/static";
import { randomBytes, createHash, randomUUID } from "node:crypto";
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
import { SyncOrchestrator, clearLiveTokens, loadConnectionCredentials, persistGarminRefreshOnly, persistQuickCoachToken, resolveLiveCredentials, seedLiveTokens } from "./sync/orchestrator.js";
import { Planner } from "./planner.js";
import { PassthroughGateway } from "./passthrough.js";
import { HistoryReader } from "./history.js";
import { registry } from "./connectors/registry.js";
import { ssoSessionTokens } from "./connectors/garmin/connector.js";
import { quickcoachCapturedToken, quickcoachSendLoginCode } from "./connectors/quickcoach/connector.js";
import type { SourceId } from "./connectors/contract.js";
import { encryptCredentials } from "./crypto/vault.js";
import { DEFAULT_SSO_ENDPOINTS, openSsoSession, type SsoTokens } from "./connectors/garmin/sso.js";
import { createHalexMcpServer } from "./mcp/server.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { parseCookieHeader, sessionCookieHeader, SESSION_COOKIE } from "./auth/cookies.js";
import { SessionStore, type SessionData } from "./auth/session.js";
import { detectPublicLang, escapePublicHtml, langSelectorHtml, LANG_SELECTOR_CSS, publicI18nScript, PUBLIC_PAGE_STRINGS, type PublicLang } from "./public-i18n.js";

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

  // --- Garmin SSO — LIEN TEMPORAIRE (mode « sans mot de passe ») -----------
  //   Le coach génère un code à usage unique (`POST /api/v1/athletes/:id/
  //   garmin-invite`) et l'envoie à l'athlète ; l'athlète ouvre
  //   `/garmin-link/<code>` (AUCUNE session requise), y saisit SON e-mail +
  //   mot de passe Garmin ; le serveur fait le flux SSO d'office (login +
  //   échange DI) puis JETTE l'e-mail + le mot de passe — seul le
  //   `refresh_token` DI est persisté (chiffré AES-256-GCM) : la session
  //   tient du rafraîchissement silencieux, sans re-login (cf.
  //   `resolveLiveCredentials`). Le code n'est JAMAIS stocké en clair
  //   (`code_hash` = SHA-256, comme la clé MCP) ; usage unique, TTL 30 min,
  //   3 tentatives de credentials.
  const sha256 = (v: string) => createHash("sha256").update(v).digest("hex");

  const inviteSchema = z.object({ username: z.string().min(3), password: z.string().min(4) });

  /**
   * Page publique du lien temporaire — standalone (pas de React, pas de
   * session) : le seul identifiant de la fiche montré est le pseudo
   * `ATH-XXX` (jamais le nom réel).
   */
  function garminLinkPage(alias: string | null, status: "active" | "invalid" | "expired" | "consumed" | "locked", lang: PublicLang): string {
    const s = PUBLIC_PAGE_STRINGS[lang];
    const safeAlias = escapePublicHtml(alias ?? "");
    const fill = (tpl: string) => tpl.split("{alias}").join(safeAlias);
    const stateKey =
      status === "active"
        ? "link.active"
        : status === "invalid"
          ? "link.invalid"
          : status === "expired"
            ? "link.expired"
            : status === "consumed"
              ? "link.consumed"
              : "link.locked";
    const body =
      status === "active"
        ? `
      <p data-i18n="link.active">${fill(s["link.active"])}</p>
      <form id="f" autocomplete="off">
        <label><span data-i18n="link.email">${s["link.email"]}</span>
          <input id="u" type="email" required />
        </label>
        <label><span data-i18n="link.password">${s["link.password"]}</span>
          <input id="p" type="password" required />
        </label>
        <button id="go" type="submit" data-i18n="link.connect">${s["link.connect"]}</button>
        <p id="err" hidden></p>
      </form>
      <p id="ok" class="ok" hidden></p>
      <div id="revoke" hidden>
        <p style="margin-top:1.2rem;color:#7d7a6e;font-size:0.8rem;" data-i18n="link.revokeNote">${s["link.revokeNote"]}</p>
        <code id="revokeurl" style="display:block;margin-top:0.4rem;word-break:break-all;color:#57b98a;font-size:0.8rem;"></code>
      </div>`
        : `
      <p data-i18n="${stateKey}">${fill(s[stateKey])}</p>
      <p data-i18n="link.newLink">${s["link.newLink"]}</p>`;
    return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${s["link.title"]}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: #0b0f14; color: #e9e4d6;
         font-family: "IBM Plex Sans", system-ui, sans-serif; }
  main { max-width: 30rem; margin: 10vh auto 0; padding: 0 1.5rem; }
  h1 { font-family: "Archivo", sans-serif; font-size: 1.4rem; font-weight: 800; letter-spacing: -0.02em; }
  .sub { color: #b9b4a5; font-size: 0.9rem; margin-bottom: 1.5rem; }
  .sub strong { color: #ff5a2b; font-family: "IBM Plex Mono", monospace; font-weight: 500; }
  label { display: block; font-family: "IBM Plex Mono", monospace; font-size: 0.7rem;
          text-transform: uppercase; letter-spacing: 0.12em; color: #7d7a6e;
          margin: 0.9rem 0 0.3rem; }
  input { width: 100%; padding: 0.6rem 0.7rem; background: #171e27; color: #e9e4d6;
          border: 1px solid #2a3542; border-radius: 0.25rem; font-size: 0.95rem; }
  input:focus { outline: none; border-color: #ff5a2b; }
  button { width: 100%; margin-top: 1.2rem; padding: 0.7rem; background: #ff5a2b; color: #0b0f14;
           border: none; border-radius: 0.25rem; font-weight: 700; font-size: 0.95rem; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: wait; }
  #err { color: #ff5a2b; font-size: 0.85rem; margin-top: 0.8rem; }
  #ok { color: #57b98a; font-size: 0.95rem; margin-top: 0.8rem; }
  p { line-height: 1.5; }
${LANG_SELECTOR_CSS}
</style>
</head>
<body>
  <main>
    <h1 data-i18n="link.title">${s["link.title"]}</h1>
    ${status === "active" ? `<p class="sub" data-i18n-html data-i18n="link.sub">${fill(s["link.sub"])}</p>` : ""}
    ${body}
    ${langSelectorHtml(lang)}
  </main>
  ${publicI18nScript("link.title", alias)}
  ${
    status === "active"
      ? `<script>
document.getElementById("f").addEventListener("submit", async (ev) => {
  ev.preventDefault();
  const err = document.getElementById("err");
  const ok = document.getElementById("ok");
  const btn = document.getElementById("go");
  const str = (k) => window.__HALEX_STR__(k);
  btn.disabled = true; btn.textContent = str("link.connecting");
  try {
    const r = await fetch(location.pathname, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: document.getElementById("u").value, password: document.getElementById("p").value }),
    });
    const b = await r.json().catch(() => ({}));
    if (r.ok) {
      document.getElementById("f").hidden = true;
      ok.hidden = false;
      ok.textContent = b.message || str("link.connected");
      if (b.revokeUrl) {
        const rv = document.getElementById("revoke");
        rv.hidden = false;
        document.getElementById("revokeurl").textContent = location.origin + b.revokeUrl;
      }
    } else {
      err.hidden = false;
      err.textContent = b.error || str("link.failed");
      btn.disabled = false; btn.textContent = str("common.retry");
    }
  } catch {
    err.hidden = false;
    err.textContent = str("common.network");
    btn.disabled = false; btn.textContent = str("common.retry");
  }
});
</script>`
      : ""
  }
</body>
</html>`;
  }

  /**
   * Page publique de RÉVOCATION Garmin SSO (auto-service, sans session) :
   * l'athlète ouvre `/garmin-revoke/<code>` et révoque l'accès à SON compte
   * Garmin. Ne montre QUE le pseudo `ATH-XXX` (jamais le nom réel).
   * États : `alias === null` = lien invalide ; `alreadyRevoked` = déjà révoqué
   * (le compte est ROUGE dans l'UI du coach) ; sinon = bouton de révocation.
   */
  function garminRevokePage(alias: string | null, alreadyRevoked: boolean, lang: PublicLang): string {
    const s = PUBLIC_PAGE_STRINGS[lang];
    const safeAlias = escapePublicHtml(alias ?? "");
    const fill = (tpl: string) => tpl.split("{alias}").join(safeAlias);
    const body = alias
      ? alreadyRevoked
        ? `
      <p data-i18n-html data-i18n="revoke.alreadySub">${fill(s["revoke.alreadySub"])}</p>
      <p data-i18n-html data-i18n="revoke.alreadyBody">${fill(s["revoke.alreadyBody"])}</p>`
        : `
      <p data-i18n-html data-i18n="revoke.pendingSub">${fill(s["revoke.pendingSub"])}</p>
      <p data-i18n-html data-i18n="revoke.pendingBody">${fill(s["revoke.pendingBody"])}</p>
      <button id="go" type="button" data-i18n="revoke.btn">${s["revoke.btn"]}</button>
      <p id="err" hidden></p>
      <p id="ok" class="ok" hidden></p>`
      : `<p data-i18n="revoke.invalid">${s["revoke.invalid"]}</p>`;
    return `<!doctype html>
<html lang="${lang}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${s["revoke.title"]}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; background: #0b0f14; color: #e9e4d6;
         font-family: "IBM Plex Sans", system-ui, sans-serif; }
  main { max-width: 30rem; margin: 10vh auto 0; padding: 0 1.5rem; }
  h1 { font-family: "Archivo", sans-serif; font-size: 1.4rem; font-weight: 800; letter-spacing: -0.02em; }
  .sub { color: #b9b4a5; font-size: 0.9rem; margin-bottom: 1.5rem; }
  .sub strong { color: #ff5a2b; font-family: "IBM Plex Mono", monospace; font-weight: 500; }
  button { width: 100%; margin-top: 1.2rem; padding: 0.7rem; background: #ff5a2b; color: #0b0f14;
           border: none; border-radius: 0.25rem; font-weight: 700; font-size: 0.95rem; cursor: pointer; }
  button:disabled { opacity: 0.6; cursor: wait; }
  #err { color: #ff5a2b; font-size: 0.85rem; margin-top: 0.8rem; }
  #ok { color: #57b98a; font-size: 0.95rem; margin-top: 0.8rem; }
  p { line-height: 1.5; }
${LANG_SELECTOR_CSS}
</style>
</head>
<body>
  <main>
    <h1 data-i18n="revoke.title">${s["revoke.title"]}</h1>
    ${body}
    ${langSelectorHtml(lang)}
  </main>
  ${publicI18nScript("revoke.title", alias)}
  ${
    alias && !alreadyRevoked
      ? `<script>
document.getElementById("go").addEventListener("click", async (ev) => {
  const btn = ev.currentTarget;
  const err = document.getElementById("err");
  const ok = document.getElementById("ok");
  const str = (k) => window.__HALEX_STR__(k);
  btn.disabled = true; btn.textContent = str("revoke.revoking");
  try {
    const r = await fetch(location.pathname, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    const b = await r.json().catch(() => ({}));
    if (r.ok) {
      ok.hidden = false;
      ok.textContent = b.message || str("revoke.done");
    } else {
      err.hidden = false;
      err.textContent = b.error || str("revoke.failed");
      btn.disabled = false; btn.textContent = str("common.retry");
    }
  } catch {
    err.hidden = false;
    err.textContent = str("common.network");
    btn.disabled = false; btn.textContent = str("common.retry");
  }
});
</script>`
      : ""
  }
</body>
</html>`;
  }

  app.get("/garmin-revoke/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    const row = db.raw
      .prepare("SELECT connection_id FROM garmin_revokes WHERE code_hash = ?")
      .get(sha256(code)) as { connection_id: string } | undefined;
    let alias: string | null = null;
    let alreadyRevoked = false;
    if (row) {
      const conn = db.raw
        .prepare("SELECT id, revoked_at FROM platform_connections WHERE id = ?")
        .get(row.connection_id) as { id: string; revoked_at: number | null } | undefined;
      if (conn) {
        alreadyRevoked = conn.revoked_at !== null;
        const a = db.raw
          .prepare(
            `SELECT a.alias
             FROM athlete_links l
             JOIN platform_accounts pa ON pa.id = l.platform_account_id
             JOIN athletes a ON a.id = l.athlete_id
             WHERE l.source = 'garmin' AND pa.connection_id = ?`,
          )
          .get(row.connection_id) as { alias: string } | undefined;
        alias = a ? a.alias : null;
      }
    }
    reply.header("content-type", "text/html; charset=utf-8");
    // Langue : auto-détection `Accept-Language` (règle identique à l'UI
    // coach — préfixe `fr` → français, sinon anglais) + option sur la page
    // (sélecteur persisté `halex-ui-lang`, cf. src/public-i18n.ts).
    return garminRevokePage(alias, alreadyRevoked, detectPublicLang(String(req.headers["accept-language"] ?? "")));
  });

  app.post("/garmin-revoke/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    const row = db.raw
      .prepare("SELECT connection_id FROM garmin_revokes WHERE code_hash = ?")
      .get(sha256(code)) as { connection_id: string } | undefined;
    if (!row) {
      return reply
        .code(404)
        .send({ error: "Ce lien de révocation est invalide (peut-être déjà utilisé)." });
    }
    const conn = db.raw
      .prepare("SELECT id, revoked_at FROM platform_connections WHERE id = ?")
      .get(row.connection_id) as { id: string; revoked_at: number | null } | undefined;
    if (!conn) {
      // Purgée (« Supprimer ») : l'accès est déjà coupé — idempotence.
      return { ok: true, message: "L'accès a déjà été révoqué." };
    }
    if (conn.revoked_at !== null) {
      // Idempotence : déjà révoqué.
      return { ok: true, message: "L'accès a déjà été révoqué." };
    }
    // RÉVOCATION : la connexion PERSISTE (le compte reste visible ROUGE
    // « Révoqué » dans l'UI) mais le `refresh_token` est jeté au repos
    // (re-chiffrage vide) + le cache « live » est purgé → plus aucune donnée
    // ne transite (Loi 25). Le « Supprimer » reste le purge total.
    db.raw
      .prepare("UPDATE platform_connections SET revoked_at = ?, credentials_ciphertext = ? WHERE id = ?")
      .run(Date.now(), encryptCredentials({}, config.masterKey), row.connection_id);
    clearLiveTokens(row.connection_id);
    return {
      ok: true,
      message:
        "L'accès à votre compte Garmin a été révoqué. Le refresh_token est éliminé de HALex et plus aucune donnée ne transite.",
    };
  });

  app.get("/garmin-link/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    const row = db.raw
      .prepare(
        `SELECT i.expires_at, i.attempts, i.consumed_at, a.alias
         FROM garmin_invites i
         JOIN athletes a ON a.id = i.athlete_id
         WHERE i.code_hash = ?`,
      )
      .get(sha256(code)) as { expires_at: number; attempts: number; consumed_at: number | null; alias: string } | undefined;
    const now = Date.now();
    let status: "active" | "invalid" | "expired" | "consumed" | "locked" = "invalid";
    if (row) {
      if (row.consumed_at !== null) status = "consumed";
      else if (row.expires_at < now) status = "expired";
      else if (row.attempts >= 3) status = "locked";
      else status = "active";
    }
    reply.header("content-type", "text/html; charset=utf-8");
    // Langue : auto-détection `Accept-Language` + option sur la page
    // (sélecteur persisté `halex-ui-lang`, cf. src/public-i18n.ts).
    return garminLinkPage(
      status === "active" ? row!.alias : null,
      status,
      detectPublicLang(String(req.headers["accept-language"] ?? "")),
    );
  });

  app.post("/garmin-link/:code", async (req, reply) => {
    const { code } = req.params as { code: string };
    let body: z.infer<typeof inviteSchema>;
    try {
      body = inviteSchema.parse(req.body);
    } catch {
      return reply.code(400).send({ error: "Formulaire incomplet." });
    }
    const now = Date.now();
    const invite = db.raw
      .prepare("SELECT id, athlete_id, attempts, expires_at, consumed_at FROM garmin_invites WHERE code_hash = ?")
      .get(sha256(code)) as { id: string; athlete_id: string; attempts: number; expires_at: number; consumed_at: number | null } | undefined;
    if (!invite || invite.consumed_at !== null) {
      return reply.code(404).send({ error: "Ce lien est invalide ou a déjà été utilisé." });
    }
    if (invite.expires_at < now) {
      return reply.code(410).send({ error: "Ce lien a expiré — demandez à votre coach un nouveau lien." });
    }
    if (invite.attempts >= 3) {
      return reply.code(423).send({ error: "Trop de tentatives — ce lien est verrouillé. Demandez à votre coach un nouveau lien." });
    }
    // XOR : la fiche porte déjà un compte Garmin (clé OU SSO) — rien n'est
    // créé (le lien n'est pas consommé, pas de tentative incrémentée : ce
    // n'est pas un échec de credentials).
    const existing = db.raw
      .prepare("SELECT id FROM athlete_links WHERE athlete_id = ? AND source = 'garmin'")
      .get(invite.athlete_id) as { id: string } | undefined;
    if (existing) {
      return reply.code(409).send({ error: "Cette fiche a déjà un compte Garmin connecté." });
    }
    // Passe de vérification d'office : login SSO + échange DI (la passe
    // unique — identique au « Créer + lier » du mode e-mail + mot de passe).
    const mock = config.mock?.garmin === true;
    let tokens: SsoTokens;
    if (mock) {
      // Brouillon : l'échange est FABRIQUÉ (pas de réseau) — credentials de
      // démo `mock`/`mock` (cohérent avec les connexions `mock://garmin`).
      if (body.username !== "mock" || body.password !== "mock") {
        db.raw.prepare("UPDATE garmin_invites SET attempts = attempts + 1 WHERE id = ?").run(invite.id);
        return reply.code(401).send({ error: "E-mail ou mot de passe Garmin invalide." });
      }
      tokens = { accessToken: "mock-access-token", refreshToken: "mock-refresh-token", expiresAt: now + 7_200_000, clientId: "GARMIN_CONNECT_MOBILE_IOS_DI" };
    } else {
      try {
        tokens = await openSsoSession(body.username, body.password, DEFAULT_SSO_ENDPOINTS);
      } catch (e) {
        db.raw.prepare("UPDATE garmin_invites SET attempts = attempts + 1 WHERE id = ?").run(invite.id);
        return reply.code(401).send({ error: e instanceof Error ? e.message : "Connexion Garmin impossible." });
      }
    }
    // Consommation ATOMIQUE (usage unique) : une 2ᵉ POST perd.
    const consumed = db.raw
      .prepare("UPDATE garmin_invites SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL AND expires_at > ?")
      .run(now, invite.id, now);
    if (consumed.changes === 0) {
      return reply.code(404).send({ error: "Ce lien a déjà été utilisé." });
    }
    // Création de la connexion : la SEULE credential persistée = le
    // `refresh_token` DI (chiffré AES-256-GCM). L'e-mail + le mot de passe
    // sont JETÉS ici — jamais écrits, jamais loggués.
    const athleteRow = db.raw
      .prepare("SELECT alias, coach_id FROM athletes WHERE id = ?")
      .get(invite.athlete_id) as { alias: string; coach_id: string } | undefined;
    if (!athleteRow) return reply.code(404).send({ error: "Fiche introuvable." });
    const connId = randomUUID();
    const noPassCreds: Record<string, string> = {
      refresh_token: tokens.refreshToken,
      client_id: tokens.clientId,
      base_url: mock ? "mock://garmin" : "",
    };
    db.raw
      .prepare(
        "INSERT INTO platform_connections (id, coach_id, source, label, credentials_ciphertext, created_at) VALUES (?, ?, 'garmin', ?, ?, ?)",
      )
      .run(connId, athleteRow.coach_id, `Garmin — ${athleteRow.alias}`, encryptCredentials(noPassCreds, config.masterKey), now);
    // Vérification + découverte du compte (le résolveur est déjà GRIGNÉ :
    // pas de 2ᵉ échange DI).
    seedLiveTokens(connId, tokens);
    try {
      await sync.syncConnection(connId, { ...noPassCreds, access_token: tokens.accessToken });
    } catch {
      return reply
        .code(500)
        .send({ error: "La connexion a été créée mais la découverte du compte a échoué — vérifiez depuis l'écran Athlètes." });
    }
    const acc = db.raw
      .prepare("SELECT id FROM platform_accounts WHERE connection_id = ?")
      .get(connId) as { id: string } | undefined;
    if (!acc) return reply.code(500).send({ error: "Compte introuvable après vérification." });
    // Liaison automatique + statut « présent » initialisé.
    db.raw
      .prepare("INSERT INTO athlete_links (id, athlete_id, source, platform_account_id, linked_at) VALUES (?, ?, 'garmin', ?, ?)")
      .run(randomUUID(), invite.athlete_id, acc.id, now);
    db.raw.prepare("UPDATE platform_accounts SET last_check_at = ?, last_check_ok = 1 WHERE id = ?").run(now, acc.id);
    // Lien de RÉVOCATION (auto-service) : généré D'OFFICE à la connexion —
    // l'athlète le garde (ou le coach le relaie) pour révoquer l'accès à SON
    // compte Garmin sans repasser par le coach (même effet qu'un « Supprimer »
    // côté données : refresh_token jeté au repos, plus rien ne transite).
    const revokeCode = createRevokeLinkForConnection(connId);
    return {
      ok: true,
      message: `Compte Garmin connecté à la fiche ${athleteRow.alias}.`,
      revokeUrl: `/garmin-revoke/${revokeCode}`,
    };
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
      // SSO = e-mail+mdp OU mode sans mot de passe (`refresh_token`) — pas de clé.
      const isSso = !creds.api_key && !!((creds.username && creds.password) || creds.refresh_token);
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
    source: z.enum(["nolio", "trainheroic", "garmin", "quickcoach"]),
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
    // GARMIN SSO (e-mail + mot de passe) : la vérification d'office a abouti
    // (le login a eu lieu) → JETER l'e-mail + le mot de passe et ne persister
    // QUE le `refresh_token` DI (chiffré) — IDENTIQUE au mode lien
    // temporaire : plus aucun secret de niveau compte n'est tenu au repos,
    // la session tient du rafraîchissement silencieux du DI (pas de
    // re-login). `refresh_token` est la SEULE forme supportée AU REPOS (pas
    // de retro-compat) : pas de `refresh_token` émis (anomalie DI) → la
    // connexion est SUPPRIMÉE (comme un échec de vérification) — jamais de
    // ligne `username`+`password` au repos.
    if (
      check.ok === true &&
      body.source === "garmin" &&
      !body.credentials.api_key &&
      !!body.credentials.username &&
      !!body.credentials.password
    ) {
      const email = body.credentials.username!;
      const tokens: SsoTokens | undefined =
        config.mock?.garmin === true
          ? { accessToken: "mock-access-token", refreshToken: "mock-refresh-token", expiresAt: Date.now() + 7_200_000, clientId: "GARMIN_CONNECT_MOBILE_IOS_DI" }
          : ssoSessionTokens(email);
      if (tokens?.refreshToken) {
        persistGarminRefreshOnly(db, config.masterKey, id, tokens, body.credentials.base_url ?? "");
      } else {
        db.raw.prepare("DELETE FROM platform_connections WHERE id = ?").run(id);
        check = { ok: false, error: "Garmin : l'échange DI n'a pas émis de refresh_token — connexion refusée." };
      }
    }
    // QUICKCOACH (e-mail + code — pas de mot de passe) : la vérification
    // d'office a abouti (la CAPTURE a eu lieu) → JETER l'e-mail + le code et ne
    // persister QUE le `autologin_token` (chiffré) — IDENTIQUE au mode lien
    // temporaire Garmin : plus aucun secret de niveau compte n'est tenu au
    // repos, la session tient du `autologin_token` (pas de re-login, survit
    // aux redémarrages — le resume est `twoFactor.loginByAutoLoginToken`).
    // En BROUILLON : pas de capture (pas de réseau) → pas de re-encodage :
    // la ligne garde ses credentials mock (le connecteur les ignore).
    if (
      check.ok === true &&
      body.source === "quickcoach" &&
      !!body.credentials.email &&
      !!body.credentials.code &&
      !body.credentials.autologin_token
    ) {
      const email = body.credentials.email!;
      const token = quickcoachCapturedToken(email);
      if (token) {
        persistQuickCoachToken(db, config.masterKey, id, token, body.credentials.base_url ?? "");
      }
    }
    return { id, source: body.source, label: body.label, check };
  });

  // QUICKCOACH — « Envoyer le code » (le 1er pas de la capture) : le coach
  // saisit l'e-mail du compte QuickCoach et HALex appelle `sendLogInCode`
  // côté serveur → le code à usage unique arrive dans la **boîte mail** du
  // compte (jamais affiché par HALex). L'URL n'est plus saisie dans l'UI —
  // `base_url` vide = l'URL de référence (le corps de l'API le tolère pour
  // l'émulation/tests). Action sans état : rien à scoper à l'identifiant
  // (le hook d'auth garde l'accès — session coach requise).
  app.post("/api/v1/connections/quickcoach/login-code", async (req, reply) => {
    const body = z
      .object({ email: z.string().min(1), base_url: z.union([z.string().min(1), z.literal("")]).optional() })
      .parse(req.body);
    // Brouillon : ZÉRO RÉSEAU — pas de boîte mail mock, refus explicite.
    if (config.mock?.quickcoach === true) {
      return reply.code(400).send({ error: "Brouillon QuickCoach actif : pas d'envoi de code (zéro réseau)." });
    }
    try {
      await quickcoachSendLoginCode(body.email, body.base_url ?? "");
    } catch (e) {
      return reply.code(400).send({ error: e instanceof Error ? e.message : String(e) });
    }
    return { ok: true };
  });

  app.post("/api/v1/connections/:id/sync", async (req) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const conn = db.raw
      .prepare("SELECT coach_id, source, revoked_at FROM platform_connections WHERE id = ?")
      .get(id) as { coach_id: string; source: string; revoked_at: number | null } | undefined;
    if (!conn || conn.coach_id !== me.coachId) throw new Error("Connexion introuvable.");
    // Connexion RÉVOQUÉE (auto-service) : le `refresh_token` est jeté au
    // repos → plus aucune donnée ne transite. Le « Vérifier maintenant » la
    // saute (pas d'échec, pas d'appel réseau).
    if (conn.revoked_at !== null) {
      return { ok: true, source: conn.source, revoked: true, accounts: 0, syncedAt: conn.revoked_at };
    }
    try {
      const creds = await resolveLiveCredentials(db, config.masterKey, id);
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
                                                        'last_check_ok', pa.last_check_ok,
                                                        'revoked', (pc.revoked_at IS NOT NULL)))
                          FROM athlete_links l
                          JOIN platform_accounts pa ON pa.id = l.platform_account_id
                          JOIN platform_connections pc ON pc.id = pa.connection_id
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
  const linkSchema = z.object({ source: z.enum(["nolio", "trainheroic", "garmin", "quickcoach"]), platform_account_id: z.string() });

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

  // Garmin SSO — LIEN TEMPORAIRE (côté coach) : génère un code à usage unique.
  //   L'athlète ouvre `/garmin-link/<code>` (sans session) et y saisit SON
  //   e-mail + mot de passe Garmin ; le serveur fait le flux SSO d'office puis
  //   jette l'e-mail + le mdp (seul le `refresh_token` DI persiste). Le code
  //   est renvoyé en clair UNE SEULE FOIS (son SHA-256 seul est stocké) — le
  //   coach le COPIE et l'envoie à l'athlète. XOR : si la fiche a déjà un
  //   compte Garmin (clé OU SSO), pas de lien.
  app.post("/api/v1/athletes/:id/garmin-invite", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const owned = db.raw
      .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string } | undefined;
    if (!owned) return reply.code(404).send({ error: "Fiche introuvable." });
    const existing = db.raw
      .prepare("SELECT id FROM athlete_links WHERE athlete_id = ? AND source = 'garmin'")
      .get(id) as { id: string } | undefined;
    if (existing) {
      return reply
        .code(409)
        .send({ error: "Cette fiche a déjà un compte Garmin connecté — pas de lien temporaire." });
    }
    const code = randomBytes(24).toString("base64url");
    const now = Date.now();
    const ttlMs = 30 * 60 * 1000;
    db.raw
      .prepare(
        "INSERT INTO garmin_invites (id, athlete_id, code_hash, attempts, created_at, expires_at) VALUES (?, ?, ?, 0, ?, ?)",
      )
      .run(randomUUID(), id, sha256(code), now, now + ttlMs);
    // CHEMIN de la page publique : le coach le COPIE après résolution UI.
    // L'app est « à la racine » derrière Caddy, qui RETIRE le préfixe
    // /halex : le serveur ne voit PAS le préfixe — c'est l'UI qui résout
    // le chemin contre l'URL de la page (`new URL(path, location.href)`),
    // ce qui donne `…/halex/garmin-link/<code>` (Caddy) ou `…/garmin-link/<code>`
    // (LAN direct à la racine) — comme les appels API relatifs (cf. api.ts).
    return { code, url: `/garmin-link/${code}`, expiresAt: now + ttlMs };
  });

  // Garmin SSO — lien de RÉVOCATION (auto-service) : 1 code par connexion
  // VIVANTE. Le PLAINTEXT est affiché UNE fois (ici), seul le SHA-256 est
  // stocké. Régénérer remplace l'ancien code (l'ancien est mort).
  function createRevokeLinkForConnection(connId: string): string {
    db.raw.prepare("DELETE FROM garmin_revokes WHERE connection_id = ?").run(connId);
    const code = randomBytes(24).toString("base64url");
    db.raw
      .prepare(
        "INSERT INTO garmin_revokes (id, connection_id, code_hash, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(randomUUID(), connId, sha256(code), Date.now());
    return code;
  }

  // Garmin SSO — générer (côté coach) le lien de révocation de la fiche :
  // l'athlète l'ouvre SANS session HALex et révoque l'accès à SON compte
  // Garmin (même effet que « Supprimer »). SEUL le mode SSO (refresh_token)
  // en porte un : la clé API se révoque par l'athlète dans SON compte Garmin.
  app.post("/api/v1/athletes/:id/garmin-revoke", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const owned = db.raw
      .prepare("SELECT id FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string } | undefined;
    if (!owned) return reply.code(404).send({ error: "Fiche introuvable." });
    const link = db.raw
      .prepare(
        "SELECT pa.connection_id FROM athlete_links l JOIN platform_accounts pa ON pa.id = l.platform_account_id WHERE l.athlete_id = ? AND l.source = 'garmin'",
      )
      .get(id) as { connection_id: string } | undefined;
    if (!link) {
      return reply
        .code(409)
        .send({ error: "Cette fiche n'a pas de compte Garmin connecté — pas de lien de révocation." });
    }
    const connRow = db.raw
      .prepare("SELECT revoked_at FROM platform_connections WHERE id = ?")
      .get(link.connection_id) as { revoked_at: number | null } | undefined;
    if (connRow?.revoked_at !== null) {
      return reply
        .code(409)
        .send({ error: "Cette connexion Garmin est déjà révoquée — plus de lien à générer (le compte est ROUGE dans l'UI)." });
    }
    const creds = loadConnectionCredentials(db, config.masterKey, link.connection_id);
    if (creds.api_key) {
      return reply
        .code(409)
        .send({ error: "La connexion est en mode clé API — l'athlète révoque SA clé dans son compte Garmin (pas de lien de révocation ici)." });
    }
    const code = createRevokeLinkForConnection(link.connection_id);
    return { code, url: `/garmin-revoke/${code}` };
  });

  // --- Suppression de plan QuickCoach (ÉCRITURE destructive, scopée au coach) ---
  // La **validation** est « liste + taper le titre » : le coach LISTE les plans
  // du client (GET), en CHOISIT un, et TAPER LE TITRE EXACT dans la modale.
  // L'API exige `title` + `confirmTitle` **IDENTIQUES** (et **UN SEUL** match)
  // — sinon **RIEN** n'est supprimé (zéro faute de frappe, zéro mauvais plan).
  // La suppression est un write qui reste côté **API privée** (pas un outil
  // MCP — le MCP est en lecture seule hors les 2 écritures documentées).
  app.get("/api/v1/athletes/:id/quickcoach/plans", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const athlete = db.raw
      .prepare("SELECT id, opaque_code, alias FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string; opaque_code: string; alias: string } | undefined;
    if (!athlete) return reply.code(404).send({ error: "Fiche introuvable." });
    const planner = new Planner(db, config.masterKey, me.coachId);
    const out = await planner.listPlans(athlete.opaque_code, "quickcoach");
    if (out.note) {
      return reply.code(409).send({ error: out.note, plans: [] });
    }
    return { alias: out.alias, plans: out.plans };
  });

  app.post("/api/v1/athletes/:id/quickcoach/plans/delete", async (req, reply) => {
    const me = authed(req)!;
    const { id } = req.params as { id: string };
    const athlete = db.raw
      .prepare("SELECT id, opaque_code, alias FROM athletes WHERE id = ? AND coach_id = ?")
      .get(id, me.coachId) as { id: string; opaque_code: string; alias: string } | undefined;
    if (!athlete) return reply.code(404).send({ error: "Fiche introuvable." });
    const body = z
      .object({
        title: z.string().min(1),
        confirmTitle: z.string().min(1),
      })
      .parse(req.body as Record<string, unknown>);
    // La **validation explicite du demandeur** : le titre saisi = la
    // confirmation, sinon RIEN n'est supprimé.
    if (body.title !== body.confirmTitle) {
      return reply.code(400).send({ error: "Le titre de confirmation ne correspond pas au titre saisi — rien n'est supprimé." });
    }
    const planner = new Planner(db, config.masterKey, me.coachId);
    const listed = await planner.listPlans(athlete.opaque_code, "quickcoach");
    if (listed.note) {
      return reply.code(409).send({ error: listed.note });
    }
    // Le titre → `planId` : **UN SEUL** match exact, sinon RIEN n'est supprimé.
    const matches = listed.plans.filter((p) => p.title === body.title);
    if (matches.length !== 1) {
      return reply.code(400).send({
        error: `Le titre « ${body.title} » ne correspond pas à un seul plan (trouvé : ${matches.length}) — rien n'est supprimé.`,
      });
    }
    const out = await planner.deletePlan(athlete.opaque_code, "quickcoach", matches[0]!.planId);
    if (!out.ok) {
      return reply.code(502).send({ error: out.message });
    }
    return { ok: true, title: body.title, message: out.message };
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
        // Fenêtre d'affichage de l'UI « Ce que voit l'IA » : `limit` = taille
        // de la fenêtre (0 = intégral — le contrat « aperçu exact » est
        // préservé pour un consommateur qui ne demande pas de fenêtre),
        // `offset` = position dans la liste complète (défaut 0).
        limit: z.coerce.number().int().min(0).max(500).default(0),
        offset: z.coerce.number().int().min(0).default(0),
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
    // Fenêtre d'affichage (UI « Ce que voit l'IA ») : `limit` > 0 → enveloppe
    // `{ data: <payload tronqué à la fenêtre>, total }` (le total complet sert
    // le bouton « afficher plus ») ; `limit` = 0 → le payload natif INTÉGRAL,
    // sans enveloppe (contrat « aperçu exact » préservé).
    function windowEnvelope(full: unknown[], shape: (slice: unknown[]) => object): object {
      const total = full.length;
      if (q.limit === 0) return shape(full);
      return { data: shape(full.slice(q.offset, q.offset + q.limit)), total };
    }
    if (q.view === "athletes") {
      return windowEnvelope(filter.listAthletes(), (slice) => slice);
    }
    if (q.view === "workouts") {
      const r = await filter.getWorkouts({ opaqueCode: code, source: q.source, startDate: start, endDate: q.end_date ?? today, summaryOnly: q.summary_only });
      if (!r.ok) return { note: r.note };
      const workouts = r.data!.workouts;
      return windowEnvelope(workouts, (slice) => ({ workouts: slice }));
    }
    if (q.view === "metrics") {
      const r = await filter.getMetrics({ opaqueCode: code, source: q.source, days: q.days });
      if (!r.ok) return { note: r.note };
      const data = r.data!;
      return windowEnvelope(data.metrics, (slice) => (data.maskedNote ? { metrics: slice, maskedNote: data.maskedNote } : { metrics: slice }));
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

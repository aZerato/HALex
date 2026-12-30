/**
 * Connecteur QuickCoach — **réel** (émulation 127.0.0.1, zéro appel sortant).
 *
 * Le serveur émulé reproduit les deux plans de données QuickCoach :
 *  - **DDP sur SockJS — transport WebSocket** (le protocole **réel** de
 *    l'app, bundle v705) : l'`Upgrade` de
 *    `GET /sockjs[/\<service>]/<sid>/websocket` → `101` (la réponse pose le
 *    cookie de **stickiness** du LB `lbaff`) ; trames DDP = des **tableaux
 *    de chaînes JSON** (le double-encodage : le client monte
 *    `["<json string>"]`, le serveur répond `a["<json string>"]`) :
 *    `{msg:"connect", version, support}` (**pas d'`id`**) →
 *    `{msg:"connected", version, session}` ;
 *    `{msg:"method", id, method, params}` → `{msg:"result"}` /
 *    `{msg:"error"}` ; `ping`/`pong` ; les **named queries** sont des
 *    **méthodes** `named_query_<nom>` (un **seul** arg, l'objet de
 *    paramètres) ; la session **morte en route** (le **socket** fermé — la
 *    perte d'instance du LB) est **récupérée** par le client (nouvelle
 *    session + re-`connect` + renvoi — le cookie de stickiness renvoyé
 *    comme par le navigateur) ;
 *  - **le load-balancer** est émulé (3 instances, la session SockJS est par
 *    **instance**, routage par le cookie `lbaff` posé sur la réponse
 *    `101` — sinon round-robin) ;
 *  - **ampt REST** : `POST /api/v1/plans/create` + `/api/v1/plans/assign` —
 *    l'auth est le COOKIE `autologin_token` (pas de `Authorization`) ;
 *    sans cookie → `401 {"message":"Coach not found"}` (comportement
 *    observé en direct).
 *
 * Le flux complet est prouvé : capture (e-mail + code →
 * `twoFactor.getAutologinToken`) → resume (token prouvé, `result`
 * `{ id, token, tokenExpires }` — l'`id` = l'`_id` du coach) → les
 * **clients du coach** (primaire : la query de listing de l'app
 * `named_query_getCustomers` — **scoped** (l'émulé applique le check live :
 * le filtre **doit** contraindre `_id` → `{ filters: { _id: { $in: userIds } } }`,
 * les `userIds` d'abord via `getCoachClientsIds` `{ filters: { _id: coachId } }`)
 * — live : `[{ _id, createdAt, profile: { firstName, lastName, active } }]`
 * avec les **noms** ; repli : le flux 2 étapes `getCoachClients`
 * `{ filters: { _id: { $in: userIds }, "profile.active": true } }` (sans nom)) →
 * performances datées → bibliothèque → planCreate (ampt, cookie) +
 * `workout.publishWorkoutToClient` (DDP live).
 * Les échecs remontent en message lisible (jamais de secret, jamais de
 * PII).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import http from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { createHash } from "node:crypto";

// Hérmétique : le chemin réseau réel (pas la fausse API `mock://`).
process.env.HALEX_MOCK_QUICKCOACH = "false";

const { registry } = await import("../src/connectors/registry.js");
const { quickcoachCapturedToken, quickcoachSendLoginCode } = await import("../src/connectors/quickcoach/connector.js");
const { DdpClient } = await import("../src/connectors/quickcoach/ddp.js");
const { decodeFrames, encodeFrame, OPCODE_CLOSE, OPCODE_TEXT } = await import("../src/connectors/quickcoach/ws-frames.js");

const connector = registry.get("quickcoach");

// --- Comptes émulés (le compte du COACH : les clients du coach) -------------
const EMAIL = "coach@emul.qc";
/** L'`id` interne du compte (le wire exact de l'app : `user._id`). */
const COACH_ID = "coach-qc-1";
const CODE = "123456";
const TOKEN = "emul-autologin-123";

const CLIENTS = [
  { _id: "c-1", profile: { firstName: "Émilie", lastName: "Marcil" } },
  { _id: "c-2", profile: { firstName: "Yan", lastName: "Bélanger" } },
];
// La bibliothèque d'exercices du COACH — la forme **live** de l'app :
// `[{ _id, text, userId, active, createdAt }]` — le **titre** est dans
// `text` (PAS `name`), scoping sur l'`userId` du coach.
const EXERCISES = [
  { _id: "ex-bench", text: "Développé couché", userId: COACH_ID, active: true },
  { _id: "ex-dips", text: "Dips", userId: COACH_ID, active: true },
  { _id: "ex-squat", text: "Squat", userId: COACH_ID, active: true },
];
// Les séances du client c-1 — la forme **live** de `named_query_getWorkouts` :
// une ligne = un **workout** du client, `title` + `details[]` (les
// exercices) + `statusCompleteDate` **seulement si le plan a été RÉALISÉ**
// (les plans « à venir »/brouillon n'en portent pas). HALex ne lit que les
// séances **terminées** (une `statusCompleteDate`).
const WORKOUTS = [
  {
    _id: "w-1",
    title: "Pectoraux",
    clientId: "c-1",
    statusCompleteDate: "2026-11-20T18:00:00Z",
    details: [{ movement: "Développé couché", sets: 4, reps: 5, rest: 90, rpe: 7, order: 0, suborder: 0 }],
  },
  {
    _id: "w-2",
    title: "Jambes",
    clientId: "c-1",
    statusCompleteDate: "2026-12-02T17:30:00Z",
    details: [{ movement: "Squat", sets: 5, reps: 5, rest: 120, rpe: 8, order: 0, suborder: 0 }],
  },
  {
    _id: "w-3",
    title: "Hors fenêtre",
    clientId: "c-1",
    statusCompleteDate: "2020-01-15T15:00:00Z",
    details: [{ movement: "Tractions", sets: 3, reps: 8, rest: 60, rpe: 6, order: 0, suborder: 0 }],
  },
  // Un plan **en attente** (pas de `statusCompleteDate`) — DOIT être écarté
  // de la lecture (ce n'est pas une « séance » réalisée).
  { _id: "w-4", title: "Plan à venir", clientId: "c-1", creationStatus: "DRAFT", details: [{ movement: "Plank", sets: 5, reps: 0, rest: 90 }] },
];
// Les performances du client c-1 — la forme **live** de
// `named_query_getExercisePerformanceCoach` (le **Historique** de l'app) :
// une ligne = la performance d'UN **exercice**, `{ _id, exerciseId,
// exercise: { text }, clientId, last: { exerciseName, createdAt },
// lastResponse: { result, sets: [{ reps, weight, unit }] } }` — le tri
// live est `last.createdAt` décroissant.
const PERF_ROWS = [
  {
    _id: "perf-1",
    exerciseId: "ex-bench",
    exercise: { text: "Développé couché" },
    clientId: "c-1",
    last: { exerciseName: "Développé couché", createdAt: "2026-11-20T18:00:00Z" },
    lastResponse: { result: "4×5", isCompleted: true, sets: [{ reps: 5, weight: 82.5, unit: "kg" }, { reps: 5, weight: 82.5, unit: "kg" }] },
  },
  {
    _id: "perf-2",
    exerciseId: "ex-squat",
    exercise: { text: "Squat" },
    clientId: "c-1",
    last: { exerciseName: "Squat", createdAt: "2026-12-02T17:30:00Z" },
    lastResponse: { result: "5×5", isCompleted: true, sets: [{ reps: 5, weight: 81.5, unit: "kg" }] },
  },
  {
    // Hors fenêtre — DOIT être écarté par `fetchMetrics`.
    _id: "perf-3",
    exerciseId: "ex-dips",
    exercise: { text: "Dips" },
    clientId: "c-1",
    last: { exerciseName: "Dips", createdAt: "2020-01-15T15:00:00Z" },
    lastResponse: { result: "3×8", sets: [{ reps: 8, weight: 60, unit: "kg" }] },
  },
];

// --- Journal des requêtes (assertions de contrat) --------------------------
const ddpLog: string[] = []; // noms des méthodes DDP servies.
const createdPlans: { planId: string; body: Record<string, unknown> }[] = [];
const published: Record<string, unknown>[] = []; // les `workout.publishWorkoutToClient`.
let planCounter = 0;

// --- Load-balancer émulé (la session SockJS est par **instance**) -----------
const NINST = 3;
type EmuSess = { auth: boolean };
const instances: Array<Map<string, EmuSess>> = Array.from({ length: NINST }, () => new Map());
let rr = 0;
/** Les `Upgrade` qui aboutissent (`sid` + l'instance qui sert). */
const upgrades: { sid: string; inst: number }[] = [];
/** Les `sid` à tuer au 1er `method` (perte d'instance LB simulée). */
const killSids = new Set<string>();
function killNext(sid: string): void {
  killSids.add(sid);
}
/**
 * Les sockets WS **upgradés** : une fois l'`Upgrade` fait, le `http.Server`
 * ne les suit plus — `server.close()` ne les attend pas ; l'`afterAll` les
 * détruit (sinon le hook pend sur un test échoué avant `client.close()`).
 */
const wsSockets: Socket[] = [];
/** Routage : le cookie `lbaff` s'il est valide, sinon round-robin. */
function routeOf(cookie: string): number {
  const m = /(?:^|;)\s*lbaff=(\d+)/.exec(cookie ?? "");
  const v = m ? Number(m[1]) : NaN;
  if (Number.isInteger(v) && v >= 0 && v < NINST) return v;
  return rr++ % NINST;
}
/** Lit un cookie de la header `Cookie`. */
function cookieOf(req: http.IncomingMessage, name: string): string | undefined {
  for (const part of String(req.headers.cookie ?? "").split(";")) {
    const at = part.indexOf("=");
    if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
  }
  return undefined;
}

/** L'accept RFC 6455 : `base64(sha1(key + GUID))`. */
const WS_GUID = "258EAFA5-E91D-47DA-95B2-0A648C5866C0";
function acceptKey(key: string): string {
  return createHash("sha1").update(key + WS_GUID).digest("base64");
}

let server: http.Server;
let port: number;

beforeAll(async () => {
  server = http.createServer();
  // --- HTTP normal (pas un `Upgrade`) : le REST ampt + le 404 du reste. ----
  server.on("request", (req, res) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const p = u.pathname;
    const hasToken = cookieOf(req, "autologin_token") === TOKEN;
    if (req.method === "POST" && p === "/api/v1/plans/create") {
      if (!hasToken) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Coach not found" }));
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const b = JSON.parse(body) as Record<string, unknown>;
        const planId = `plan-${++planCounter}`;
        createdPlans.push({ planId, body: b });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ _id: planId }));
      });
      return;
    }
    // **PAS** de route `/api/v1/plans/assign` : la **publication** passe par
    // la méthode **live** DDP `workout.publishWorkoutToClient` (le `result`
    // DDP, pas le REST ampt — l'app live n'appelle plus l'ampt `planAssign`
    // de v705).
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: "not found" }));
  });

  // --- L'`Upgrade` WebSocket : le SockJS du plan de données DDP. ----------
  server.on("upgrade", (req, socket: Socket, head: Buffer) => {
    const u = new URL(req.url ?? "/", "http://127.0.0.1");
    const m = /^\/sockjs(?:\/([^/]+))?\/([^/]+)\/websocket$/.exec(u.pathname);
    const cookie = String(req.headers.cookie ?? "");
    if (!m) {
      // Segment mort/absent (ou autre chemin) : `404` — l'**échec rapide**
      // côté client (la chaîne de segments). Le cookie de stickiness est
      // posé **aussi** sur les `4xx` (comme un LB réel).
      socket.write(
        "HTTP/1.1 404 Not Found\r\n" +
        "Content-Type: text/plain\r\n" +
        `Set-Cookie: lbaff=${routeOf(cookie)}; Path=/; HttpOnly\r\n` +
        "Connection: close\r\n\r\n404",
      );
      socket.end();
      return;
    }
    const sid = m[2]!;
    wsSockets.push(socket);
    const inst = routeOf(cookie);
    upgrades.push({ sid, inst });
    // La session DDP est **anonyme** à l'ouverture : le cookie ne
    // l'authentifie PAS (prouvé live : le cookie `autologin_token` est ce
    // que l'app **persiste** + l'auth du **REST ampt**, et c'est
    // `twoFactor.loginByAutoLoginToken` (méthode de LOGIN) qui
    // authentifie la session DDP).
    const sess: EmuSess = { auth: false };
    instances[inst]!.set(sid, sess);
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${acceptKey(String(req.headers["sec-websocket-key"] ?? ""))}\r\n` +
      `Set-Cookie: lbaff=${inst}; Path=/; HttpOnly\r\n` +
      "\r\n",
    );
    socket.removeAllListeners();
    let buf: Buffer = Buffer.alloc(0);
    const send = (o: unknown): void => {
      // Le montage SockJS du **serveur** : `a["<json string>"]` (le double-
      // encodage — le client le démonte en une 2e `JSON.parse`).
      if (!socket.destroyed) {
        socket.write(encodeFrame(OPCODE_TEXT, Buffer.from("a" + JSON.stringify([JSON.stringify(o)]), "utf8"), false));
      }
    };
    const die = (): void => {
      try {
        socket.write(encodeFrame(OPCODE_CLOSE, Buffer.alloc(0), false));
      } catch {
        /* */
      }
      socket.destroy();
    };
    const cleanup = (): void => {
      instances[inst]!.delete(sid);
    };
    const pump = (chunk: Buffer): void => {
      buf = Buffer.concat([buf, chunk]);
      const { frames, rest } = decodeFrames(buf);
      buf = rest;
      for (const f of frames) {
        if (f.opcode === OPCODE_CLOSE) {
          cleanup();
          socket.destroy();
          return;
        }
        if (f.opcode !== OPCODE_TEXT) continue;
        const s = f.data.toString("utf8");
        if (!s.startsWith("[")) continue; // le client monte ["<json string>"]
        let m2: { msg?: string; id?: string; method?: string; params?: unknown[] };
        try {
          const arr = JSON.parse(s) as unknown[];
          m2 = JSON.parse(arr[0] as string) as typeof m2;
        } catch {
          continue;
        }
        if (m2.msg === "connect") {
          // La trame **vraie** du bundle v705 : `{msg, version, support}` —
          // le serveur répond `{msg:"connected", version, session}`.
          send({ msg: "connected", version: "1", session: sid });
        } else if (m2.msg === "method") {
          if (killSids.has(sid)) {
            // Perte d'instance LB simulée : le socket **meurt** (l'équivalent
            // WS du `404` de session perdue du monde polling).
            killSids.delete(sid);
            cleanup();
            die();
            continue;
          }
          const name = String(m2.method ?? "");
          const id = String(m2.id ?? "");
          ddpLog.push(name);
          const params = m2.params ?? [];
          const result = (r: unknown): void => send({ msg: "result", id, result: r });
          const err = (reason: string): void => send({ msg: "error", id, error: { error: 403, reason, method: name } });
          if (name === "accounts.check.email") {
            // Recherche **anonyme** (la page de login, avant tout login).
            const email = String((params[0] as { email?: string } | undefined)?.email ?? "").toLowerCase();
            if (email === EMAIL.toLowerCase()) result({ user: { _id: COACH_ID }, isEmailAvailable: false });
            else result({ user: null, isEmailAvailable: true });
          } else if (name === "twoFactor.getAuthenticationCode") {
            // Feu et oubli côté client — la réponse importe peu ici.
            result(null);
          } else if (name === "sendLogInCode") {
            // Le corps wire exact de l'app : `{ userId, email }`.
            const userId = String((params[0] as { userId?: string } | undefined)?.userId ?? "");
            if (userId === COACH_ID) result(null);
            else err("Compte inconnu.");
          } else if (name === "twoFactor.verifyCodeAndLogin") {
            // Le corps wire exact de l'app : `{ user: { id }, password:
            // { digest, algorithm }, code }` — le `password` est le hash de
            // la chaîne vide (la page de login n'a pas de champ mot de
            // passe).
            const a = params[0] as { user?: { id?: string }; code?: string } | undefined;
            if (a?.user?.id === COACH_ID && a?.code === CODE) {
              sess.auth = true; // la session est authentifiée (login abouti)
              result(null);
            } else err("Invalid or expired code. Check it, or tap Resend for a new one.");
          } else if (name === "twoFactor.getAutologinToken") {
            // **AUCUN arg** (le bundle : `callAsync("twoFactor.getAutologinToken")`) :
            // le `result` EST le token (la capture).
            if (sess.auth) result(TOKEN);
            else err("Non connecté.");
          } else if (name === "twoFactor.loginByAutoLoginToken") {
            if (String(params[0] ?? "") === TOKEN) {
              sess.auth = true;
              // Le `result` du resume = `{ id, token, tokenExpires }` :
              // l'`id` est l'`_id` du user (le compte du COACH) — le
              // `result` du `makeClientLoggedIn(r.id, …)` du bundle.
              result({ id: COACH_ID, token: TOKEN, tokenExpires: "2027-01-01T00:00:00Z" });
            } else err("Session inconnue (token expiré ou révoqué).");
          } else if (!sess.auth) {
            // Les named queries : l'auth est la SESSION (le cookie de
            // l'`Upgrade` l'a pré-authentifiée, sinon le login sur cette
            // session).
            err("Non connecté.");
          } else if (name === "named_query_getCoachClientsIds") {
            // Étape 1 du flux de l'app : `params: { filters: { _id:
            // coachId } }` → les `userIds` (les `_id` des user clients).
            const f = (params[0] as { filters?: { _id?: string } } | undefined)?.filters;
            if (f?._id === COACH_ID) result([{ userIds: CLIENTS.map((c) => c._id) }]);
            else err("Non connecté.");
          } else if (name === "named_query_getCoachClients") {
            // Étape 2 : `params: { filters: { _id: { $in: userIds },
            // "profile.active": true } }` → les clients actifs.
            const f = (params[0] as { filters?: { _id?: { $in?: string[] } } } | undefined)?.filters;
            const ids = f?._id?.$in ?? [];
            result(CLIENTS.filter((c) => ids.includes(c._id)));
          } else if (name === "named_query_getCustomers") {
            // La query de listing de l'app — **scoped** : l'émulé applique
            // le **check de scope** live — le filtre **doit** contraindre
            // `_id` (la même règle qui a refusé le `[{}]` nu de
            // `getCoachClients`) : `{ filters: { _id: { $in: userIds } } }`
            // — sinon « This request isn't allowed. ». Le `result` live :
            // `[{ _id, createdAt, profile: { firstName, lastName, active },
            // … }]` — l'émulé renvoie les lignes `CLIENTS` (les noms).
            const f = (params[0] as { filters?: { _id?: { $in?: string[] } } } | undefined)?.filters;
            const ids = f?._id?.$in ?? [];
            if (ids.length === 0) err("This request isn't allowed.");
            else result(CLIENTS.filter((c) => ids.includes(c._id)));
          } else if (name === "named_query_getWorkouts") {
            // La **liste** des séances du client — `{ filters: { clientId } }`
            // (scoped). Le `result` = les workout docs (`title`, `details[]`,
            // `statusCompleteDate` seulement si RÉALISÉ). L'émulé scope sur
            // le `clientId` et renvoie `WORKOUTS`.
            const cid = (params[0] as { filters?: { clientId?: string } } | undefined)?.filters?.clientId;
            result(WORKOUTS.filter((w) => w.clientId === cid));
          } else if (name === "exercises.searchForPlanBuilder") {
            // La **recherche** d'exercices du builder de plan — la méthode
            // **live** de l'app `{ query, coachId }` (méthode plain, pas une
            // named query). L'émulé scope sur `coachId` et filtre `EXERCISES`
            // sur `query` (le `text`).
            const p = params[0] as { query?: string; coachId?: string };
            if (p?.coachId !== COACH_ID) err("This request isn't allowed.");
            const q = String(p?.query ?? "").toLowerCase();
            result(EXERCISES.filter((e) => q === "" || e.text.toLowerCase().includes(q)));
          } else if (name === "named_query_getExercisePerformanceCoach") {
            // Le **Historique** des performances — la forme **live** de
            // l'app : `{ filters: { clientId }, options: { limit, skip } }`
            // (scoped sur le `clientId`).
            const f = (params[0] as { filters?: { clientId?: string } } | undefined)?.filters;
            result(PERF_ROWS.filter((r) => r.clientId === f?.clientId));
          } else if (name === "workout.publishWorkoutToClient") {
            // La **publication** live (méthode plain DDP) — `{ clientId,
            // workoutId }`. L'émulé scope : le `workoutId` doit être un plan
            // créé (via l'ampt `planCreate`).
            const p = params[0] as { clientId?: string; workoutId?: string };
            if (!createdPlans.some((x) => x.planId === p?.workoutId)) err("workout inconnu");
            published.push({ clientId: p?.clientId, workoutId: p?.workoutId });
            result(null);
          } else if (name === "named_query_getExercises") {
            // La bibliothèque du coach — la forme **live** de l'app :
            // `params: [{ filters: { userId: <coach>, active: true },
            // options: { skip, limit, sort } }]`. Le `result` live :
            // `[{ _id, text, userId, active, createdAt }]` — le **titre**
            // est dans `text`. L'émulé applique le scope : `userId` doit être
            // le coach ; `active` filtre ; `search` → regex sur `text`.
            const f = (params[0] as { filters?: { userId?: string; active?: boolean; search?: string } } | undefined)?.filters;
            if (f?.userId !== COACH_ID) err("This request isn't allowed.");
            const q = String(f?.search ?? "").toLowerCase();
            result(
              EXERCISES.filter(
                (e) => (f?.active === undefined || (f.active ? e.active : !e.active)) && (q === "" || e.text.toLowerCase().includes(q)),
              ),
            );
          } else {
            err("méthode DDP inconnue");
          }
        } else if (m2.msg === "ping") {
          // Le cœur DDP : le client de l'app y répond `pong` par `id`.
          if (m2.id != null) send({ msg: "pong", id: m2.id });
        }
      }
    };
    socket.on("data", pump);
    if (head.length > 0) pump(head);
    socket.on("close", cleanup);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      port = (server.address() as AddressInfo).port;
      resolve();
    });
  });
});

afterAll(async () => {
  for (const s of wsSockets) {
    s.destroy();
  }
  await new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
});

const BASE = () => `http://127.0.0.1:${port}`;
/** Forme TRANSITOIRE (la capture) : e-mail + code. */
const CAPTURE = () => ({ email: EMAIL, code: CODE, base_url: BASE() });
/** Forme PERSISTÉE : le `autologin_token` seul. */
const TOKEN_CREDS = (t: string) => ({ autologin_token: t, base_url: BASE() });
const C1 = { externalId: "c-1", externalName: "Émilie Marcil" };
const WINDOW = { startDate: "2026-11-01", endDate: "2026-12-31" };

describe("connecteur QuickCoach — DDP/SockJS (WebSocket) + ampt (émulation locale)", () => {
  it("CAPTURE : e-mail + code → le token est capturé (twoFactor.getAutologinToken)", async () => {
    const refs = await connector.listAccounts(CAPTURE());
    expect(refs.length).toBe(2);
    expect(refs[0]!.externalId).toBe("c-1");
    expect(refs[0]!.externalName).toContain("Émilie");
    // La capture est lue par l'app (persistée chiffrée) — jamais l'e-mail/le code.
    expect(quickcoachCapturedToken(EMAIL)).toBe(TOKEN);
  });

  it("CAPTURE : code erroné → échec lisible (pas de token, pas de fuite)", async () => {
    const bad = { email: EMAIL, code: "000000", base_url: BASE() };
    await expect(connector.listAccounts(bad)).rejects.toThrow(/refusé —/);
  });

  it("RESUME : la forme persistée prouve le token (pas de re-login)", async () => {
    const refs = await connector.listAccounts(TOKEN_CREDS(TOKEN));
    expect(refs.length).toBe(2);
    expect(ddpLog).toContain("twoFactor.loginByAutoLoginToken");
  });

  it("RESUME : token inconnu → échec lisible (re-capture, pas de repli)", async () => {
    await expect(connector.listAccounts(TOKEN_CREDS("dead-beef"))).rejects.toThrow(/Session inconnue/);
  });

  it("fetchWorkouts : les séances TERMINÉES du client (named_query_getWorkouts)", async () => {
    const rows = await connector.fetchWorkouts(TOKEN_CREDS(TOKEN), C1, WINDOW);
    expect(rows.length).toBe(2);
    const first = rows[0]!;
    expect(first.date).toBe("2026-11-20");
    expect(first.title).toBe("Pectoraux");
    expect(first.summary).toMatchObject({ movement: "Développé couché", sets: 4, reps: 5, rpe: 7 });
    // Le détail « série par série » est dans `details[]` (les exercices du plan).
    expect(first.detail).toMatchObject({ sets: 4, reps: 5, rest: 90, rpe: 7 });
    expect((first.detail as { exercises?: unknown[] }).exercises).toHaveLength(1);
  });

  it("fetchWorkouts : un plan EN ATTENTE (sans statusCompleteDate) est écarté", async () => {
    const rows = await connector.fetchWorkouts(TOKEN_CREDS(TOKEN), C1, WINDOW);
    expect(rows.some((w) => w.title === "Plan à venir")).toBe(false);
  });

  it("fetchWorkouts : la fenêtre est stricte (2020 hors plage)", async () => {
    const rows = await connector.fetchWorkouts(TOKEN_CREDS(TOKEN), C1, {
      startDate: "2020-01-01",
      endDate: "2020-01-31",
    });
    expect(rows.length).toBe(1);
    expect(rows[0]!.title).toBe("Hors fenêtre");
  });

  it("fetchMetrics : les performances par date (result + weight — clés manifeste)", async () => {
    const rows = await connector.fetchMetrics(TOKEN_CREDS(TOKEN), C1, WINDOW);
    // 2 exercices dans la fenêtre (le 3ᵉ, 2020, est écarté).
    expect(rows.length).toBe(2);
    const d1 = rows.find((m) => m.date === "2026-11-20")?.values ?? {};
    const d2 = rows.find((m) => m.date === "2026-12-02")?.values ?? {};
    // `lastResponse.result` (la chaîne « 4×5 ») + la `weight` du 1ᵉʳ set.
    expect(d1).toMatchObject({ result: "4×5", weight: 82.5 });
    expect(d2).toMatchObject({ result: "5×5", weight: 81.5 });
  });

  it("searchLibrary : la bibliothèque du coach (réf quickcoachExerciseId)", async () => {
    const matches = await connector.searchLibrary!(TOKEN_CREDS(TOKEN), "dip", 5);
    expect(matches.length).toBe(1);
    expect(matches[0]!.title).toBe("Dips");
    expect(matches[0]!.quickcoachExerciseId).toBe("ex-dips");
  });

  it("planWorkout : STRUCTURÉE → planCreate (ampt) + workout.publishWorkoutToClient (DDP live, PAS de date)", async () => {
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force Pecs",
      date: "2026-12-26",
      exercises: [
        { quickcoachExerciseId: "ex-bench", sets: 4, reps: 5, superset: "S1" },
        { quickcoachExerciseId: "ex-dips", sets: 3, reps: 8, superset: "S1" },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.externalEventId).toBe("plan-1");
    // Le corps `planCreate` — le **titre** du plan (le `workouts.title`), le
    // client ciblé + les 2 exercices (le `text` = le **titre** de la
    // bibliothèque, PAS la référence).
    const created = createdPlans[0]!;
    expect(created.body.clientId).toBe("c-1");
    expect(created.body.title).toBe("Force Pecs");
    const details = created.body.details as { text: string; movement: string }[];
    expect(details).toHaveLength(2);
    expect(details[0]!.text).toBe("Développé couché");
    expect(details[0]!.movement).toBe("Développé couché");
    // La **publication** — la méthode **live** `workout.publishWorkoutToClient`
    // `{ clientId, workoutId }` (méthode plain DDP — trame devtools).
    expect(ddpLog).toContain("workout.publishWorkoutToClient");
    expect(published[0]!.clientId).toBe("c-1");
    expect(published[0]!.workoutId).toBe("plan-1");
  });

  it("planWorkout : exercice inconnu de la bibliothèque → rien d'écrit", async () => {
    const before = createdPlans.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force bad",
      date: "2026-12-26",
      exercises: [{ quickcoachExerciseId: "ex-FAUX", sets: 1, reps: 1 }],
    });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/inconnu de la bibliothèque/);
    expect(createdPlans.length).toBe(before);
  });

  it("planWorkout (dryRun) : valide SANS écrire (preview)", async () => {
    const before = createdPlans.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force dry",
      date: "2026-12-26",
      exercises: [{ quickcoachExerciseId: "ex-bench", sets: 4, reps: 5 }],
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(typeof res.preview).toBe("string");
    expect(createdPlans.length).toBe(before);
  });

  it("planWorkout (TEXTE) : refus explicite (un plan QuickCoach est une liste d'exercices)", async () => {
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Note libre",
      date: "2026-12-26",
    });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/STRUCTURÉE/);
  });

  it("ampt : pas de cookie → 401 « Coach not found » (l'auth est le cookie)", async () => {
    const res = await fetch(`${BASE()}/api/v1/plans/create`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "X", details: [] }),
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { message: string };
    expect(body.message).toBe("Coach not found");
  });

  it("contrat DDP : le login est `twoFactor.verifyCodeAndLogin` (pas de Bearer)", () => {
    expect(ddpLog).toContain("twoFactor.verifyCodeAndLogin");
  });

  it("ENVOI DU CODE : `sendLogInCode` (session anonyme — l'action « Envoyer le code »)", async () => {
    // Le code arrive par e-mail : l'envoi est SÉPARÉ de la capture (l'action
    // « Envoyer le code » — pas de double e-mail à l'Enregistrer).
    await quickcoachSendLoginCode(EMAIL, BASE());
    expect(ddpLog).toContain("sendLogInCode");
  });

  it("LB : socket fermé en route (perte d'instance) → nouvelle session + re-`connect` + renvoi", async () => {
    // Le scénario live au transport WS : le socket **meurt** en route (perte
    // d'instance du LB — l'équivalent du `404` de session perdue du monde
    // polling). La récupération du client (nouvelle session + re-`connect` +
    // renvoi de la trame en attente, le cookie de stickiness renvoyé comme par
    // le navigateur) doit aboutir — comme le client de l'app le ferait.
    const ep = { sockjsBase: `${BASE()}/sockjs`, service: "967", origin: BASE() };
    const client = new DdpClient(ep, TOKEN, 8000, "qcws0001");
    killNext("qcws0001");
    await client.resume(TOKEN); // la session est authentifiée par la méthode de LOGIN (pas le cookie)
    // La wire de l'app : l'objet de **params** (le `this.params` de la
    // `NamedQuery`) — pas un `{}` nu.
    const r = await client.call("named_query_getCoachClients", [{ filters: { _id: { $in: ["c-1", "c-2"] }, "profile.active": true } }]);
    expect(r).toEqual(CLIENTS);
    // La trame a bel et bien été servie (le renvoi APRÈS la récupération).
    expect(ddpLog.at(-1)).toBe("named_query_getCoachClients");
    client.close();
  });

  it("LB : le cookie de stickiness (capturé sur le `101`) est renvoyé sur la reprise → même instance", async () => {
    const ep = { sockjsBase: `${BASE()}/sockjs`, service: "967", origin: BASE() };
    const before = upgrades.length;
    const client = new DdpClient(ep, TOKEN, 8000, "qcsk0001");
    await client.connect(); // 1re `Upgrade` : PAS de cookie → round-robin (I).
    killNext("qcsk0001"); // la 1re session meurt au 1er `method`.
    await client.resume(TOKEN); // le 1er `method` = la méthode de LOGIN (meurt → reprise).
    await client.call("named_query_getCoachClients", [{ filters: { _id: { $in: ["c-1", "c-2"] } } }]); // reprise sur cookie.
    const first = upgrades.slice(before).find((x) => x.sid === "qcsk0001")!;
    const second = upgrades.at(-1)!;
    // La reprise est une **nouvelle** session (nouveau `sid` — comme l'app)…
    expect(second.sid).not.toBe(first.sid);
    // …mais le cookie `lbaff` renvoyé l'a collée à la **même** instance.
    expect(second.inst).toBe(first.inst);
    client.close();
  });

  it("repli service : la chaîne 104 → « 967 » legacy (le 104 y est mort)", async () => {
    // Un 2ᵉ serveur : le DDP n'y est monté que sous `/sockjs/967/` (le cas
    // legacy) — les URLs de segments y sont inconnues (`404`), dont `104` :
    // le client (qui essaie la chaîne `PRODUCTION_SERVICES` : `104` →
    // `967` → sans segment) doit **échouer rapidement** sur le `104` (la
    // `404` de l'`Upgrade`) et aboutir sur le `967`. (Le segment tourne avec
    // les déploiements de l'app — le `104` du HAR est le segment vivant
    // observé sur le serveur réel.)
    const m2 = new Map<string, boolean>(); // sid → session (1 instance)
    const server2 = http.createServer();
    server2.on("upgrade", (req, socket: Socket, head: Buffer) => {
      const u = new URL(req.url ?? "/", "http://127.0.0.1");
      const pm = /^\/sockjs\/967\/([^/]+)\/websocket$/.exec(u.pathname);
      if (!pm) {
        // Les autres segments (`104`, sans segment) : `404` — l'échec
        // RAPIDE (pas de budget d'attente côté client).
        socket.write("HTTP/1.1 404 Not Found\r\nContent-Type: text/plain\r\nConnection: close\r\n\r\n404");
        socket.end();
        return;
      }
      const sid = pm[1]!;
      m2.set(sid, true);
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${acceptKey(String(req.headers["sec-websocket-key"] ?? ""))}\r\n` +
        "\r\n",
      );
      socket.removeAllListeners();
      let buf: Buffer = Buffer.alloc(0);
      const send = (o: unknown): void => {
        if (!socket.destroyed) {
          socket.write(encodeFrame(OPCODE_TEXT, Buffer.from("a" + JSON.stringify([JSON.stringify(o)]), "utf8"), false));
        }
      };
      const pump = (chunk: Buffer): void => {
        buf = Buffer.concat([buf, chunk]);
        const { frames, rest } = decodeFrames(buf);
        buf = rest;
        for (const f of frames) {
          if (f.opcode === OPCODE_CLOSE) {
            socket.destroy();
            return;
          }
          if (f.opcode !== OPCODE_TEXT) continue;
          const s = f.data.toString("utf8");
          if (!s.startsWith("[")) continue; // le client monte ["<json string>"]
          let m2f: { msg?: string; id?: string; method?: string };
          try {
            const arr = JSON.parse(s) as unknown[];
            m2f = JSON.parse(arr[0] as string) as typeof m2f;
          } catch {
            continue;
          }
          if (m2f.msg === "connect") send({ msg: "connected", version: "1", session: sid });
          else if (m2f.msg === "method") {
            const name = String(m2f.method ?? "");
            ddpLog.push(name);
            if (name === "named_query_getCoachClients") send({ msg: "result", id: String(m2f.id ?? ""), result: CLIENTS });
            else send({ msg: "error", id: String(m2f.id ?? ""), error: { error: 403, reason: "méthode DDP inconnue", method: name } });
          }
        }
      };
      socket.on("data", pump);
      if (head.length > 0) pump(head);
    });
    const port2 = await new Promise<number>((resolve) => {
      server2.listen(0, "127.0.0.1", () => resolve((server2.address() as AddressInfo).port));
    });
    const ep = { sockjsBase: `http://127.0.0.1:${port2}/sockjs`, service: "", origin: `http://127.0.0.1:${port2}` };
    const client = new DdpClient(ep, TOKEN, 8000, "qcfb0001");
    // Le `connect` est là que le **repli** se joue (le `104` → `404` rapide,
    // puis le `967`) : sans le `connected` accusé, les `method` suivantes
    // n'iraient pas.
    await client.connect();
    const r = await client.call("named_query_getCoachClients", [{ filters: { _id: { $in: ["c-1", "c-2"] } } }]);
    expect(r).toEqual(CLIENTS);
    // La trame a bel et bien été servie APRÈS le repli sur le `967`.
    expect(ddpLog.at(-1)).toBe("named_query_getCoachClients");
    client.close();
    await new Promise<void>((resolve) => {
      server2.closeAllConnections();
      server2.close(() => resolve());
    });
  });
});

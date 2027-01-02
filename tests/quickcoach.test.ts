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
 * performances datées → bibliothèque → planCreate (ampt, cookie — corps
 * `{ clientId, coachId, title, workoutConfig }`, le plan créé **vide**) +
 * les mutations DDP `workoutDetails.update*` + `workout.publishWorkoutToClient`.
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
// `[{ _id, text, userId, activate, createdAt }]` — le **titre** est dans
// `text` (PAS `name`), scoping sur l'`userId` du coach. Le champ est
// `activate` (PAS `active` — le filtre `active` est refusé live).
const EXERCISES = [
  // `urlVideo`/`notes` : la forme **live** de la mutation — le connecteur
  // les porte vers `updateMovementWithExercise` (la vidéo de démo + notes).
  { _id: "ex-bench", text: "Développé couché", userId: COACH_ID, activate: true, urlVideo: "https://api.quickcoach.fit/public/exercise-templates/bench-press-barbell.mp4", notes: "Note de démo." },
  { _id: "ex-dips", text: "Dips", userId: COACH_ID, activate: true },
  // « Squat - BOSU » : aussi dans le **catalogue** (`TEMPLATES`) — le dédoublonnage
  // du search renvoie l'entrée **bibliothèque** (planifiable) en premier.
  { _id: "ex-squat", text: "Squat - BOSU", userId: COACH_ID, activate: true },
];
// Le **catalogue intégré** de l'app (les `templates` du search du builder).
// **Planifiables directement** par HALex : `planWorkout` les importe
// silencieusement dans la bibliothèque du coach (le flux **natif de
// l'app** — l'`_id` de la bibliothèque est **nouveau** — cf. live :
// « Squat - BOSU » = `cDQJpJkXTmS8FJ66M` en bibliothèque,
// `nZ6Ncaj8Fjy425EDc` en catalogue).
//  - `tpl-squat-bosu` : « Squat - BOSU » est **déjà** en bibliothèque
//    (`ex-squat`) → le cas **CONFLIT** (on planifie la copie existante).
const TEMPLATES = [
  { _id: "tpl-squat-bosu", title: "Squat - BOSU" },
  { _id: "tpl-squat-cable", title: "Squat - Cable Machine" },
  { _id: "tpl-bench-press", title: "Bench Press - Barbell" },
  { _id: "tpl-lunges", title: "Lunges - Bodyweight" },
];
// Les **plans** du client c-1 — la forme **live** de
// `named_query_getPlanOverview` (la **liste** de l'app — `getWorkouts` et
// `previewGetWorkouts` n'existent pas en production) : une ligne = un
// plan, `{ _id, title, clientId, statusCompleteDate? }` — le
// `statusCompleteDate` est en **epoch ms (nombre)** et est porté
// **seulement si le plan a été TERMINÉ** par le client (les plans
// « à venir »/brouillon n'en portent pas). HALex ne lit que les séances
// **terminées** (une `statusCompleteDate`).
const PLANS = [
  // Le **modèle live** de l'app : `creationStatus` (DRAFT/READY) × `status`
  // (pending/skipped/done) → les 4 cartes (Brouillons / À venir / Sautés /
  // Terminés). `statusCompleteDate` (epoch ms) = seulement si TERMINÉ.
  { _id: "w-1", title: "Pectoraux", clientId: "c-1", statusCompleteDate: Date.parse("2026-11-20T18:00:00Z"), creationStatus: "READY", status: "done" },
  { _id: "w-2", title: "Jambes", clientId: "c-1", statusCompleteDate: Date.parse("2026-12-02T17:30:00Z"), creationStatus: "READY", status: "skipped" },
  { _id: "w-3", title: "Hors fenêtre", clientId: "c-1", statusCompleteDate: Date.parse("2020-01-15T15:00:00Z"), creationStatus: "DRAFT", status: "pending" },
  // Un plan **en attente** (pas de `statusCompleteDate`) — DOIT être écarté
  // de la lecture (ce n'est pas une « séance » réalisée).
  { _id: "w-4", title: "Plan à venir", clientId: "c-1", creationStatus: "READY", status: "pending" },
];
// Les **lignes** de chaque plan — la forme **live** de
// `named_query_getWorkoutDetails` : les valeurs sont des **chaînes**
// (`"4"`, `"90sec"`), la ligne d'en-tête de superset est sans `movement`,
// pas de `rpe`.
const DETAILS: Record<
  string,
  { _id: string; workoutId: string; movement?: string; sets?: string; reps?: string; rest?: string; superset?: string; order: number; suborder?: number }[]
> = {
  "w-1": [
    // Ligne d'en-tête de superset (sans `movement`) + l'exercice.
    { _id: "w-1:h", workoutId: "w-1", superset: "true", order: 100000 },
    { _id: "w-1:1", workoutId: "w-1", movement: "Développé couché", sets: "4", reps: "5", rest: "90sec", order: 100000, suborder: 100000 },
  ],
  "w-2": [{ _id: "w-2:1", workoutId: "w-2", movement: "Squat", sets: "5", reps: "5", rest: "120sec", order: 100000, suborder: 100000 }],
  "w-3": [{ _id: "w-3:1", workoutId: "w-3", movement: "Tractions", sets: "3", reps: "8", rest: "60sec", order: 100000, suborder: 100000 }],
};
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
// Les **LOGS** de performance par **exercice** — la forme **live** de
// `named_query_getExercisePerformanceLogs` : une ligne = le log d'UNE
// **réponse** du client pour UN exercice (`{ createdAt, result, isCompleted,
// sets: [{ reps, weight, unit }] }`). Le `result` est la chaîne de la
// réponse (« 4×5 ») ; les lignes **vides** (`result` `-`/`""`/`" "`) sont
// écartées par le filtre live (`$exists` + `$nin`).
const PERF_LOGS = [
  { _id: "pl-1", clientId: "c-1", exerciseId: "ex-bench", createdAt: "2026-11-20T18:00:00Z", result: "4×5", isCompleted: true, sets: [{ reps: 5, weight: 82.5, unit: "kg" }, { reps: 5, weight: 82.5, unit: "kg" }] },
  { _id: "pl-2", clientId: "c-1", exerciseId: "ex-bench", createdAt: "2026-11-27T18:10:00Z", result: "4×5", isCompleted: true, sets: [{ reps: 5, weight: 85, unit: "kg" }] },
  { _id: "pl-3", clientId: "c-1", exerciseId: "ex-squat", createdAt: "2026-12-02T17:30:00Z", result: "5×5", isCompleted: true, sets: [{ reps: 5, weight: 81.5, unit: "kg" }, { reps: 5, weight: 81.5, unit: "kg" }] },
  { _id: "pl-4", clientId: "c-1", exerciseId: "ex-squat", createdAt: "2020-01-15T15:00:00Z", result: "3×8", isCompleted: true, sets: [{ reps: 8, weight: 60, unit: "kg" }] },
  // Une réponse « vide » (`result` `-`) — écartée par le filtre live.
  { _id: "pl-5", clientId: "c-1", exerciseId: "ex-bench", createdAt: "2026-12-10T10:00:00Z", result: "-", isCompleted: false, sets: [] },
];
// Les **questions** du COACH — la forme **live** de
// `named_query_getCoachQuestionnaire` (`{ filters: { userId: coachId } }` —
// l'`userId` = l'`_id` du **coach**, PAS le `clientId`).
const QUESTIONS = [
  { _id: "q-1", text: "Comment s'est passée ta séance ?", userId: COACH_ID },
  { _id: "q-2", text: "As-tu ressenti une douleur ou une gêne ?", userId: COACH_ID },
];
// Les **réponses** du CLIENT — la forme **live** de
// `named_query_getClientCoachQuestionnarie` (**typo live conservé**)
// (`{ filters: { clientId, answered: true }, options: { sort: { createdAt:
// -1 }, limit: 8 } }`) : `questionId` → l'`_id` de la question, `answer` →
// le texte libre de la réponse.
const ANSWERS = [
  { _id: "a-1", clientId: "c-1", createdAt: "2026-12-05T19:00:00Z", questionId: "q-1", answer: "Très bien, charges tenues, PR au développé.", answered: true },
  { _id: "a-2", clientId: "c-1", createdAt: "2026-11-28T19:00:00Z", questionId: "q-2", answer: "Rien de signalé, tout est dans le standard.", answered: true },
  // PAS répondu — écartée par le filtre live (`answered: true`).
  { _id: "a-3", clientId: "c-1", createdAt: "2026-12-20T19:00:00Z", questionId: "q-1", answer: "", answered: false },
];

// --- Journal des requêtes (assertions de contrat) --------------------------
const ddpLog: string[] = []; // noms des méthodes DDP servies.
const createdPlans: { planId: string; body: Record<string, unknown> }[] = [];
/** Les `POST /api/v2/plans/delete` (la **suppression** de plan). */
const deletedPlans: { planId: string; coachId: string }[] = [];
const published: Record<string, unknown>[] = []; // les `workout.publishWorkoutToClient`.
/** Les lignes `workoutDetails` **vides** créées par `planCreate` (par plan). */
const workoutRows: Record<string, string[]> = {};
/** Les mutations `workoutDetails.update*` (par ordre). */
const detailMutations: Record<string, unknown>[] = [];
/** Les `workout.updateNotes` (les **notes globales** du plan). */
const noteUpdates: Record<string, unknown>[] = [];
/** Les `workoutDetail.updateNotes` (la **note par exercice**). */
const detailNoteUpdates: Record<string, unknown>[] = [];
/** Les `workoutDetail.transformSuperset` (la **création** des supersets). */
const supersetsTransformed: { first?: string; supersetId?: string }[] = [];
/** Les `workoutDetail.injectSupersetItem` (les **injections** dans les supersets). */
const supersetsInjected: { _id?: string; supersetId?: string; injectSuborder?: number }[] = [];
/** Les `_id` de lignes qui existent (le check de scope des mutations). */
function rowExists(id: string | undefined): boolean {
  return Object.values(workoutRows).some((rows) => rows.includes(id ?? ""));
}
/** La ligne `id` appartient-elle au plan `wid` ? (le `_id` de ligne = `${planId}:n`). */
function rowOf(id: string | undefined, wid: string): boolean {
  return (id ?? "").startsWith(`${wid}:`);
}
let planCounter = 0;
/** Compteur des ids de superset émulés (le `result` de `transformSuperset`). */
let supCounter = 0;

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
        // Le corps **live** : `{ clientId, coachId, title, workoutConfig }` —
        // le plan est créé **vide** (pas de `details`). Le `result` :
        // `{ res: "Success", _id }`. Le plan porte des **lignes**
        // `workoutDetails` (l'app les remplit par les mutations
        // `workoutDetails.update*`) — le plan est créé avec **6 lignes
        // vides** (live) : l'émulé en pose 6 (au-delà de 6 exercices,
        // `detail.insert` en ajoute — trame live).
        workoutRows[planId] = [`${planId}:1`, `${planId}:2`, `${planId}:3`, `${planId}:4`, `${planId}:5`, `${planId}:6`];
        createdPlans.push({ planId, body: b });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ res: "Success", _id: planId }));
      });
      return;
    }
    if (req.method === "POST" && p === "/api/v2/plans/delete") {
      // La **suppression** de plan — l'ampt **v2** (pas v1) : corps
      // `{ planIds: [planId], coachId }` → `{ res: "Success", _ids }` (le
      // cookie `autologin_token`, comme le `planCreate`). L'émulé : journalise
      // (le `coachId` doit matcher — le check de scope de l'ampt).
      if (!hasToken) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Coach not found" }));
        return;
      }
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const b = JSON.parse(body) as { planIds?: string[]; coachId?: string };
        if (b.coachId !== COACH_ID) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Coach mismatch" }));
          return;
        }
        const ids = Array.isArray(b.planIds) ? b.planIds : [];
        deletedPlans.push({ planId: ids[0] ?? "", coachId: b.coachId ?? "" });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ res: "Success", _ids: ids }));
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
          } else if (name === "named_query_getPlanOverview") {
            // La **liste live** des plans du client — `{ filters: { clientId } }`
            // (scoped). Le `result` = les lignes plan (`{ _id, title,
            // clientId, statusCompleteDate? }` — epoch ms, seulement si
            // TERMINÉ). L'émulé scope sur le `clientId` et renvoie `PLANS`.
            const cid = (params[0] as { filters?: { clientId?: string } } | undefined)?.filters?.clientId;
            result(PLANS.filter((p) => p.clientId === cid));
          } else if (name === "exercises.searchForPlanBuilder") {
            // La **recherche** d'exercices du builder de plan — la méthode
            // **live** de l'app `{ query, coachId }` (méthode plain). Le
            // `result` est un **objet** `{ tasks, templates }` :
            //  - `tasks` = la **bibliothèque du coach** (ce qui est
            //    planifiable — le `quickcoachExerciseId`),
            //  - `templates` = le **catalogue intégré** de l'app (référence).
            // L'émulé scope sur `coachId` et filtre `EXERCISES` (tasks) et
            // `TEMPLATES` (catalogue) sur `query`.
            const p = params[0] as { query?: string; coachId?: string };
            if (p?.coachId !== COACH_ID) err("This request isn't allowed.");
            const q = String(p?.query ?? "").toLowerCase();
            result({
              tasks: EXERCISES.filter((e) => q === "" || e.text.toLowerCase().includes(q)),
              templates: TEMPLATES.filter((t) => q === "" || t.title.toLowerCase().includes(q)),
            });
          } else if (name === "named_query_getExercisePerformanceCoach") {
            // Le **Historique** des performances — la forme **live** de
            // l'app : `{ filters: { clientId }, options: { limit, skip } }`
            // (scoped sur le `clientId`).
            const f = (params[0] as { filters?: { clientId?: string } } | undefined)?.filters;
            result(PERF_ROWS.filter((r) => r.clientId === f?.clientId));
          } else if (name === "named_query_getExercisePerformanceLogs") {
            // Les **LOGS** de performance par **exercice** — la trame
            // **live** : `{ filters: { clientId, exerciseId, result: {
            // $exists: true, $nin: ["-",""," "] } }, options: { sort: {
            // createdAt: 1 } }` (scoped). L'émulé applique le **check de
            // scope** (le `clientId` + l'`exerciseId` doivent contraindre
            // — sinon « This request isn't allowed. ») et le **filtre live**
            // sur `result` (les réponses vides ne rentrent **jamais**).
            const f = (params[0] as {
              filters?: { clientId?: string; exerciseId?: string; result?: { $exists?: boolean; $nin?: string[] } };
            } | undefined)?.filters;
            if (!f?.clientId || !f?.exerciseId) err("This request isn't allowed.");
            let rows = PERF_LOGS.filter((l) => l.clientId === f?.clientId && l.exerciseId === f?.exerciseId);
            if (f?.result?.$exists) rows = rows.filter((l) => typeof l.result === "string" && l.result.length > 0);
            const nin = f?.result?.$nin;
            if (Array.isArray(nin)) rows = rows.filter((l) => !nin!.includes(l.result));
            result(rows);
          } else if (name === "named_query_getCoachQuestionnaire") {
            // Le **questionnaire du COACH** — la trame **live** :
            // `{ filters: { userId } }` — l'`userId` = l'`_id` du **coach**
            // (PAS le `clientId`). Scoped : `userId` doit matcher.
            const f = (params[0] as { filters?: { userId?: string } } | undefined)?.filters;
            if (f?.userId !== COACH_ID) err("This request isn't allowed.");
            result(QUESTIONS.filter((q) => q.userId === f?.userId));
          } else if (name === "named_query_getClientCoachQuestionnarie") {
            // Les **réponses** du CLIENT (le **feedback**) — la trame
            // **live** (le **typo « narie »** est le nom réel de la query) :
            // `{ filters: { clientId, answered: true }, options: { sort: {
            // createdAt: -1 }, limit: 8, skip: 0 } }`. L'émulé : le `clientId`
            // doit contraindre + `answered` = `true` (les réponses **pas**
            // répondues ne rentrent jamais), tri `createdAt` décroissant.
            const f = (params[0] as { filters?: { clientId?: string; answered?: boolean } } | undefined)?.filters;
            if (f?.clientId !== "c-1" || f?.answered !== true) err("This request isn't allowed.");
            result(
              ANSWERS.filter((a) => a.clientId === f?.clientId && a.answered === true).sort((a, b) =>
                a.createdAt < b.createdAt ? 1 : -1,
              ),
            );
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
            // `params: [{ filters: { userId: <coach> } }]`. Le `result` live :
            // `[{ _id, text, userId, activate, createdAt }]` — le **titre**
            // est dans `text`. Le **check de scope** live rejette le filtre
            // `active` (le champ est `activate`, pas `active`) : l'émulé
            // refuse si `active` est présent. `search` → regex sur `text`.
            const f = (params[0] as { filters?: { userId?: string; active?: boolean; search?: string } } | undefined)?.filters;
            if (f?.active !== undefined) err("This request isn't allowed.");
            if (f?.userId !== COACH_ID) err("This request isn't allowed.");
            const q = String(f?.search ?? "").toLowerCase();
            result(EXERCISES.filter((e) => q === "" || e.text.toLowerCase().includes(q)));
          } else if (name === "exerciseTemplates.checkForConflicts") {
            // L'**import silencieux** catalogue → bibliothèque (l'app :
            // `TemplateLibrary`) — la forme **live** : `{ exercises:
            // [templateId] }`. Le `result` DDP est un **tableau**
            // `[erreur, données]` : `[]` = pas de conflit (l'import est
            // **fait** : une **nouvelle** ligne bibliothèque apparaît) ;
            // `[null, conflits]` = les templates dont le coach a déjà une
            // copie (les **conflits** — `{ template: { _id }, _id, text }`).
            // L'émulé : les templates du catalogue **sans** copie existante
            // (même `text` en `EXERCISES`) sont **importés** (une nouvelle
            // ligne) ; ceux avec → les **conflits**. Une réf inconnue →
            // `[]` (no-op silencieux — le diff du connecteur ne trouve pas
            // de nouvelle ligne → échec lisible).
            const p = params[0] as { exercises?: string[] };
            const ids = Array.isArray(p?.exercises) ? p.exercises : [];
            const conflicts: { template: { _id: string }; _id: string; text: string }[] = [];
            for (const id of ids) {
              const tpl = TEMPLATES.find((t) => t._id === id);
              if (!tpl) continue; // inconnue du catalogue : rien (no-op)
              const copy = EXERCISES.find((e) => e.text === tpl.title);
              if (copy) conflicts.push({ template: { _id: tpl._id }, _id: copy._id, text: copy.text });
              else {
                // L'import : la **nouvelle** ligne bibliothèque (l'`_id`
                // est **nouveau** — le diff du connecteur par `_id`).
                EXERCISES.push({ _id: `imp-${tpl._id}`, text: tpl.title, userId: COACH_ID, activate: true });
              }
            }
            result(conflicts.length > 0 ? [null, conflicts] : []);
          } else if (name === "named_query_getWorkoutDetails") {
            // Les **lignes** du plan (la lecture du builder) — la forme
            // **live** : `{ filters: { workoutId }, options: { sort:
            // { order: 1, suborder: 1 } } }`. Le `result` = les lignes
            // `workoutDetails` : pour un **plan existant** (la lecture des
            // séances) l'émulé renvoie `DETAILS[wid]` (les valeurs **chaînes**
            // du live) ; pour un plan **créé** (le flux `planCreate` de
            // l'écriture) les **lignes vides** posées par l'émulé
            // (`workoutRows[wid]` — le `_id` seulement).
            const wid = (params[0] as { filters?: { workoutId?: string } } | undefined)?.filters?.workoutId;
            if (DETAILS[wid ?? ""]) result(DETAILS[wid ?? ""]);
            result((workoutRows[wid ?? ""] ?? []).map((id) => ({ _id: id })));
          } else if (name === "workoutDetails.updateMovementWithExercise") {
            // L'**exercice** de la ligne — la forme **live** : `{ _id,
            // movement, exerciseId, images }` — la `movement` = le **titre**
            // affiché, l'`exerciseId` = l'`_id` de la bibliothèque.
            const p = params[0] as { _id?: string; movement?: string; exerciseId?: string };
            if (!rowExists(p?._id)) err("ligne inconnue");
            detailMutations.push({ op: "movement", ...p });
            result(null);
          } else if (name === "detail.insert") {
            // L'**ajout** d'une ligne vide au plan — la trame **live** :
            // `params: [{ planId }]` (méthode plain DDP). Le plan est créé
            // avec **6 lignes vides** : au-delà de 6 exercices, l'app
            // ajoute des lignes. L'émulé : une nouvelle ligne vide (le
            // `result` n'est **pas** capturé — le connecteur **re-lit**
            // `named_query_getWorkoutDetails`).
            const p = params[0] as { planId?: string };
            if (!createdPlans.some((x) => x.planId === p?.planId)) err("plan inconnu");
            const rows = workoutRows[p?.planId ?? ""] ?? [];
            rows.push(`${p?.planId}:${rows.length + 1}`);
            result(null);
          } else if (name === "workout.updateNotes") {
            // Les **notes globales** du plan — la trame **live** :
            // `params: [{ _id, notes }]` — le `notes` est du **HTML**
            // (l'éditeur riche de l'app : `"<p>test</p>"`).
            const p = params[0] as { _id?: string; notes?: string };
            if (!createdPlans.some((x) => x.planId === p?._id)) err("plan inconnu");
            noteUpdates.push({ _id: p?._id, notes: p?.notes });
            result(null);
          } else if (name === "workoutDetail.updateNotes") {
            // La **note par exercice** — la trame **live** :
            // `params: [{ _id, exerciseId, notes }]` — `_id` = la **ligne**,
            // `exerciseId` = l'`_id` de la bibliothèque, `notes` = du
            // **HTML** (l'éditeur riche de l'app). L'émulé : journalise.
            const p = params[0] as { _id?: string; exerciseId?: string; notes?: string };
            if (!rowExists(p?._id)) err("ligne inconnue");
            detailNoteUpdates.push({ _id: p?._id, exerciseId: p?.exerciseId, notes: p?.notes });
            result(null);
          } else if (name === "workoutDetails.updateField") {
            // Un **champ** de la ligne — la forme **live** : `{ _id, field,
            // value }` — les `value` sont des **chaînes** (`"10"`, `"3"`,
            // `"90sec"`).
            const p = params[0] as { _id?: string; field?: string; value?: string };
            if (!rowExists(p?._id)) err("ligne inconnue");
            detailMutations.push({ op: "field", ...p });
            result(null);
          } else if (name === "workoutDetail.transformSuperset") {
            // La **création** d'un superset — la méthode de l'app **courante**
            // (absente du bundle v705) : `params: [{ _id }]` — la ligne devient
            // le **1ᵉʳ item** d'un superset **nouveau** (un nouvel id est
            // créé). Le `result` est l'**id du superset** (chaîne) : l'émulé en
            // pose une (`sup-<n>`), journalisée.
            const p = params[0] as { _id?: string };
            if (!rowExists(p?._id)) err("ligne inconnue");
            const sid = `sup-${++supCounter}`;
            supersetsTransformed.push({ first: p?._id, supersetId: sid });
            result(sid);
          } else if (name === "workoutDetail.injectSupersetItem") {
            // L'**injection** d'une ligne dans un superset — la trame **live** :
            // `params: [{ _id, supersetId, injectSuborder }]` (le
            // `injectSuborder` live = `200000`). L'émulé : journalise.
            const p = params[0] as { _id?: string; supersetId?: string; injectSuborder?: number };
            if (!rowExists(p?._id)) err("ligne inconnue");
            if (!p?.supersetId) err("supersetId manquant");
            supersetsInjected.push({ _id: p?._id, supersetId: p?.supersetId, injectSuborder: p?.injectSuborder });
            result(null);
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

  it("fetchWorkouts : les séances TERMINÉES du client (named_query_getPlanOverview)", async () => {
    const rows = await connector.fetchWorkouts(TOKEN_CREDS(TOKEN), C1, WINDOW);
    // La liste via `named_query_getPlanOverview` + les **lignes** de chaque
    // plan terminé via `named_query_getWorkoutDetails`.
    expect(ddpLog).toContain("named_query_getPlanOverview");
    expect(ddpLog).toContain("named_query_getWorkoutDetails");
    expect(rows.length).toBe(2);
    const first = rows[0]!;
    // Une séance **terminée** est `completed` — le pare-feu ne la marquera
    // JAMAIS `planned` (même si sa date est aujourd'hui).
    expect(first.completed).toBe(true);
    expect(first.date).toBe("2026-11-20");
    expect(first.title).toBe("Pectoraux");
    // Les valeurs live sont des **chaînes** (`"4"`, `"90sec"`).
    expect(first.summary).toMatchObject({ movement: "Développé couché", sets: "4", reps: "5" });
    // Le détail « série par série » = les **lignes** du plan — la ligne
    // d'en-tête de superset (sans `movement`) est écartée.
    expect(first.detail).toMatchObject({ sets: "4", reps: "5", rest: "90sec" });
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

  it("searchLibrary : « squat » → la LISTE COMPLÈTE (biblio + catalogue, dédoublonné)", async () => {
    // Le `result` de `searchForPlanBuilder` est un **objet** `{ tasks,
    // templates }` — l'attendre comme un tableau donnait `[]` (le bug).
    // HALex renvoie les **deux** (la liste complète que l'app montre) :
    //  - « Squat - BOSU » est **dédoublonné** (la **bibliothèque** passe
    //    d'abord — planifiable — `ex-squat`) ;
    //  - « Squat - Cable Machine » est le **catalogue intégré** (à
    //    importer — `tpl-squat-cable`).
    const matches = await connector.searchLibrary!(TOKEN_CREDS(TOKEN), "squat", 5);
    expect(matches.length).toBe(2);
    expect(matches[0]!.title).toBe("Squat - BOSU");
    expect(matches[0]!.quickcoachExerciseId).toBe("ex-squat");
    expect(matches[1]!.title).toBe("Squat - Cable Machine");
    expect(matches[1]!.quickcoachExerciseId).toBe("tpl-squat-cable");
  });

  it("planWorkout : STRUCTURÉE → planCreate (ampt, plan VIDE) + mutations DDP + publication (PAS de date)", async () => {
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force Pecs",
      date: "2026-12-26",
      exercises: [
        { quickcoachExerciseId: "ex-bench", sets: 4, reps: 5, rest: 90, superset: "S1" },
        { quickcoachExerciseId: "ex-dips", sets: 3, reps: 8, rest: 60, superset: "S1" },
      ],
    });
    expect(res.ok).toBe(true);
    expect(res.externalEventId).toBe("plan-1");
    // Le corps `planCreate` — la forme **live** : `{ clientId, coachId,
    // title, workoutConfig }` — le plan est créé **VIDE** (PAS de `details`).
    const created = createdPlans[0]!;
    expect(created.body.clientId).toBe("c-1");
    expect(created.body.coachId).toBe(COACH_ID);
    expect(created.body.title).toBe("Force Pecs");
    expect(created.body.workoutConfig).toEqual({ sets: true, reps: true, rest: true, other: true, other1: true, other2: true });
    expect(created.body.details).toBeUndefined();
    // Les **mutations** (DDP) — par exercice : `updateMovementWithExercise`
    // (le **titre** de la bibliothèque + l'`exerciseId`) + `updateField`
    // (`reps`/`sets`/`rest` — les `value` sont des **chaînes**).
    expect(ddpLog).toContain("named_query_getWorkoutDetails");
    expect(ddpLog.filter((n) => n === "workoutDetails.updateMovementWithExercise").length).toBe(2);
    expect(ddpLog.filter((n) => n === "workoutDetails.updateField").length).toBe(6);
    const movBench = detailMutations.find((m) => m.op === "movement" && m.exerciseId === "ex-bench") as { movement?: string; urlVideo?: string; notes?: string };
    expect(movBench?.movement).toBe("Développé couché");
    // La forme **live** de la mutation porte aussi `urlVideo` + `notes`
    // (la vidéo de démo + les notes de la bibliothèque).
    expect(movBench?.urlVideo).toBe("https://api.quickcoach.fit/public/exercise-templates/bench-press-barbell.mp4");
    expect(movBench?.notes).toBe("Note de démo.");
    const fieldOf = (field: string, _id: string): string | undefined =>
      (detailMutations.find((m) => m.op === "field" && m.field === field && m._id === _id) as { value?: string })?.value;
    expect(fieldOf("reps", "plan-1:1")).toBe("5");
    expect(fieldOf("sets", "plan-1:1")).toBe("4");
    expect(fieldOf("rest", "plan-1:1")).toBe("90sec");
    expect(fieldOf("reps", "plan-1:2")).toBe("8");
    expect(fieldOf("sets", "plan-1:2")).toBe("3");
    expect(fieldOf("rest", "plan-1:2")).toBe("60sec");
    // Les **superset(s)** : les deux exercices partagent le libellé « S1 »
    // → `workoutDetail.transformSuperset` (la 1ʳᵉ ligne `plan-1:1`) +
    // `workoutDetail.injectSupersetItem` (la 2ᵉ `plan-1:2`, l'`injectSuborder`
    // live = `200000`). Les méthodes sont de l'app **courante** (absentes du
    // bundle v705).
    expect(ddpLog).toContain("workoutDetail.transformSuperset");
    expect(ddpLog.filter((n) => n === "workoutDetail.injectSupersetItem").length).toBe(1);
    expect(supersetsTransformed[0]!.first).toBe("plan-1:1");
    expect(supersetsInjected[0]!._id).toBe("plan-1:2");
    expect(supersetsInjected[0]!.supersetId).toBe(supersetsTransformed[0]!.supersetId);
    expect(supersetsInjected[0]!.injectSuborder).toBe(200000);
    // La **publication** — la méthode **live** `workout.publishWorkoutToClient`
    // `{ clientId, workoutId }` (méthode plain DDP — trame devtools).
    expect(ddpLog).toContain("workout.publishWorkoutToClient");
    expect(published[0]!.clientId).toBe("c-1");
    expect(published[0]!.workoutId).toBe("plan-1");
  });

  it("planWorkout : 3 exercices (2 groupés + 1 seul) → UN superset (2 items), le 3ᵉ hors groupe", async () => {
    // La séquelle [S, S, ∅] : les 2 premiers (même libellé « Squats »)
    // forment le superset (transform + 1 injection) ; le 3ᵉ (sans libellé)
    // reste une ligne ordinaire (pas d'injection).
    const beforeT = supersetsTransformed.length;
    const beforeI = supersetsInjected.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Jambes supersets",
      date: "2026-12-28",
      exercises: [
        { quickcoachExerciseId: "ex-squat", sets: 4, reps: 5, rest: 90, superset: "Squats" },
        { quickcoachExerciseId: "ex-dips", sets: 3, reps: 8, rest: 60, superset: "Squats" },
        { quickcoachExerciseId: "ex-bench", sets: 4, reps: 5, rest: 90 },
      ],
    });
    expect(res.ok).toBe(true);
    // Le transform porte la 1ʳᵉ ligne du groupe ; l'injection porte la 2ᵉ.
    expect(supersetsTransformed.length).toBe(beforeT + 1);
    expect(supersetsInjected.length).toBe(beforeI + 1);
    const t = supersetsTransformed.at(-1)!;
    const i = supersetsInjected.at(-1)!;
    // Le groupe est les 2 **premiers** exercices (les lignes `…:1`/`…:2` du
    // plan créé) — le 3ᵉ n'est **pas** injecté.
    expect(i.supersetId).toBe(t.supersetId);
    expect(i._id).not.toBe(t.first);
    // Le 3ᵉ exercice (sans libellé) n'est **jamais** l'`_id` d'une injection.
    const planId = createdPlans.at(-1)!.planId;
    expect(i._id).toBe(`${planId}:2`);
    expect(t.first).toBe(`${planId}:1`);
  });

  it("listPlans : les plans du client (named_query_getPlanOverview) → [{ planId, title, status }]", async () => {
    const plans = await connector.listPlans!(TOKEN_CREDS(TOKEN), C1);
    // Le **listing** porte TOUS les plans du client (y compris le « à venir » —
    // pas seulement les terminés) : le `planId` = l'`_id` (la cible de
    // `deletePlan`), le `title` = le titre du plan.
    expect(plans.length).toBe(4);
    expect(plans[0]!.planId).toBe("w-1");
    expect(plans[0]!.title).toBe("Pectoraux");
    expect(plans.map((p) => p.planId)).toEqual(["w-1", "w-2", "w-3", "w-4"]);
    // Le **statut** — le modèle live `creationStatus` × `status` → les 4
    // cartes (Terminé / Sauté / Brouillon / À venir).
    expect(plans.map((p) => p.status)).toEqual(["done", "skipped", "draft", "upcoming"]);
  });

  it("deletePlan : POST /api/v2/plans/delete (corps { planIds, coachId }) → res Success", async () => {
    const del = await connector.deletePlan!(TOKEN_CREDS(TOKEN), C1, "w-1");
    expect(del.ok).toBe(true);
    // Le corps **live** : `{ planIds: [planId], coachId }` — l'émulé journalise
    // (le `coachId` doit matcher — le check de scope de l'ampt).
    expect(deletedPlans.length).toBeGreaterThan(0);
    expect(deletedPlans.at(-1)!.planId).toBe("w-1");
    expect(deletedPlans.at(-1)!.coachId).toBe(COACH_ID);
  });

  it("performanceLogs : named_query_getExercisePerformanceLogs → les LOGS de l'exercice (fenêtre stricte)", async () => {
    // La trame **live** : `{ filters: { clientId, exerciseId, result: { $exists: true, $nin: [...] } }, options: { sort: { createdAt: 1 } } }`
    // — une ligne = le log d'UNE **réponse** du client (la `result` + la `weight` du 1ᵉʳ set).
    const logs = await connector.performanceLogs!(TOKEN_CREDS(TOKEN), C1, "ex-bench", WINDOW);
    expect(ddpLog).toContain("named_query_getExercisePerformanceLogs");
    // 2 logs dans la fenêtre (le 3ᵉ — `result` `-` — est écarté par le
    // **filtre live** ; il n'y a pas de log `ex-bench` hors fenêtre).
    expect(logs.length).toBe(2);
    expect(logs.map((l) => l.date)).toEqual(["2026-11-20", "2026-11-27"]);
    expect(logs.map((l) => l.result)).toEqual(["4×5", "4×5"]);
    // La `weight` du **1ᵉʳ** set.
    expect(logs[0]!.weight).toBe(82.5);
    expect(logs[1]!.weight).toBe(85);
  });

  it("performanceLogs : la fenêtre est stricte (2020 hors plage)", async () => {
    const logs = await connector.performanceLogs!(TOKEN_CREDS(TOKEN), C1, "ex-squat", WINDOW);
    expect(logs.length).toBe(1);
    expect(logs[0]!.date).toBe("2026-12-02");
    expect(logs[0]!.result).toBe("5×5");
    expect(logs[0]!.weight).toBe(81.5);
  });

  it("clientFeedback : les réponses du client (appariées aux questions du coach)", async () => {
    // Deux queries : `named_query_getCoachQuestionnaire` (les **questions**
    // du coach — l'`userId` = l'`_id` du **coach**) +
    // `named_query_getClientCoachQuestionnarie` (les **réponses** du client —
    // le **typo live « narie »** est le nom réel de la query). Chaque
    // réponse est **appariée** à sa **question** (le texte du coach) par
    // `questionId`.
    const fb = await connector.clientFeedback!(TOKEN_CREDS(TOKEN), C1);
    expect(ddpLog).toContain("named_query_getCoachQuestionnaire");
    expect(ddpLog).toContain("named_query_getClientCoachQuestionnarie");
    // La réponse **pas** répondu est écartée (le filtre live `answered: true`),
    // et le tri est `createdAt` **décroissant** (la plus récente d'abord).
    expect(fb.length).toBe(2);
    expect(fb[0]!.date).toBe("2026-12-05");
    expect(fb[0]!.question).toBe("Comment s'est passée ta séance ?");
    expect(fb[0]!.answer).toBe("Très bien, charges tenues, PR au développé.");
    expect(fb[1]!.date).toBe("2026-11-28");
    expect(fb[1]!.question).toBe("As-tu ressenti une douleur ou une gêne ?");
    expect(fb[1]!.answer).toBe("Rien de signalé, tout est dans le standard.");
  });

  it("planWorkout : référence CATALOGUE → import silencieux + plan OK (pas d'étape « importez-le d'abord »)", async () => {
    // Le `quickcoachExerciseId` est un **template** du catalogue intégré
    // (le `halex_search_exercises` en renvoie : « templates ») : HALex
    // l'**importe silencieusement** dans la bibliothèque du coach (le flux
    // **natif de l'app** : `exerciseTemplates.checkForConflicts`) puis
    // planifie avec l'`_id` de la **nouvelle** ligne bibliothèque.
    const before = EXERCISES.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force catalog",
      date: "2026-12-27",
      exercises: [{ quickcoachExerciseId: "tpl-squat-cable", sets: 4, reps: 10, rest: 90 }],
    });
    expect(res.ok).toBe(true);
    expect(res.externalEventId).toBeTruthy();
    // L'**import** : `exerciseTemplates.checkForConflicts` + une **nouvelle**
    // ligne bibliothèque (le `result` `[]` = pas de conflit).
    expect(ddpLog).toContain("exerciseTemplates.checkForConflicts");
    expect(EXERCISES.length).toBe(before + 1);
    const copy = EXERCISES.find((e) => e.text === "Squat - Cable Machine") as { _id: string } | undefined;
    expect(copy).toBeTruthy();
    // La **mutation** porte l'`_id` de la **bibliothèque** (la copie), pas
    // l'id du template, et le **titre** de la ligne.
    const mov = detailMutations.find((m) => m.op === "movement" && m.exerciseId === copy?._id) as { movement?: string } | undefined;
    expect(mov?.movement).toBe("Squat - Cable Machine");
    // La **publication** (le plan est bien créé + publié).
    expect(published.at(-1)!.workoutId).toBe(res.externalEventId);
  });

  it("planWorkout : référence CATALOGUE avec copie existante (CONFLIT) → la copie du coach est planifiée", async () => {
    // « Squat - BOSU » est **déjà** en bibliothèque (`ex-squat`) :
    // `checkForConflicts` renvoie le **conflit** (`[null, [{ template,
    // _id, text }]]`) — HALex planifie la **copie existante** (pas de
    // nouvelle ligne, pas de `applyResolutions`).
    const before = EXERCISES.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force conflict",
      date: "2026-12-28",
      exercises: [{ quickcoachExerciseId: "tpl-squat-bosu", sets: 3, reps: 12 }],
    });
    expect(res.ok).toBe(true);
    expect(ddpLog).toContain("exerciseTemplates.checkForConflicts");
    expect(EXERCISES.length).toBe(before); // PAS de nouvelle ligne (conflit)
    const mov = detailMutations.find((m) => m.op === "movement" && m.exerciseId === "ex-squat") as { movement?: string } | undefined;
    expect(mov?.movement).toBe("Squat - BOSU");
  });

  it("planWorkout : 7 exercices (> 6 lignes de départ) → detail.insert + les 7 lignes remplies", async () => {
    // Le plan est créé avec **6 lignes vides** (live) : le 7ᵉ exercice
    // exige `detail.insert { planId }` (la trame **live** — méthode
    // plain DDP) — puis la **re-lecture** des lignes (le `result` de
    // `detail.insert` n'est pas capturé) et les mutations sur les
    // **7** lignes.
    const exs = Array.from({ length: 7 }, (_, i) => ({
      quickcoachExerciseId: EXERCISES[i % EXERCISES.length]!._id,
      sets: 3,
      reps: 5 + i,
    }));
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force long",
      date: "2026-12-29",
      exercises: exs,
    });
    expect(res.ok).toBe(true);
    const wid = res.externalEventId!;
    // Le **`detail.insert`** est servi (6 lignes de départ → 1 insert).
    expect(ddpLog).toContain("detail.insert");
    // Le plan porte **7** lignes (6 + 1 insérée).
    expect((workoutRows[wid] ?? []).length).toBe(7);
    // Les **7** lignes sont remplies (une `movement` par ligne).
    for (const rowId of workoutRows[wid] ?? []) {
      const mov = detailMutations.find((m) => m.op === "movement" && m._id === rowId) as { movement?: string } | undefined;
      expect(mov?.movement).toBeTruthy();
    }
    // La **publication** du plan (7 exercices).
    expect(published.find((p) => p.workoutId === wid)).toBeTruthy();
  });

  it("planWorkout : description → workout.updateNotes (les notes globales du plan, HTML)", async () => {
    // La `description` de la demande → les **notes globales** du plan :
    // `workout.updateNotes { _id, notes }` (trame **live** :
    // `notes: "<p>test</p>"` — du **HTML** : une ligne = un `<p>`),
    // **avant** la publication.
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force notes",
      date: "2026-12-29",
      description: "Réveil musculaire.\nAller-y progressif.",
      exercises: [{ quickcoachExerciseId: "ex-squat", sets: 3, reps: 5 }],
    });
    expect(res.ok).toBe(true);
    expect(ddpLog).toContain("workout.updateNotes");
    const note = noteUpdates.find((n) => n._id === res.externalEventId) as { notes?: string } | undefined;
    expect(note?.notes).toBe("<p>Réveil musculaire.</p><p>Aller-y progressif.</p>");
  });

  it("planWorkout : instruction → workoutDetail.updateNotes (la note PAR EXERCICE, HTML)", async () => {
    // L'`instruction` d'un exercice → la **note par exercice** :
    // `workoutDetail.updateNotes { _id, exerciseId, notes }` (trame
    // **live** : `_id` = la **ligne**, `exerciseId` = l'`_id` de la
    // bibliothèque, `notes` = du **HTML** — une ligne = un `<p>`).
    // Distinct des **notes globales** du plan (`workout.updateNotes`).
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force note exo",
      date: "2026-12-29",
      exercises: [
        { quickcoachExerciseId: "ex-squat", sets: 3, reps: 5, instruction: "Pousse les genoux vers l'extérieur.\nMonte sur les orteils." },
        { quickcoachExerciseId: "ex-bench", sets: 4, reps: 8 },
      ],
    });
    expect(res.ok).toBe(true);
    // Une seule ligne porte une note (celle de `ex-squat`).
    const wid = res.externalEventId!;
    const noted = detailNoteUpdates.filter((n) => rowOf(n._id as string, wid));
    expect(noted.length).toBe(1);
    const note = noted[0] as { exerciseId?: string; notes?: string };
    // L'`exerciseId` = l'`_id` de la **bibliothèque** (pas l'id de la ligne).
    expect(note.exerciseId).toBe("ex-squat");
    expect(note.notes).toBe("<p>Pousse les genoux vers l'extérieur.</p><p>Monte sur les orteils.</p>");
    // La 2ᵉ ligne (ex-bench) : PAS de note (pas d'`instruction`).
    expect(detailNoteUpdates.filter((n) => rowOf(n._id as string, wid) && (n as { exerciseId?: string }).exerciseId === "ex-bench").length).toBe(0);
  });

  it("planWorkout : référence inconnue (ni bibliothèque ni catalogue) → échec lisible, rien d'écrit", async () => {
    // La réf n'est nulle part : l'import (no-op) ne fait pas apparaître de
    // nouvelle ligne → le **diff** du connecteur échoue **avant** écriture.
    const before = createdPlans.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force bad",
      date: "2026-12-26",
      exercises: [{ quickcoachExerciseId: "ex-FAUX", sets: 1, reps: 1 }],
    });
    expect(res.ok).toBe(false);
    expect(res.message).toMatch(/import/);
    expect(createdPlans.length).toBe(before);
  });

  it("planWorkout (dryRun) : référence CATALOGUE → validation SANS écrire (pas d'import, pas de plan)", async () => {
    // Le dry-run n'écrit **rien** : PAS d'import (pas de
    // `checkForConflicts`), PAS de `planCreate` — la réf catalogue est
    // signalée comme importée silencieusement **à l'exécution**.
    const beforePlans = createdPlans.length;
    const beforeLib = EXERCISES.length;
    const res = await connector.planWorkout!(TOKEN_CREDS(TOKEN), C1, {
      name: "Force dry catalog",
      date: "2026-12-26",
      exercises: [{ quickcoachExerciseId: "tpl-lunges", sets: 4, reps: 10 }],
      dryRun: true,
    });
    expect(res.ok).toBe(true);
    expect(res.dryRun).toBe(true);
    expect(typeof res.preview).toBe("string");
    expect(res.message).toMatch(/importée silencieusement/);
    expect(createdPlans.length).toBe(beforePlans);
    expect(EXERCISES.length).toBe(beforeLib); // l'import n'a PAS eu lieu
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

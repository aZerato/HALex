/**
 * Client DDP sur **WebSocket SockJS** (QuickCoach) — le transport de l'app
 * réelle.
 *
 * Le plan de données QuickCoach est un **DDP** (le wire protocol de Meteor
 * 3.1.2) sur **SockJS** — et le segment vivant du **HAR** de l'app réelle
 * (`wss://app.quickcoach.fit/sockjs/104/<sid>/websocket`) ne sert que le
 * transport **WebSocket** (le `xhr` est refusé `404` en direct — le
 * transport polling est épuisé). Le client est donc un WS **brut** (pas de
 * dépendance : `http(s).request` + reprise du socket sur l'événement
 * `upgrade` — le `WebSocket` global de Node ne permet PAS les headers
 * custom, or l'`Upgrade` doit porter le `Cookie` : le `autologin_token`
 * pour la session authentifiée, et le cookie de **stickiness** du
 * load-balancer pour la reprise).
 *
 * **Wire DDP** (le format RÉEL — **prouvé live**) : chaque trame SockJS est
 * un **tableau JSON** dont l'unique élément est la **chaîne JSON** de
 * l'objet DDP (le double-encodage `JSON.stringify([JSON.stringify(obj)])`
 * côté client) ; le **serveur** répond en `a["<json string>"]` (préfixe
 * SockJS `a`, éléments = chaînes JSON, une 2e `JSON.parse` par élément).
 * Un tableau d'**objets** (`[{"msg":…}]`) ou un **objet nu** est refusé
 * `Bad request` live — l'élément est une **chaîne**, pas un objet. Le
 * `msg` porte le verbe :
 *  - `connect` : `{ "msg":"connect", "version":"1",
 *    ["session": <id de reprise>,] "support":["1","pre2","pre1"] }` —
 *    **pas d'`id`** ; le serveur répond `{ "msg":"connected",
 *    "version":"1", "session": <sid> }` (le client de l'app lit
 *    `e.session`) ; un `connect` non valide est **ignoré** (pas de
 *    `connected`) — c'était l'échec live « pas de trame ready » ;
 *  - `method` : `{ "msg":"method", "id":"<n>", "method":<nom>,
 *    "params":[<args DDP>] }` — les `id` sont des **chaînes**
 *    (`"1"`, `"2"`, … — `_nextMethodId`) ;
 *  - réponses : `{ "msg":"result", "id", "result" }` /
 *    `{ "msg":"error", "id", "error":{ error, reason, details } }` —
 *    l'erreur peut aussi être portée **dans** le `result` (la forme
 *    l'égat, gommée ici : `result` + `error` dans la même trame) ;
 *  - `ping`/`pong` dans les **deux** sens : le serveur envoie
 *    `{msg:"ping", id}` (le client y répond `{msg:"pong", id}`), et le
 *    client de l'app envoie `{msg:"ping"}` toutes les 17,5 s
 *    (`heartbeatInterval`) — le `pong` sans `id` est ignoré ;
 *  - trames SockJS : `h` (cœur, ignoré), `c[…]` (close — la session est
 *    morte), `o` (marqueur d'ouverture — toléré, non attendu : l'open du
 *    transport WS est implicite, c'est l'`101`) ;
 *  - `failed` : `{ "msg":"failed", "version":<suggéré> }` — la
 *    négociation de version DDP : si le `version` suggéré est dans
 *    `SUPPORTED_DDP_VERSIONS`, le client **re-ouvre** avec cette version
 *    (une seule reprise), sinon le segment est en échec.
 *
 * **Load-balancer** (zCloud — le `__zcloud_sticky_sess` observé dans les
 * cookies du navigateur) : la session SockJS est **par instance** ; le
 * cookie de stickiness est posé en `Set-Cookie` sur la réponse `101` (et
 * les `4xx`) : le client le **capture** et le **renvoie** sur les
 * `Upgrade` suivants (comme le navigateur). Session perdue en route
 * (socket fermé, `c`) : **nouvelle session** (nouveau `sid`, chaîne de
 * segments, re-`connect`, renvoi de la trame en attente) — le `onReset` du
 * client DDP de l'app, en boucle (3 reprises).
 *
 * **FRAGILE / NON-OFFICIEL** : le protocole est non documenté (Meteor
 * 3.1.2 / SockJS 1.6.1), le segment `service` de l'URL **tourne** avec les
 * déploiements de l'app (le `104` du HAR est le segment vivant observé) :
 * le client essaie la chaîne `PRODUCTION_SERVICES` dans l'ordre, une
 * `4xx` sur l'`Upgrade` = **échec rapide** (pas de budget d'attente), un
 * segment qui ouvre mais ne répond pas au `connect` = **mort** (budget par
 * segment : 8 s). Les endpoints sont **injectables** (tests émulés
 * 127.0.0.1). Les échecs remontent en message lisible (jamais de secret,
 * jamais de PII).
 */

import http from "node:http";
import https from "node:https";
import net from "node:net";
import { randomBytes } from "node:crypto";

import {
  decodeFrames,
  encodeFrame,
  OPCODE_CLOSE,
  OPCODE_PING,
  OPCODE_PONG,
  OPCODE_TEXT,
} from "./ws-frames.js";

/** Le `version` DDP négociable (le bundle : `SUPPORTED_DDP_VERSIONS`). */
export const SUPPORTED_DDP_VERSIONS = ["1", "pre2", "pre1"];

/** La trame DDP wire : un **objet** JSON (`msg` est la clé de verbe). */
export interface DdpMsg {
  msg: string;
  id?: string;
  version?: string;
  session?: string;
  method?: string;
  params?: unknown[];
  result?: unknown;
  error?: { error?: number | string; reason?: string; details?: unknown; method?: string } | null;
}

export interface DdpEndpoints {
  /** Base SockJS, ex. `https://app.quickcoach.fit/sockjs`. */
  sockjsBase: string;
  /**
   * Segment `service` de l'URL : `""` = **pas de segment**, sinon le
   * segment (ex. `104` — le segment vivant du HAR de l'app réelle,
   * transport **WebSocket**). En production le client essaie la **chaîne**
   * `PRODUCTION_SERVICES` ; un segment **injecté** (non vide, tests
   * émulés) est essayé seul.
   */
  service: string;
  /** `Origin` des requêtes (le navigateur envoie `https://app.quickcoach.fit`). */
  origin: string;
}

/**
 * Les segments `service` SockJS de production, dans l'ordre d'essai :
 *  - `104` : le segment du **HAR** de l'app réelle — **vivant**, au
 *    transport **WebSocket** (`wss://…/sockjs/104/<sid>/websocket` ; le
 *    `xhr` y est refusé `404` en direct) ;
 *  - `967` : le segment **legacy** du bundle de référence — la sonde live
 *    l'**ouvre** (`101`) ; l'ancien « aucun `connected` » venait du montage
 *    wire (tableaux de chaînes), pas d'un segment mort ;
 *  - `""` : **pas de segment** (l'URL DDP par défaut `"/"` du bundle courant
 *    v705 se résout en `/sockjs` — refusée `404` en production).
 * Le segment **tourne** avec les déploiements de l'app : le client essaie
 * dans l'ordre ; l'erreur finale renvoie à lire l'URL WebSocket exacte
 * dans les devtools (onglet Réseau) de l'app QuickCoach.
 */
export const PRODUCTION_SERVICES = ["104", "967", ""];

export const DEFAULT_QUICKCOACH_ENDPOINTS: DdpEndpoints = {
  sockjsBase: "https://app.quickcoach.fit/sockjs",
  service: "",
  origin: "https://app.quickcoach.fit",
};

/**
 * Headers navigateur de référence (ceux du HAR) : l'`Origin` est injectable
 * (en production `https://app.quickcoach.fit` ; en émulation, la base du
 * serveur émulé). Le `Cookie` est porté par le client (undici / Node ne
 * préserve PAS les cookies entre les requêtes) : le `autologin_token`
 * persisté (s'il y en est un — la session authentifiée) + les cookies de
 * **stickiness** du LB capturés sur les réponses.
 */
export function browserHeaders(cookie: string, origin: string = "https://app.quickcoach.fit"): Record<string, string> {
  return {
    Cookie: cookie ? `autologin_token=${cookie}` : "",
    Origin: origin,
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:162.0) Gecko/20100101 Firefox/162.0",
    "Accept-Language": "fr,fr-FR;q=0.9,en-US;q=0.8,en;q=0.7",
    Pragma: "no-cache",
    "Cache-Control": "no-cache",
  };
}

/**
 * La session est morte en route (socket fermé, `c` du serveur, `EPIPE`) :
 * levée en interne par `callRaw`, rattrapée par la reprise
 * (nouvelle session + re-`connect` + renvoi) — jamais remontée brute.
 */
class SessionLostError extends Error {
  constructor() {
    super("session WebSocket SockJS perdue (fermée par le serveur / load-balancer)");
  }
}

/** La négociation de version DDP (`{msg:"failed"}`) : le `version` suggéré. */
class VersionNegotiationError extends Error {
  constructor(public readonly suggested: string) {
    super(`DDP version negotiation — le serveur suggère « ${suggested} »`);
  }
}

/**
 * Client DDP sur SockJS/**WebSocket** — le protocole **réel** de l'app
 * (bundle v705 : trames objet `{msg:…}`, `connected`, `named_query_…`).
 * Une instance = une session SockJS (un `sid`, un socket). Le cookie est
 * porté par le client : le `autologin_token` persisté est injecté par
 * l'appelant, et les `Set-Cookie` **reçus** (le cookie de **stickiness** du
 * LB posé sur la réponse `101` / les `4xx`) sont **renvoyés** sur les
 * `Upgrade` suivants — comme le navigateur le ferait.
 */
export class DdpClient {
  private nextId = 0;
  private sock: net.Socket | null = null;
  private socketData: Buffer = Buffer.alloc(0);
  /** La session est ouverte au sens DDP (`{msg:"connected"}` vu). */
  private ddpReady = false;
  private sid: string;
  /**
   * Le `sid` **injecté** (tests émulés) est servi au 1er `connect` ; les
   * reprises (les `connect` suivants) sont de **nouvelles** sessions
   * (nouveau `sid` aléatoire) — comme le client de l'app.
   */
  private sidGiven: boolean;
  private service: string;
  /**
   * Cookies de **stickiness** du LB **reçus** (la réponse `101`, les `4xx`) :
   * renvoyés sur les `Upgrade` suivants, comme le navigateur le ferait —
   * c'est ce renvoi qui colle les reconnects à l'instance qui a ouvert la
   * session.
   */
  private lbCookies: string[] = [];
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  /** Les trames en attente de `result`/`error` (par `id`). */
  private pending = new Map<string, { timer: ReturnType<typeof setTimeout>; frame: (f: DdpMsg) => void; lost: (e: Error) => void }>();
  /** L'attente de `connected` du `connect` en cours (null = pas d'attente). */
  private connectWait: { ok: () => void; fail: (e: Error) => void } | null = null;

  constructor(
    private readonly ep: DdpEndpoints = DEFAULT_QUICKCOACH_ENDPOINTS,
    private readonly cookie: string = "",
    private readonly timeoutMs: number = 25000,
    sessionId?: string,
  ) {
    this.sid = sessionId ?? DdpClient.randomSessionId();
    this.sidGiven = sessionId != null;
    this.service = this.ep.service;
  }

  /** Session id SockJS (8 caractères, comme le navigateur). */
  static randomSessionId(): string {
    const b64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    let s = "";
    for (let i = 0; i < 8; i++) s += b64[Math.floor(Math.random() * b64.length)]!;
    return s;
  }

  /**
   * Le montage **wire** d'une trame DDP (prouvé live) : un **tableau JSON**
   * dont l'unique élément est la **chaîne JSON** de l'objet — le
   * double-encodage `JSON.stringify([JSON.stringify(obj)])`. Le serveur
   * refuse le tableau d'**objets** (`[{"msg":…}]`) et l'objet nu :
   * `Bad request`. Le `msg` reste la clé de verbe.
   */
  static wireFrame(obj: unknown): string {
    return JSON.stringify([JSON.stringify(obj)]);
  }

  /**
   * `connect` DDP — la 1re trame d'une session, avec **repli sur les
   * segments** `service` : le segment **tourne** avec les déploiements de
   * l'app (le `104` du HAR est le segment vivant — WS-only ; le `967`
   * legacy est mort ; le sans-segment est refusé `404`) : le client essaie
   *  - le `service` **injecté** (non vide, tests émulés) — seul ;
   *  - sinon la chaîne `PRODUCTION_SERVICES` (`104` → `967` → sans segment),
   *    dans l'ordre, jusqu'au premier `connected`.
   * Chaque essai = une **nouvelle** session SockJS (nouveau `sid` — sauf le
   * `sid` **injecté** (tests), servi au 1er essai ; les cookies de
   * stickiness sont vides à la création). Une `4xx` de l'`Upgrade` =
   * **échec rapide** (pas de budget) ; un segment qui ouvre mais ne répond
   * pas au `connect` est **mort** (budget par segment : 8 s). Le `failed`
   * (négociation de version) est repris **une fois** avec le `version`
   * suggéré (dans `SUPPORTED_DDP_VERSIONS`).
   */
  async connect(): Promise<void> {
    const candidates = this.ep.service !== "" ? [this.ep.service] : PRODUCTION_SERVICES;
    const tried: string[] = [];
    let last: Error | null = null;
    for (const seg of candidates) {
      if (tried.includes(seg)) continue;
      tried.push(seg);
      this.service = seg;
      const sid = this.sidGiven ? this.sid : DdpClient.randomSessionId();
      this.sid = sid;
      this.sidGiven = false;
      // Les cookies de **stickiness** du LB ne sont PAS remis à zéro ici :
      // c'est l'état du CLIENT (comme le jar du navigateur) — une reprise
      // (session perdue en route) DOIT renvoyer le `lbaff` capturé pour
      // rester collée à l'instance qui a ouvert la 1re session.
      try {
        await this.connectOnce("1", 8000);
        return;
      } catch (e) {
        this.teardown();
        if (e instanceof VersionNegotiationError && SUPPORTED_DDP_VERSIONS.includes(e.suggested)) {
          // Le `onReset` de l'app : re-`connect` avec la version suggérée
          // (une seule reprise).
          this.sid = DdpClient.randomSessionId();
          try {
            await this.connectOnce(e.suggested, 8000);
            return;
          } catch (e2) {
            this.teardown();
            last = e2 as Error;
            continue;
          }
        }
        last = e as Error;
      }
    }
    const label = (s: string): string => (s === "" ? "sans segment" : `« ${s} »`);
    throw new Error(
      `QuickCoach : pas de trame « connected » sur AUCUN des segments SockJS essayés (${tried.map(label).join(" → ")}). ${last?.message ?? ""} ` +
        `Vérifiez l'URL WebSocket exacte dans les devtools (onglet Réseau) de l'app QuickCoach : « …/sockjs/…/<sid>/websocket » — le segment courant y est lisible.`,
    );
  }

  /**
   * Ouvre le **WebSocket SockJS** `…[/\<service>]/<sid>/websocket` (URL
   * **nue** — pas de query string) et attend la trame `{msg:"connected"}`
   * (le `connect` de l'app : `{msg:"connect", version, support}` —
   * **pas d'`id`**). Le `Cookie` (l'`autologin_token` de l'appelant s'il y
   * en est un + les cookies de stickiness capturés) est porté sur
   * l'`Upgrade` — comme le navigateur. Lève l'erreur de `4xx` (segment
   * mort/absent — **échec rapide**), la `VersionNegotiationError` (le
   * `failed`) ou l'erreur de budget.
   */
  private connectOnce(version: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (e?: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (e) reject(e);
        else resolve();
      };
      this.connectWait = {
        ok: () => {
          this.ddpReady = true;
          this.startHeartbeat();
          finish();
        },
        fail: (e: Error) => finish(e),
      };
      const timer = setTimeout(() => {
        // Le segment ouvre mais ne répond pas au `connect` : mort (budget).
        this.teardown();
        finish(new Error("pas de trame « connected » (le serveur n'a pas répondu au « connect ») — segment mort."));
      }, timeoutMs);
      const u = new URL(`${this.ep.sockjsBase}${this.service ? `/${this.service}` : ""}/${this.sid}/websocket`);
      const isHttps = u.protocol === "https:";
      const lib = isHttps ? https : http;
      const key = randomBytes(16).toString("base64");
      const req = lib.request(
        {
          hostname: u.hostname,
          port: u.port === "" ? (isHttps ? 443 : 80) : Number(u.port),
          path: u.pathname,
          method: "GET",
          headers: {
            ...this.headers(),
            "Sec-WebSocket-Key": key,
            "Sec-WebSocket-Version": "13",
            Connection: "Upgrade",
            Upgrade: "websocket",
          },
        },
        (res) => {
          // Pas un `101` : la `4xx`/`5xx` du LB / du serveur.
          this.mergeLbCookies(res.headers);
          this.connectWait = null;
          const status = res.statusCode ?? 0;
          res.resume();
          if (status >= 400 && status < 500) finish(new Error(`l'URL SockJS est refusée (HTTP ${status}) — segment mort/absent.`));
          else finish(new Error(`QuickCoach : la négociation WebSocket a échoué (HTTP ${status}).`));
        },
      );
      req.on("error", (e) => {
        this.connectWait = null;
        finish(new Error(`QuickCoach : la connexion WebSocket a échoué — ${(e as Error).message}.`));
      });
      req.on("upgrade", (res, socket, head) => {
        res.resume();
        this.mergeLbCookies(res.headers);
        const accept = (res.headers["sec-websocket-accept"] as string | undefined) ?? "";
        if ((res.statusCode ?? 0) !== 101 || !accept) {
          socket.destroy();
          this.connectWait = null;
          finish(new Error("QuickCoach : la réponse d'upgrade n'est pas un `101` valide."));
          return;
        }
        this.sock = socket;
        socket.on("error", () => {
          // `EPIPE` / rupture LB : la session est morte.
          this.sessionDead();
        });
        socket.on("close", () => {
          if (this.sock === socket) this.sessionDead();
        });
        socket.on("data", (chunk: Buffer) => this.onData(chunk));
        this.sendText(this.connectFrame(version));
        if (head && head.length > 0) this.onData(head);
      });
      req.end();
    });
  }

  /** La trame `connect` DDP — montée en **tableau de chaînes** (`wireFrame`). */
  private connectFrame(version: string): string {
    return DdpClient.wireFrame({ msg: "connect", version, support: SUPPORTED_DDP_VERSIONS });
  }

  /** Le `headers` de l'`Upgrade` : le `Cookie` (app + stickiness du LB). */
  private headers(): Record<string, string> {
    const h = browserHeaders(this.cookie, this.ep.origin);
    if (!this.cookie) delete h.Cookie;
    if (this.lbCookies.length === 0) return h;
    const parts: string[] = [];
    if (this.cookie) parts.push(`autologin_token=${this.cookie}`);
    for (const c of this.lbCookies) parts.push(c);
    h.Cookie = parts.join("; ");
    return h;
  }

  /**
   * Merge les `Set-Cookie` reçus (la `101`, les `4xx`) dans les cookies à
   * renvoyer : un cookie de même nom est **remplacé** ; l'`autologin_token`
   * de l'appelant (le token persisté) prévaut.
   */
  private mergeLbCookies(res: Record<string, string | string[] | undefined>): void {
    const sc = res["set-cookie"] ?? res["Set-Cookie"];
    if (!sc) return;
    const list = Array.isArray(sc) ? sc : [sc];
    for (const c of list) {
      const first = (c.split(";")[0] ?? "").trim();
      const at = first.indexOf("=");
      if (at <= 0) continue;
      const name = first.slice(0, at).trim();
      if (name === "") continue;
      if (name === "autologin_token" && this.cookie !== "") continue;
      this.lbCookies = this.lbCookies.filter((x) => (x.split("=")[0] ?? "").trim() !== name);
      this.lbCookies.push(first);
    }
  }

  /** Éteint le socket (le `close` déclenche `sessionDead` — idempotent). */
  private teardown(): void {
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
    const s = this.sock;
    this.sock = null;
    this.ddpReady = false;
    this.socketData = Buffer.alloc(0);
    if (s && !s.destroyed) {
      try {
        s.write(encodeFrame(OPCODE_CLOSE, Buffer.alloc(0), true));
      } catch {
        /* */
      }
      s.destroy();
    }
  }

  /** La session est morte : les trames en attente et le `connect` tombent. */
  private sessionDead(): void {
    const cw = this.connectWait;
    this.connectWait = null;
    this.ddpReady = false;
    if (this.hbTimer) {
      clearInterval(this.hbTimer);
      this.hbTimer = null;
    }
    for (const w of this.pending.values()) {
      clearTimeout(w.timer);
      w.lost(new SessionLostError());
    }
    this.pending.clear();
    if (cw) cw.fail(new SessionLostError());
    this.sock = null;
  }

  /** Le cœur DDP de l'app : `{msg:"ping"}` toutes les 17,5 s (pas d'`id`). */
  private startHeartbeat(): void {
    if (this.hbTimer) clearInterval(this.hbTimer);
    const t = setInterval(() => {
      if (this.ddpReady && this.sock && !this.sock.destroyed) {
        try {
          this.sendText(DdpClient.wireFrame({ msg: "ping" }));
        } catch {
          /* */
        }
      }
    }, 17500);
    // Le cœur ne doit PAS tenir le processus en vie (`unref`).
    t.unref();
    this.hbTimer = t;
  }

  /** Envoie une trame text (masquée — client→serveur). */
  private sendText(s: string): void {
    if (!this.sock || this.sock.destroyed) throw new SessionLostError();
    this.sock.write(encodeFrame(OPCODE_TEXT, Buffer.from(s, "utf8"), true));
  }

  /** Envoie une trame avec un opcode donné (le `pong` WS). */
  private sendRaw(opcode: number, data: Buffer): void {
    if (!this.sock || this.sock.destroyed) throw new SessionLostError();
    this.sock.write(encodeFrame(opcode, data, true));
  }

  /** Les trames entrantes : décodage + routage (`msg`) ou opcodes WS. */
  private onData(chunk: Buffer): void {
    if (!this.sock) return; // socket déjà éteint : plus de routage
    this.socketData = Buffer.concat([this.socketData, chunk]);
    const { frames, rest } = decodeFrames(this.socketData);
    this.socketData = rest;
    for (const f of frames) this.onFrame(f);
  }

  private onFrame(f: { opcode: number; data: Buffer }): void {
    if (f.opcode === OPCODE_PING) {
      // Le ping WS (pas DDP) : le `pong` est obligatoire.
      try {
        this.sendRaw(OPCODE_PONG, f.data);
      } catch {
        /* */
      }
      return;
    }
    if (f.opcode === OPCODE_CLOSE) {
      this.sessionDead();
      return;
    }
    if (f.opcode !== OPCODE_TEXT) return;
    // Trames SockJS du **serveur** : `o` (open), `h<ttl>` (cœur),
    // `c["<reason>"]` (close — la session est morte), et `a["<json
    // string>1","<json string>2",…]` (les messages DDP — chaque ÉLÉMENT est
    // la CHAÎNE JSON de l'objet, à `JSON.parse` une 2e fois).
    const s = f.data.toString("utf8");
    if (s === "o") return; // marqueur d'open (l'`101` est implicite)
    if (s.startsWith("h")) return; // cœur (`h15`, …)
    if (s.startsWith("c")) {
      this.sessionDead();
      return;
    }
    if (!s.startsWith("a")) return;
    let arr: unknown;
    try {
      arr = JSON.parse(s.slice(1));
    } catch {
      return; // trame illisible : ignorée
    }
    if (!Array.isArray(arr)) return;
    for (const el of arr) {
      let m: DdpMsg;
      try {
        m = JSON.parse(el) as DdpMsg;
      } catch {
        continue;
      }
      if (!m || typeof m !== "object" || typeof m.msg !== "string") continue;
      this.routeMsg(m);
    }
  }

  /** Le routage d'une trame DDP (le `msg` est le verbe). */
  private routeMsg(m: DdpMsg): void {
    switch (m.msg) {
      case "connected":
        {
          const cw = this.connectWait;
          this.connectWait = null;
          if (cw) cw.ok(); // `ddpReady` + heartbeat + `finish` (timer éteint)
        }
        return;
      case "failed":
        {
          const cw = this.connectWait;
          this.connectWait = null;
          if (cw) cw.fail(new VersionNegotiationError(String(m.version ?? "")));
        }
        return;
      case "ping":
        // Le `ping` DDP du serveur : le client de l'app y répond par `id`.
        if (m.id != null) {
          try {
            this.sendText(DdpClient.wireFrame({ msg: "pong", id: m.id }));
          } catch {
            /* */
          }
        }
        return;
      case "pong":
        return;
      case "result":
      case "error":
        if (m.id != null) {
          const w = this.pending.get(m.id);
          if (w) {
            this.pending.delete(m.id);
            clearTimeout(w.timer);
            w.frame(m);
          }
        }
        return;
      default:
        // `added`/`changed`/`removed`/`ready`/`updated`/`nosub` : pas de
        // souscription côté HALex — ignoré (`ready` = trame de DONNÉES de
        // collection, PAS l'accusé du `connect`).
        return;
    }
  }

  /**
   * Appelle une méthode DDP et attend son `result`/`error` (même `id`).
   * Les `params` sont le **tableau** des args DDP (le wire
   * `{msg:"method", method, params:[…]}` du bundle). La session morte en
   * route (socket fermé, `c`) est **rattrapée** : nouvelle session
   * (chaîne de segments) + re-`connect` + renvoi — 3 reprises (le
   * `onReset` du client DDP de l'app). Une trame `error` (ou un `result`
   * portant `error` — la forme l'égat) est levée en message lisible.
   */
  async callRaw(name: string, params: unknown[]): Promise<unknown> {
    for (let attempt = 0; ; attempt++) {
      // La session est vivante ? sinon (ré)ouverture (chaîne de segments).
      if (!this.ddpReady || !this.sock || this.sock.destroyed) {
        if (attempt >= 3) throw new Error("QuickCoach : session DDP perdue (load-balancer) — non récupérable. Réessayez.");
        await this.connect();
      }
      const mid = String(++this.nextId);
      try {
        this.sendText(DdpClient.wireFrame({ msg: "method", id: mid, method: name, params }));
      } catch (e) {
        if (e instanceof SessionLostError && attempt < 3) continue;
        throw e;
      }
      let frame: DdpMsg;
      try {
        frame = await this.waitResult(mid, name);
      } catch (e) {
        if (e instanceof SessionLostError && attempt < 3) continue;
        throw e;
      }
      if (frame.error != null) {
        const err = frame.error;
        const msg = err.reason ?? (typeof err.error === "string" ? err.error : "erreur DDP");
        throw new Error(`QuickCoach : « ${name} » refusé — ${msg}.`);
      }
      return frame.result;
    }
  }

  /** Enveloppe : le `result` seul (les trames `error` sont levées). */
  call(name: string, params: unknown[]): Promise<unknown> {
    return this.callRaw(name, params);
  }

  /**
   * Attends la trame de réponse (même `id`, `result` ou `error`). Lève
   * `SessionLostError` si la session meurt en route, ou l'erreur de
   * budget (`timeoutMs`) si le serveur ne répond pas.
   */
  private waitResult(mid: string, name: string): Promise<DdpMsg> {
    return new Promise((resolve, reject) => {
      const w = {
        timer: setTimeout(() => {
          const x = this.pending.get(mid);
          if (x) {
            this.pending.delete(mid);
            reject(new Error(`QuickCoach : pas de trame de réponse (result/error) pour « ${name} » — session morte ou trames perdues.`));
          }
        }, this.timeoutMs),
        frame: (f: DdpMsg) => resolve(f),
        lost: (e: Error) => reject(e),
      };
      this.pending.set(mid, w);
    });
  }

  /**
   * `twoFactor.loginByAutoLoginToken` — le **resume** (pas de re-login) :
   * le `token` est l'arg **positionnel** unique (le bundle :
   * `methodArguments:[token]`). La session DDP est ouverte **avec** le
   * `Cookie: autologin_token=<token>` sur l'`Upgrade` (le navigateur fait
   * pareil automatiquement).
   */
  resume(token: string): Promise<unknown> {
    return this.callRaw("twoFactor.loginByAutoLoginToken", [token]);
  }

  /**
   * `twoFactor.verifyCodeAndLogin` — le login **e-mail + code** (la capture).
   * Le corps wire exact (celui de l'app réelle, bundle v705 — la page de
   * login appelle `verifyAndLogin(code)` avec l'user lû dans le
   * `sessionStorage`) : **UN** arg, l'objet
   * `{ user: { id }, password: { digest, algorithm }, code }` — l'`id` du
   * user (PAS l'e-mail), le **password = le hash de la chaîne VIDE**
   * (`{digest: sha256(""), algorithm: "sha-256"}` — la page de login n'a
   * PAS de champ mot de passe : le code à usage unique, envoyé par e-mail,
   * EST l'authentification). Une trame `error` (code expiré / compte
   * inconnu) est levée en message lisible.
   */
  verifyAndLogin(args: {
    user: { id: string };
    password: { digest: string; algorithm: string };
    code: string;
  }): Promise<unknown> {
    return this.callRaw("twoFactor.verifyCodeAndLogin", [args]);
  }

  /**
   * `twoFactor.getAutologinToken` — le **token de session** (la capture) :
   * appelé par l'app **après** le login (`onLogin` → `storeAutologinToken`)
   * sur la MÊME session DDP (la session est authentifiée depuis le
   * `verifyCodeAndLogin`) : **AUCUN arg** — le `result` est le `token`
   * (chaîne). C'est la **source** du `autologin_token` persisté (le
   * `Set-Cookie` n'existe PAS sur le transport WebSocket — l'app le lit
   * du `result` et le stocke en `localStorage`).
   */
  getAutologinToken(): Promise<unknown> {
    return this.callRaw("twoFactor.getAutologinToken", []);
  }

  /**
   * `sendLogInCode` — envoie le code par e-mail. Le corps wire exact (l'app :
   * `Meteor.callAsync("sendLogInCode", { userId, email })`) : **UN** arg,
   * l'objet `{ userId, email }` — l'`id` du user (obtenu via
   * `accounts.check.email`), l'e-mail **minuscule**.
   */
  sendLoginCode(userId: string, email: string): Promise<unknown> {
    return this.callRaw("sendLogInCode", [{ userId, email }]);
  }

  /**
   * `accounts.check.email` — la **recherche d'utilisateur par e-mail**
   * (anonyme, avant login — l'app l'appelle sur la page de login avant
   * d'envoyer le code). **UN** arg, l'objet `{ email }`. Le `result` est de
   * forme `{ error, isEmailAvailable, user }` où `user` porte l'`_id`
   * (l'`id` que `sendLogInCode` / `verifyCodeAndLogin` exigent).
   */
  checkEmail(email: string): Promise<unknown> {
    return this.callRaw("accounts.check.email", [{ email }]);
  }

  /**
   * `twoFactor.getAuthenticationCode` — appelé par l'app **avant**
   * `sendLogInCode` (`twoFactor.getAuthCode({id}, "")`) : **feu et oubli**
   * (l'app n'attend pas le résultat). Args **positionnels**
   * `[{ id }, { digest: sha256(""), algorithm: "sha-256" }]` — le
   * `password` = le hash de la chaîne vide (la page de login n'a pas de
   * champ mot de passe).
   */
  getAuthenticationCode(userId: string, passwordHash: { digest: string; algorithm: string }): Promise<unknown> {
    return this.callRaw("twoFactor.getAuthenticationCode", [{ id: userId }, passwordHash]);
  }

  /** Ferme la session (le socket) — idempotent. */
  close(): void {
    this.teardown();
  }
}

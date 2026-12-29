import { z } from "zod";
import type {
  ExerciseMatch,
  FieldManifestEntry,
  PlanInput,
  PlanResult,
  PlannedExercise,
  RawMetric,
  RawWorkout,
} from "../contract.js";
import type { PlatformConnector, PlatformAccountRef } from "../contract.js";
import { isMockSource } from "../../config-loader.js";
import { addWorkout, readMetrics, readWorkouts } from "../mock-state.js";
import { DdpClient, browserHeaders } from "./ddp.js";
import {
  captureSession,
  endpointsForBaseUrl,
  resumeSessionClient,
  sendLoginCodeSession,
  type QuickCoachCreds,
  type QuickCoachEndpoints,
} from "./session.js";

/**
 * Connecteur QuickCoach (`app.quickcoach.fit`) — **API non-officielle**.
 *
 * QuickCoach est une SPA Meteor 3.1.2 (React). Il n'existe **pas d'API
 * publique** : le plan de données est un **DDP** sur SockJS
 * (`app.quickcoach.fit/sockjs/…` — transport **WebSocket**, trames **objets**
 * `{msg:…}`), et les écritures passent par un REST interne « ampt »
 * (`api.quickcoach.fit/api/v1/…`). Le connecteur porte ces deux plans :
 *  - **Lecture** (clients, performances, bibliothèque) : DDP — les
 *    **named queries** de l'app, des **méthodes** `named_query_<nom>`
 *    (`named_query_getCoachClients` / `named_query_getCoachClientsWorkouts`
 *    / `named_query_getExercisePerformanceCoach` / `named_query_getExercises`) ;
 *  - **Écriture** (plans) : REST ampt (`planCreate` + `planAssign`).
 *
 * **Auth = capture unique du `autologin_token` (le « lien temporaire »
 * Garmin).** Le login QuickCoach est un **flux DDP** : `sendLogInCode`
 * (code à usage unique **envoyé par e-mail**) → `twoFactor.verifyCodeAndLogin`
 * (la session DDP est **authentifiée**) → `twoFactor.getAutologinToken`
 * (**aucun arg** — le `result` EST le token ; le `Set-Cookie` n'existe PAS
 * sur le transport WebSocket). HALex **capture** ce token, le chiffre
 * (AES-256-GCM) et le persiste ; l'e-mail + le code sont **JETÉS** (plus
 * aucun secret de compte au repos — le login est **e-mail + code**, il n'y
 * a pas de mot de passe QuickCoach). Le **resume** est
 * `twoFactor.loginByAutoLoginToken(token)` (pas de re-login) — une
 * **méthode de LOGIN** Meteor qui **authentifie la session DDP** (le cookie
 * `autologin_token` est la persistance de l'app + l'auth du **REST ampt**,
 * il n'authentifie PAS la session DDP — prouvé live).
 *
 * **⚠️ Plus fragile que Garmin :** le `autologin_token` n'a **pas de
 * rafraîchissement** (invalidé au logout / si le compte le révoque) — à
 * l'expiration : **re-capture** (re-créer la connexion), pas de repli.
 *
 * **Fiche de coach, pas de compte « self » :** contrairement à Garmin (1
 * compte = le compte du login), QuickCoach est le compte **COACH** : les
 * comptes découverts (`listAccounts`) sont les **clients** du coach
 * (`getCoachClients`) — chaque client se rattache à une fiche `ATH-XXX`
 * (l'anonymisation, comme le roster Nolio / TrainHeroic).
 *
 * **Modèle « pas de date » :** les **plans** QuickCoach ne sont **pas datés**
 * (le plan devient daté à la réalisation, `statusCompleteDate`). Ce ne sont
 * PAS des séances datées : `planWorkout` **ignore** le `date` (la cible est
 * l'objet de planification, pas une entrée d'agenda). Seules les
 * **performances réalisées** (datées) rentrent dans `fetchWorkouts`.
 *
 * En brouillon (clé `HALEX_MOCK_QUICKCOACH` — autorité UNIQUE) : fausse API
 * en mémoire — état gérable, éphémère, zéro réseau.
 */

const quickcoachManifest: FieldManifestEntry[] = [
  { key: "workouts.summary", label: "Résumé de séance (exercices / séries / répétitions)", category: "workouts", classification: "standard" },
  { key: "workouts.detail", label: "Détail de séance (séries / tempo / repos / RPE)", category: "workouts", classification: "standard" },
  {
    key: "workouts.comments",
    label: "Commentaires libres de l'athlète",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote: "Texte libre pouvant contenir des informations de santé ou d'identité.",
  },
  { key: "metrics.rpe", label: "RPE (effort perçu)", category: "metrics", classification: "standard" },
  {
    key: "metrics.body_weight",
    label: "Poids corporel",
    category: "metrics",
    classification: "sensitive_hidden_by_default",
    riskNote: "Donnée physiologique — donnée de santé.",
  },
];

interface QuickCoachAuthCreds extends QuickCoachCreds {
  email?: string;
  code?: string;
}

const credsSchema = z
  .object({
    email: z.string().min(1).optional(),
    code: z.string().min(1).optional(),
    autologin_token: z.string().min(1).optional(),
    base_url: z.union([z.string().min(1), z.literal("")]).optional(),
  })
  .refine((c) => {
    // Forme TRANSITOIRE (création) : e-mail + code (la capture).
    // Forme PERSISTÉE : autologin_token seul (après la capture).
    return (c.email && c.code) || !!c.autologin_token;
  }, { message: "QuickCoach : identifiants incomplets (e-mail + code, ou autologin_token)." });

/** Brouillon : l'autorité UNIQUE est la clé env `HALEX_MOCK_QUICKCOACH`. */
function isMockBase(): boolean {
  return isMockSource("quickcoach");
}

/** Le mode est dérivé de la forme des credentials. */
function isCaptureForm(c: QuickCoachAuthCreds): boolean {
  return !!(c.email && c.code) && !c.autologin_token;
}
function isTokenForm(c: QuickCoachAuthCreds): boolean {
  return !!c.autologin_token;
}

/** Endpoints effectifs (émulation si `base_url` saisie, sinon référence). */
function epFor(c: QuickCoachAuthCreds): QuickCoachEndpoints {
  return endpointsForBaseUrl(c.base_url ?? "");
}

/**
 * Tokens **capturés** en mémoire (1 par e-mail) : la capture a lieu à la
 * CRÉATION (vérification d'office) ; ensuite l'e-mail + le code sont
 * **JETÉS** et seul le `autologin_token` persiste (chiffré).
 * L'app en persiste le `autologin_token` puis re-chiffre la ligne.
 */
const capturedTokens = new Map<string, string>();

/** Le `autologin_token` capturé pour un e-mail (l'app le persiste). */
export function quickcoachCapturedToken(email: string): string | undefined {
  return capturedTokens.get(email);
}

/**
 * **Envoie le code par e-mail** (le 1er pas de la capture) — l'action du
 * bouton « Envoyer le code » de la saisie QuickCoach (route privée de
 * l'app) : `sendLogInCode({email})` sur une session DDP anonyme. Le code
 * arrive dans la boîte mail du compte (jamais affiché par HALex).
 */
export async function quickcoachSendLoginCode(email: string, baseUrl: string): Promise<void> {
  await sendLoginCodeSession(email, endpointsForBaseUrl(baseUrl));
}

/**
 * **CAPTURE** (le 2e pas) : `verifyAndLogin` (la session DDP est
 * authentifiée) → `twoFactor.getAutologinToken` (aucun arg — le `result` EST
 * le token). Mémoire uniquement (l'app le persiste).
 */
async function doCapture(c: QuickCoachAuthCreds): Promise<string> {
  const ep = epFor(c);
  const token = await captureSession(c.email!, c.code!, ep);
  capturedTokens.set(c.email!, token);
  return token;
}

// ---------------------------------------------------------------------------
// LECTURE — DDP (plan de données) — forme persistée (`autologin_token`).
// ---------------------------------------------------------------------------

/**
 * Client de session LIVE : `autologin_token` → **resume** (prouve le token
 * — `twoFactor.loginByAutoLoginToken`, la méthode de **LOGIN** qui
 * authentifie la session DDP) → le plan de données DDP. À l'échec : la
 * session a expiré / été révoquée — message lisible, pas de repli
 * (re-capture).
 */
async function liveClient(c: QuickCoachAuthCreds): Promise<DdpClient> {
  const { client } = await resumeSessionClient(c.autologin_token!, epFor(c));
  return client;
}

/**
 * `getCoachClients` — les comptes du COACH (les clients). Chaque client = un
 * `PlatformAccountRef` à rattacher à une fiche `ATH-XXX` (l'anonymisation).
 * Parsed défensif : la ligne **réelle** (projection du bundle) est
 * `{ _id, clientId, client: { profile: { firstName, lastName, … }, … } }` —
 * `clientId` est l'`_id` du **user** du client (l'identifiant porté par
 * `getCoachClientsWorkouts` / `planAssign`), le profil est sous
 * `client.profile` (toléré aussi en racine — forme émulée).
 *
 * **Wire EXACT de l'app (bundle v705) — flux en 2 étapes** : l'app ne fait
 * JAMAIS `getCoachClients` sans filtre :
 *  1. `named_query_getCoachClientsIds` — `params: { filters: { _id:
 *     coachId } }` → `[{ userIds: […] }]` (les `userIds` = les `_id` des
 *     user **clients** du coach) ;
 *  2. `named_query_getCoachClients` — `params: { filters: { _id: { $in:
 *     userIds }, "profile.active": true } }` → les clients (la projection
 *     `{ clientId, client: { profile: { firstName, lastName, … } } }`).
 * Le `coachId` est l'`id` du `result` du resume
 * (`twoFactor.loginByAutoLoginToken`) — l'`_id` du user du COACH (le
 * bundle : `makeClientLoggedIn(r.id, r.token, r.tokenExpires)` →
 * `connection.setUserId(r.id)`).
 * Le **seul** arg DDP de chaque named query est l'objet de **params**
 * (`{ filters: { … } }`) — le `this.params` de la classe `NamedQuery`
 * (`_fetchStatic` : `callAsync(this.name, this.params)` — le hook
 * `useGrapherQuery` envoie `params: { filters: { … } }`) ; le merge
 * `params.filters` → `$filters` du corps se fait **côté serveur**
 * (`prepareForProcess`).
 */
async function fetchClients(client: DdpClient, coachId: string): Promise<PlatformAccountRef[]> {
  if (!coachId) {
    // Le `result` du resume ne portait pas l'`id` du compte (le format a
    // changé ?) : pas de filtre `{ _id: coachId }` — pas de listing.
    throw new Error(
      "QuickCoach : le compte du coach n'a pas pu être établi (le « twoFactor.loginByAutoLoginToken » ne renvoie pas son « id ») — re-capture requise.",
    );
  }
  // Étape 1 : `named_query_getCoachClientsIds` — les `userIds` des clients.
  // Le `result` est toléré **en tableau** (le `fetchAsync` de l'app) OU en
  // document unique (le `fetchOneAsync` — `single: true`) :
  // `[{ userIds: [ …ids des user clients… ] }]`.
  const idsRaw = (await client.call("named_query_getCoachClientsIds", [{ filters: { _id: coachId } }])) as Record<string, unknown> | Record<string, unknown>[];
  const idsRows: Record<string, unknown>[] = Array.isArray(idsRaw) ? idsRaw : (idsRaw != null && typeof idsRaw === "object" ? [idsRaw] : []);
  const userIds = idsRows
    .flatMap((r) => {
      const arr = Array.isArray(r.userIds) ? r.userIds : [];
      return arr.map((x) => String(x)).filter((x) => x.length > 0);
    })
    .filter((v, i, a) => a.indexOf(v) === i); // dédoublonnage (ordre stable).
  if (userIds.length === 0) return [];
  // Étape 2 : `named_query_getCoachClients` — filtré sur ces `userIds`
  // (les clients **actifs** — le filtre `"profile.active": true` de l'app).
  const rows = (await client.call("named_query_getCoachClients", [
    { filters: { _id: { $in: userIds }, "profile.active": true } },
  ])) as Record<string, unknown>[];
  const list = Array.isArray(rows) ? rows : [];
  return list
    .map((r) => {
      const link = ((r.client ?? r) as Record<string, unknown>);
      const profile = (link.profile ?? {}) as Record<string, unknown>;
      const id = ((r.clientId as string) ?? (r._id as string) ?? "");
      const name = [profile.firstName, profile.lastName].filter((x): x is string => !!x).join(" ").trim() || "Client QuickCoach";
      return { externalId: id, externalName: name };
    })
    .filter((r) => r.externalId.length > 0);
}

// ---------------------------------------------------------------------------
// SÉANCES / MÉTRIQUES — performances datées (DDP).
// ---------------------------------------------------------------------------

interface PerformanceRow {
  _id?: string;
  movement?: string;
  sets?: number;
  reps?: number;
  weight?: number;
  rest?: number;
  rpe?: number;
  superset?: string;
  statusCompleteDate?: string;
  title?: string;
  notes?: string;
  durationMin?: number;
}

function toRawWorkout(p: PerformanceRow): RawWorkout {
  const date = (p.statusCompleteDate ?? "").slice(0, 10);
  return {
    externalWorkoutId: p._id ?? `qc-${date}`,
    date,
    title: p.title ?? p.movement ?? "Performance",
    summary: {
      type: "strength",
      movement: p.movement,
      sets: p.sets ?? null,
      reps: p.reps ?? null,
      rpe: p.rpe ?? null,
    },
    detail: { sets: p.sets ?? null, reps: p.reps ?? null, rest: p.rest ?? null, rpe: p.rpe ?? null, superset: p.superset ?? null },
    durationMin: p.durationMin ?? null,
    ...(p.notes?.trim() ? { comments: p.notes } : {}),
  };
}

// ---------------------------------------------------------------------------
// ÉCRITURE — REST ampt (plans).
// ---------------------------------------------------------------------------

/**
 * `PlanInput` → corps natif QuickCoach (`planCreate`). Le `movement` de chaque
 * exercice est le **libellé libre** du plan (pas une référence bibliothèque)
 * — la validation contre la bibliothèque a lieu AVANT (échec = rien d'écrit).
 * Les `other`/`other1`/`other2` sont les slots libres du plan QuickCoach.
 */
function buildPlanBody(plan: PlanInput): Record<string, unknown> {
  const details: Record<string, unknown>[] = [];
  for (const e of plan.exercises ?? []) {
    const title = e.quickcoachExerciseId ? e.quickcoachExerciseId : (e.instruction ?? "Exercice");
    details.push({
      movement: title,
      sets: e.sets ?? 1,
      reps: e.reps != null ? (Array.isArray(e.reps) ? e.reps[e.reps.length - 1] : e.reps) : null,
      rest: e.rest ?? null,
      rpe: e.rpe ?? null,
      superset: e.superset ?? null,
      notes: e.instruction?.trim() || null,
    });
  }
  return {
    name: plan.name,
    description: plan.description?.trim() || null,
    details,
  };
}

/** Validation STRUCTURÉE QuickCoach contre la bibliothèque (échec = rien d'écrit). */
function validateQuickcoachPlan(plan: PlanInput, lib: Map<string, string>): string | null {
  const exs: PlannedExercise[] = plan.exercises ?? [];
  if (exs.length === 0) return "QuickCoach : planification STRUCTURÉE vide (aucun exercice).";
  for (let i = 0; i < exs.length; i++) {
    const e = exs[i]!;
    const ref = e.quickcoachExerciseId;
    if (!ref) {
      return `QuickCoach : exercice n°${i + 1} sans référence « quickcoachExerciseId » (via halex_search_exercises).`;
    }
    if (!lib.has(ref)) {
      return `QuickCoach : exercice n°${i + 1} inconnu de la bibliothèque — vérifiez la référence via halex_search_exercises.`;
    }
  }
  return null;
}

/** DRY-RUN / récapitulatif QuickCoach — jamais d'id externe. */
function quickcoachPlanPreview(plan: PlanInput): string {
  const parts = (plan.exercises ?? []).map((e) => `${e.sets ?? 1} × ${e.reps ?? "?"} ${e.quickcoachExerciseId ?? "?"}`);
  return `Séance « ${plan.name} » — compte QuickCoach (coach), ${parts.length} exercice(s) : ${parts.join(" ; ")} — plan créé puis assigné au client (pas de date : le plan QuickCoach n'est pas daté).`;
}

// ---------------------------------------------------------------------------
// Brouillon — fausse API en mémoire (zéro réseau).
// ---------------------------------------------------------------------------

const MOCK_COACH_ID = "self";

function mockAccounts(): PlatformAccountRef[] {
  return [
    { externalId: "self", externalName: "Compte personnel (démo)" },
    { externalId: "qc_demo1", externalName: "Client QuickCoach (démo 1)" },
    { externalId: "qc_demo2", externalName: "Client QuickCoach (démo 2)" },
  ];
}

export const quickcoachConnector: PlatformConnector = {
  id: "quickcoach",
  label: "QuickCoach",
  fieldManifest: quickcoachManifest,
  authSchema: [
    { name: "email", label: "E-mail QuickCoach (le compte du coach — capture unique)", type: "text", required: false },
    { name: "code", label: "Code à usage unique (envoyé par e-mail QuickCoach — il n'y a pas de mot de passe)", type: "text", required: false },
    { name: "base_url", label: "URL de base (vide = l'URL de référence QuickCoach)", type: "text", required: false },
  ],
  isMockConnection: () => isMockBase(),

  /**
   * Découverte de comptes : les **clients** du coach (`getCoachClients`).
   * Forme TRANSITOIRE (e-mail + code) : la **capture** a lieu ici
   * (`verifyAndLogin` → `autologin_token`), puis la liste des clients.
   * Forme PERSISTÉE (`autologin_token`) : le resume prouve le token, puis
   * la liste. Brouillon : pas de réseau (comptes factices).
   */
  async listAccounts(credsRaw: Record<string, string>): Promise<PlatformAccountRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return mockAccounts();
    }
    if (isCaptureForm(creds)) {
      const token = await doCapture(creds);
      // Le token est prouvé **sur une session** par `loginByAutoLoginToken`
      // (méthode de **LOGIN** Meteor — ce qui authentifie la session DDP :
      // une session qui ne fait que `connect` (cookie à l'appui) reste
      // **anonyme** et la named query est refusée live). Le `result` du
      // resume porte l'`id` du compte (le COACH) — le filtre de la 1re
      // étape du flux `getCoachClients` (cf. `fetchClients`).
      const { client, coachId } = await resumeSessionClient(token, epFor(creds));
      return fetchClients(client, coachId);
    }
    // Forme PERSISTÉE : resume + clients.
    const { client, coachId } = await resumeSessionClient(creds.autologin_token!, epFor(creds));
    return fetchClients(client, coachId);
  },

  async fetchWorkouts(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawWorkout[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return readWorkouts("quickcoach", account.externalId, "strength", window);
    }
    const client = await liveClient(creds);
    // Les performances datées du client (la named query de l'app).
    const rows = (await client.call("named_query_getCoachClientsWorkouts", [{ clientId: account.externalId }])) as PerformanceRow[];
    const list = Array.isArray(rows) ? rows : [];
    return list
      .filter((p) => {
        const d = (p.statusCompleteDate ?? "").slice(0, 10);
        return d >= window.startDate && d <= window.endDate;
      })
      .map(toRawWorkout);
  },

  async fetchMetrics(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    window: { startDate: string; endDate: string },
  ): Promise<RawMetric[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return readMetrics("quickcoach", account.externalId, "strength", window);
    }
    const client = await liveClient(creds);
    // Les métriques du client (RPE / poids) — la named query de l'app.
    const rows = (await client.call("named_query_getExercisePerformanceCoach", [{ clientId: account.externalId }])) as Record<string, unknown>[];
    const list = Array.isArray(rows) ? rows : [];
    const byDate: Record<string, Record<string, number | string | null>> = {};
    for (const r of list) {
      const date = ((r.date ?? r.statusCompleteDate ?? "") as string).slice(0, 10);
      if (!date) continue;
      const bucket = byDate[date] ?? (byDate[date] = {});
      const rpe = typeof r.rpe === "number" ? r.rpe : null;
      if (rpe != null) bucket["rpe"] = rpe;
      const bw = typeof r.body_weight === "number" ? r.body_weight : null;
      if (bw != null) bucket["body_weight"] = bw;
    }
    return Object.keys(byDate)
      .sort()
      .filter((d) => d >= window.startDate && d <= window.endDate)
      .map((date) => ({ date, values: byDate[date]! }));
  },

  /**
   * BIBLIOTHÈQUE d'exercices du COACH (`getExercises`) — la bibliothèque du
   * compte (y compris les exercices ajoutés par le coach). L'agent « fait
   * le lien » nom → `quickcoachExerciseId` (l'`_id` de l'exercice), avant la
   * planification STRUCTURÉE (validée contre cette bibliothèque).
   */
  async searchLibrary(credsRaw: Record<string, string>, query: string, limit: number): Promise<ExerciseMatch[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Bibliothèque déterministe du brouillon (zéro réseau).
      const lib: { id: string; title: string }[] = [
        { id: "qcex_bench", title: "Développé couché" },
        { id: "qcex_dips", title: "Dips" },
        { id: "qcex_pullup", title: "Tractions" },
        { id: "qcex_squat", title: "Squat" },
        { id: "qcex_plank", title: "Gainage planche" },
      ];
      const q = query.trim().toLowerCase();
      return lib
        .filter((e) => !q || e.title.toLowerCase().includes(q))
        .slice(0, limit)
        .map((e) => ({ title: e.title, quickcoachExerciseId: e.id }));
    }
    const client = await liveClient(creds);
    const rows = (await client.call("named_query_getExercises", [{ query }])) as Record<string, unknown>[];
    const list = Array.isArray(rows) ? rows : [];
    return list.slice(0, limit).map((e) => ({
      title: ((e.name ?? e.movement ?? e.title) as string) || "Exercice",
      quickcoachExerciseId: ((e._id ?? e.id) as string) || undefined,
    }));
  },

  /**
   * ÉCRITURE — planifier une séance (un PLAN QuickCoach, **pas daté**). Le
   * `date` de `PlanInput` est **ignoré** (un plan QuickCoach n'est pas une
   * entrée d'agenda : il devient daté à la réalisation, `statusCompleteDate`).
   * Le corps est `planCreate` + `planAssign` (REST ampt, cookie
   * `autologin_token`). La cible est le **client** rattaché à l'ATH-XXX.
   * STRUCTURÉE : validation contre la bibliothèque AVANT écriture
   * (échec = rien d'écrit), y compris en dry-run.
   */
  async planWorkout(credsRaw: Record<string, string>, account: PlatformAccountRef, plan: PlanInput): Promise<PlanResult> {
    const creds = credsSchema.parse(credsRaw);
    const structured = (plan.exercises ?? []).length > 0;
    // Un plan QuickCoach est une liste d'exercices de la bibliothèque du
    // coach : la planification doit être STRUCTURÉE (pas de forme texte —
    // pas de sport/distance/RPE ici). Refus explicite (dry-run compris).
    if (!structured) {
      return {
        ok: false,
        date: plan.date,
        name: plan.name,
        message: "QuickCoach : la planification doit être STRUCTURÉE (exercises) — un plan QuickCoach est une liste d'exercices de la bibliothèque du coach (pas de sport/distance/RPE) ; cf. halex_search_exercises source « quickcoach ».",
      };
    }
    if (isMockBase()) {
      if (plan.dryRun) {
        // DRY-RUN : valide SANS rien écrire (pas de planCreate, pas de planAssign).
        return {
          ok: true,
          dryRun: true,
          date: plan.date,
          name: plan.name,
          message: "Dry-run QuickCoach : validation OK, rien d'écrit.",
          preview: quickcoachPlanPreview(plan),
        };
      }
      // Brouillon : la séance entre dans l'état partagé (visible à la lecture LIVE suivante).
      const id = `qcown-${plan.date}-${plan.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40)}`;
      addWorkout("quickcoach", account.externalId, "strength", {
        externalWorkoutId: id,
        date: plan.date,
        title: plan.name,
        summary: { type: "strength", duration_min: plan.durationMin ?? null, exercise_count: plan.exercises!.length },
        detail: null,
        durationMin: plan.durationMin ?? null,
      });
      return {
        ok: true,
        externalEventId: id,
        date: plan.date,
        name: plan.name,
        message: `Séance « ${plan.name} » planifiée sur QuickCoach pour le ${plan.date} (brouillon).`,
      };
    }
    // Réel : validation STRUCTURÉE contre la bibliothèque AVANT tout (y
    // compris en dry-run — le dryRun valide SANS écrire).
    {
      const client = await liveClient(creds);
      const rows = (await client.call("named_query_getExercises", [{}])) as Record<string, unknown>[];
      const lib = new Map<string, string>(Array.isArray(rows) ? rows.map((e) => [((e._id ?? e.id) as string), ((e.name ?? e.title) as string) ?? ""]) : []);
      const err = validateQuickcoachPlan(plan, lib);
      if (err) return { ok: false, date: plan.date, name: plan.name, message: err };
      if (plan.dryRun) {
        return {
          ok: true,
          dryRun: true,
          date: plan.date,
          name: plan.name,
          message: "Dry-run QuickCoach : validation OK (références vérifiées dans la bibliothèque du coach), rien d'écrit.",
          preview: quickcoachPlanPreview(plan),
        };
      }
    }
    // REST ampt : `planCreate` puis `planAssign` (cookie `autologin_token`).
    const ep = epFor(creds);
    const headers = browserHeaders(creds.autologin_token!, ep.origin);
    const body = buildPlanBody(plan);
    const createRes = await fetch(`${ep.amptBase}/api/v1/plans/create`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ ...body, clientId: account.externalId }),
    });
    if (!createRes.ok) {
      let detail = "";
      try {
        const e = (await createRes.json()) as { message?: string };
        detail = e.message ? ` — ${e.message}` : "";
      } catch {
        /* */
      }
      throw new Error(`QuickCoach : création du plan refusée (HTTP ${createRes.status})${detail}.`);
    }
    const created = (await createRes.json()) as { _id?: string; planId?: string };
    const planId = created._id ?? created.planId;
    if (planId) {
      const assignRes = await fetch(`${ep.amptBase}/api/v1/plans/assign`, {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json" },
        body: JSON.stringify({ planId, clientId: account.externalId }),
      });
      if (!assignRes.ok) {
        throw new Error(`QuickCoach : le plan a été créé mais l'ASSIGN a échoué (HTTP ${assignRes.status}).`);
      }
    }
    return {
      ok: true,
      externalEventId: planId,
      date: plan.date,
      name: plan.name,
      message: `Séance « ${plan.name} » planifiée sur QuickCoach (plan créé et assigné au client — pas daté).`,
    };
  },
};

import { z } from "zod";
import type {
  ClientFeedbackEntry,
  ExerciseMatch,
  ExercisePerformanceLog,
  FieldManifestEntry,
  PlanDeleteResult,
  PlanInput,
  PlanRef,
  PlanResult,
  PlanStatus,
  PlannedExercise,
  RawMetric,
  RawWorkout,
} from "../contract.js";
import type { PlatformConnector, PlatformAccountRef } from "../contract.js";
import { isMockSource } from "../../config-loader.js";
import { addWorkout, readMetrics, readWorkouts, removeWorkout } from "../mock-state.js";
import { mockClientFeedback, mockPerformanceLogs } from "../mock.js";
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
 * (`app.quickcoach.fit/sockjs/…` — transport **WebSocket**, trames **tableaux
 * de chaînes JSON** (le double-encodage, cf. `ddp.ts`)), et les écritures
 * passent par un REST interne « ampt » (`api.quickcoach.fit/api/v1/…`). Le
 * connecteur porte ces deux plans :
 *  - **Lecture** (clients, séances, métriques, bibliothèque) : DDP — les
 *    **named queries** de l'app, des **méthodes** `named_query_<nom>`
 *    (`named_query_getCustomers` / `named_query_getPlanOverview`
 *    (+ `named_query_getWorkoutDetails` par plan — les lignes)
 *    / `named_query_getExercisePerformanceCoach` / `named_query_getExercises`
 *    + la méthode plain `exercises.searchForPlanBuilder`) ;
 *  - **Écriture** (plans) : REST ampt `planCreate` (le plan créé **vide**)
 *    + les **mutations** DDP `workoutDetails.update*` + DDP
 *    `workout.publishWorkoutToClient` (la **publication** live — l'ampt
 *    `planAssign` de v705 n'est plus appelé par l'app).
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
  { key: "workouts.detail", label: "Détail de séance (séries / répétitions / repos)", category: "workouts", classification: "standard" },
  {
    key: "workouts.comments",
    label: "Commentaires libres de l'athlète",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote: "Texte libre pouvant contenir des informations de santé ou d'identité.",
  },
  {
    key: "metrics.result",
    label: "Résultat de la dernière réponse (ex. « 4×5 »)",
    category: "metrics",
    classification: "standard",
  },
  {
    key: "metrics.weight",
    label: "Charge levée (l'unité est celle du client — kg/lb)",
    category: "metrics",
    classification: "standard",
  },
  {
    key: "feedback.answers",
    label: "Réponses du client au questionnaire du coach",
    category: "comments",
    classification: "sensitive_hidden_by_default",
    riskNote: "Texte libre du client (santé, ressenti, vie privée) — masqué par défaut (Loi 25).",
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
async function liveClient(c: QuickCoachAuthCreds): Promise<{ client: DdpClient; coachId: string }> {
  return resumeSessionClient(c.autologin_token!, epFor(c));
}

/**
 * `getCoachClients` — les comptes du COACH (les clients). Chaque client = un
 * `PlatformAccountRef` à rattacher à une fiche `ATH-XXX` (l'anonymisation).
 *
 * **Primaire** — `named_query_getCustomers` : **scoped**. Le `result` est
 * confirmé **live** (trames WS de l'app) :
 * `[{ _id, createdAt, profile: { firstName, lastName, active },
 * workoutsPending: […], coachClients: [{ _id, slug }] }]` — l'`_id` est
 * l'`_id` du **user** du client (le `clientId` de la query
 * `named_query_getPlanOverview` / du `planCreate` / de la
 * `publishWorkoutToClient`), le **nom**
 * est dans `profile`
 * (le libellé = l'`externalName` — le nom d'affichage du compte, comme
 * Nolio/TrainHeroic, jamais le nom réel de l'athlète de la fiche). La forme
 * **exacte** des `params` de l'app n'est pas lue (seule la trame `result`
 * l'est) → HALex essaie les 2 formes fidèles au wrapper `NamedQuery` :
 * `{ filters: {} }` puis `{ filters: { _id: { $in: userIds },
 * "profile.active": true } }` (les `userIds` de l'étape 0).
 *
 * **Repli** — le flux 2 étapes de l'app (bundle v705 ; prouvé **live** —
 * mais **sans nom** : les lignes sont `{ _id, profile: { active } }`
 * seulement) :
 *  1. `named_query_getCoachClientsIds` — `params: { filters: { _id:
 *     coachId } }` → `[{ userIds: […] }]` ;
 *  2. `named_query_getCoachClients` — `params: { filters: { _id: { $in:
 *     userIds }, "profile.active": true } }`.
 * Le `coachId` est l'`id` du `result` du resume
 * (`twoFactor.loginByAutoLoginToken`) — l'`_id` du user du COACH (le
 * bundle : `makeClientLoggedIn(r.id, r.token, r.tokenExpires)` →
 * `connection.setUserId(r.id)`).
 *
 * **Écart** : `named_query_getUser` / `named_query_getClientName`
 * (non-scoped, le profil d'un **autre** user) sont **refusés live** — le
 * nom des clients ne se lit que via la query **scoped** `getCustomers`.
 *
 * Le **seul** arg DDP de chaque named query est l'objet de **params**
 * (`{ filters: { … } }`) — le `this.params` de la classe `NamedQuery`
 * (`_fetchStatic` : `callAsync(this.name, this.params)` — le hook
 * `useGrapherQuery` envoie `params: { filters: { … } }`) ; le merge
 * `params.filters` → `$filters` du corps se fait **côté serveur**
 * (`prepareForProcess`).
 */


async function fetchClients(client: DdpClient, coachId: string): Promise<PlatformAccountRef[]> {
  // Étape 0 — `named_query_getCoachClientsIds` `{ filters: { _id: coachId } }`
  // (prouvé **live**) : les `userIds` = les `_id` des user **clients** du
  // coach (`[{ userIds: […] }]`). Sert à la forme `{ _id: { $in } }` de
  // `getCustomers` ci-dessous (et au repli 2 étapes).
  let userIds: string[] = [];
  if (coachId) {
    try {
      const idsRaw = (await client.call("named_query_getCoachClientsIds", [{ filters: { _id: coachId } }])) as Record<string, unknown> | Record<string, unknown>[];
      const idsRows: Record<string, unknown>[] = Array.isArray(idsRaw) ? idsRaw : (idsRaw != null && typeof idsRaw === "object" ? [idsRaw] : []);
      userIds = idsRows
        .flatMap((r) => {
          const arr = Array.isArray(r.userIds) ? r.userIds : [];
          return arr.map((x) => String(x)).filter((x) => x.length > 0);
        })
        .filter((v, i, a) => a.indexOf(v) === i); // dédoublonnage (ordre stable).
    } catch {
      /* `getCoachClientsIds` en échec — pas de `userIds` : la forme
         contraint `_id` de `getCustomers` (ci-dessous) est sautée, le
         repli 2 étapes reste disponible. */
    }
  }
  // Primaire — `named_query_getCustomers` (**scoped**) : le `result` live
  // (trames WS de l'app, confirmé en direct) porte les **noms** :
  // `[{ _id, createdAt, profile: { firstName, lastName, active },
  // workoutsPending, coachClients }]`. La forme **exacte** des `params`
  // de l'app n'est pas lue (seule la trame `result` l'est) → HALex essaie
  // les 2 formes fidèles à l'app : `{ filters: {} }` puis, si vide/échec,
  // `{ filters: { _id: { $in: userIds }, "profile.active": true } }` (le
  // scope du coach — la même contrainte que le repli 2 étapes).
  const callCustomers = async (arg: Record<string, unknown>) => {
    const rows = (await client.call("named_query_getCustomers", [arg])) as Record<string, unknown>[];
    return Array.isArray(rows) ? rows : [];
  };
  const hasNames = (rs: Record<string, unknown>[]) =>
    rs.some((r) => {
      const p = (r.profile ?? null) as Record<string, unknown> | null;
      return p != null && (typeof p.firstName === "string" || typeof p.lastName === "string");
    });
  let rows: Record<string, unknown>[] = [];
  try {
    rows = await callCustomers({ filters: {} });
  } catch {
    /* `{ filters: {} }` refusé — on tente la forme contraint `_id` ci-dessous. */
  }
  if (!hasNames(rows) && userIds.length > 0) {
    try {
      const r2 = await callCustomers({ filters: { _id: { $in: userIds }, "profile.active": true } });
      if (hasNames(r2) || rows.length === 0) rows = r2;
    } catch {
      /* la forme contraint a aussi échoué — repli 2 étapes. */
    }
  }
  if (rows.length > 0) {
    const out: PlatformAccountRef[] = [];
    for (const r of rows) {
      const profile = (r.profile && typeof r.profile === "object" ? r.profile : null) as Record<string, unknown> | null;
      if (profile?.active === false) continue; // inactif (le filtre `"profile.active": true` de l'app)
      const id = String(r._id ?? "");
      if (!id) continue;
      const name =
        [profile?.firstName, profile?.lastName]
          .filter((x): x is string => typeof x === "string" && x.length > 0)
          .join(" ")
          .trim() || "Client QuickCoach";
      out.push({ externalId: id, externalName: name });
    }
    return out;
  }
  // Repli : le flux 2 étapes de l'app (prouvé live) — **sans nom** dans les
  // lignes (`{ _id, profile: { active } }`).
  if (!coachId) {
    // Le `result` du resume ne portait pas l'`id` du compte (le format a
    // changé ?) : pas de filtre `{ _id: coachId }` — pas de listing.
    throw new Error(
      "QuickCoach : le compte du coach n'a pas pu être établi (le « twoFactor.loginByAutoLoginToken » ne renvoie pas son « id ») — re-capture requise.",
    );
  }
  if (userIds.length === 0) return [];
  // `named_query_getCoachClients` — filtré sur ces `userIds` (les clients
  // **actifs** — le filtre `"profile.active": true` de l'app).
  const rows2 = (await client.call("named_query_getCoachClients", [
    { filters: { _id: { $in: userIds }, "profile.active": true } },
  ])) as Record<string, unknown>[];
  const list2 = Array.isArray(rows2) ? rows2 : [];
  const out: PlatformAccountRef[] = [];
  for (const r of list2) {
    const id = String(r._id ?? r.clientId ?? "");
    if (!id) continue;
    out.push({ externalId: id, externalName: "Client QuickCoach" });
  }
  return out;
}

// ---------------------------------------------------------------------------
// SÉANCES / MÉTRIQUES — performances datées (DDP).
// ---------------------------------------------------------------------------

/**
 * Une ligne `named_query_getExercisePerformanceCoach` (le **Historique**
 * des performances — la query de l'app, bundle v705
 * `exercisePerformanceLogs_Q.js`) : la performance d'UN **exercice** du
 * client. `last.createdAt` = la date de la **dernière** réponse ;
 * `lastResponse` = le log de cette réponse (le schema
 * `exercisePerformanceLogs` du bundle : `result`, `sets: [{ reps, weight,
 * unit, note }]`, `isCompleted`, …).
 */
interface PerformanceRow {
  _id?: string;
  exerciseId?: string;
  exercise?: { text?: string };
  clientId?: string;
  last?: { exerciseName?: string; createdAt?: string };
  lastResponse?: {
    result?: string;
    isCompleted?: boolean;
    sets?: { reps?: number; weight?: number; unit?: string; note?: string }[];
  };
  trend?: unknown;
}

/**
 * Une ligne `named_query_getExercisePerformanceLogs` — le log d'UNE
 * **réponse** du client pour UN exercice (le **schema** `exercisePerformanceLogs`
 * du bundle). Le `result` = la chaîne de la réponse (ex. « 4×5 ») ; les
 * `sets` = les séries (la `weight` du 1ᵉʳ set). Parsing **défensif**.
 */
interface PerformanceLogRow {
  createdAt?: string | number;
  result?: string;
  isCompleted?: boolean;
  sets?: { reps?: number; weight?: number; unit?: string }[];
}

/** Une question du COACH (`named_query_getCoachQuestionnaire`). */
interface QuestionRow {
  _id?: string;
  text?: string;
  question?: string;
}

/** Une réponse du CLIENT (`named_query_getClientCoachQuestionnarie`). */
interface AnswerRow {
  createdAt?: string | number;
  answered?: boolean;
  questionId?: string;
  question?: { _id?: string; text?: string };
  answer?: string;
  response?: { text?: string };
}

/**
 * Une ligne `named_query_getPlanOverview` — la **liste live** des plans du
 * client (la query de liste de l'app — `named_query_getWorkouts` et
 * `previewGetWorkouts` n'existent **pas** en production : sonde live
 * « Method not found »). Clés live :
 * `{ _id, userId, createdAt, title, clientId, orderWorkout,
 * statusCompleteDate? }` — `statusCompleteDate` = **epoch ms (nombre)**,
 * porté **seulement** si le client a **TERMINÉ** le plan (le compteur
 * « Terminés » de l'app est dérivé côté client de ce champ).
 */
interface PlanOverviewRow {
  _id?: string;
  title?: string;
  clientId?: string;
  /** Epoch ms (nombre) — seulement si le plan a été réalisé. */
  statusCompleteDate?: number;
  /** Le modèle live de l'app : `DRAFT`/`READY` + `pending`/`skipped`/`done`. */
  creationStatus?: string;
  status?: string;
}

/**
 * Le **statut** du plan à partir du modèle live de l'app :
 * `creationStatus` (`DRAFT`/`READY`) × `status` (`pending`/`skipped`/`done`)
 * → les 4 cartes. `DRAFT` = brouillon ; `READY`+`pending` = à venir (publié) ;
 * `READY`+`skipped` = sauté ; `READY`+`done` = terminé. Absent si les champs
 * ne sont pas portés par la ligne.
 */
function planStatusOf(r: PlanOverviewRow): PlanStatus | undefined {
  if (r.creationStatus === "DRAFT") return "draft";
  if (r.creationStatus === "READY") {
    if (r.status === "pending") return "upcoming";
    if (r.status === "skipped") return "skipped";
    if (r.status === "done") return "done";
  }
  return undefined;
}

/**
 * Une ligne `named_query_getWorkoutDetails` — les **lignes** du plan
 * (`{ filters: { workoutId }, options: { sort: { order: 1, suborder: 1 } } }`).
 * Forme live : `sets`/`reps`/`rest` sont des **chaînes** (`"3"`, `"15"`,
 * `"90sec"`), le superset est une **ligne d'en-tête** (`superset: "true"`,
 * sans `movement`), pas de `rpe`.
 */
interface WorkoutDetailRow {
  _id?: string;
  workoutId?: string;
  movement?: string;
  sets?: string;
  reps?: string;
  rest?: string;
  superset?: string;
  order?: number;
  suborder?: number;
  exerciseId?: string;
}

function toRawWorkout(o: PlanOverviewRow, details: WorkoutDetailRow[]): RawWorkout {
  const date = new Date(o.statusCompleteDate ?? 0).toISOString().slice(0, 10);
  // Seules les lignes « exercice » — la ligne d'en-tête de superset
  // n'a pas de `movement`.
  const rows = details.filter((d) => (d.movement ?? "").length > 0);
  const first = rows[0] ?? null;
  const movement = first?.movement ?? o.title ?? "Performance";
  const sets = first?.sets ?? null;
  const reps = first?.reps ?? null;
  const rest = first?.rest ?? null;
  return {
    externalWorkoutId: o._id ?? `qc-${date}`,
    date,
    title: o.title ?? movement,
    summary: { type: "strength", movement, sets, reps },
    detail: {
      sets,
      reps,
      rest,
      // « série par série » : les exercices du plan (jamais de nom d'athlète).
      exercises: rows.map((d) => ({ movement: d.movement, sets: d.sets, reps: d.reps, rest: d.rest })),
    },
    durationMin: null,
    // Seules les séances **terminées** rentrent ici → jamais `planned`.
    completed: true,
  };
}

// ---------------------------------------------------------------------------
// ÉCRITURE — plans : le flux **live** (trames devtools de l'app) :
//  1. **création** : REST ampt `planCreate` (`POST /api/v1/plans/create`)
//     → `{ clientId, coachId, title, workoutConfig }` → `{ res: "Success",
//     _id }` (l'`_id` = le `workoutId`). Le corps **n'apporte PAS** les
//     exercices : le plan est créé **vide** (`workoutConfig` = les colonnes
//     activées — `sets`/`reps`/`rest`/`other`/`other1`/`other2`).
//  2. **lecture** des lignes : `named_query_getWorkoutDetails`
//     `{ filters: { workoutId }, options: { sort: { order: 1, suborder: 1 } } }`
//     → les lignes `workoutDetails` (vides à la création — leur `_id` est
//     la cible des mutations ci-dessous).
//  3. **mutations** (DDP, par exercice) :
//     `workoutDetails.updateMovementWithExercise { _id, movement,
//     exerciseId }` (le **titre** de la bibliothèque + l'`_id` de
//     l'exercice) + `workoutDetails.updateField { _id, field, value }` pour
//     `reps`/`sets`/`rest` (les `value` sont des **chaînes** : `"10"`,
//     `"3"`, `"90sec"`).
//  4. **publication** : `workout.publishWorkoutToClient { clientId,
//     workoutId }` (méthode plain DDP — trame devtools).
// ---------------------------------------------------------------------------

/**
 * **IMPORT SILENCIEUX** — un template du **catalogue intégré** → la
 * bibliothèque du coach. Le flux **natif de l'app** (source décodée :
 * `TemplateLibrary` + les modales `checkForConflicts`/`applyResolutions`,
 * prouvé **live**) : le builder de l'app, quand le coach sélectionne une
 * variante du catalogue, *importe* exactement cela — HALex le reproduit pour
 * qu'un `quickcoachExerciseId` de **catalogue** (le `halex_search_exercises`
 * en renvoie aussi : ce sont les « templates ») soit planifiable directement.
 *
 *  - `exerciseTemplates.checkForConflicts { exercises: [templateId] }` —
 *    **importe** le template (une **nouvelle** ligne bibliothèque) et renvoie
 *    les **conflits** : les templates dont le coach a déjà une copie
 *    (`[null, [{ template: { _id, … }, _id, text, … }]]` — le `result` DDP
 *    est un **tableau** `[erreur, données]`, `[]` = pas de conflit) ;
 *  - **conflit** → la **copie existante** est utilisée directement (pas de
 *    nouvelle ligne — pas de `applyResolutions` nécessaire : la copie du
 *    coach suffit à planifier) ;
 *  - **pas de conflit** → la **nouvelle** ligne est la ligne de la
 *    bibliothèque qui n'existait pas avant (le **diff** — le champ
 *    `templateId` n'est PAS exposé par la projection de
 *    `named_query_getExercises`, seul le diff par `_id` est fiable).
 *
 * Le résultat entre dans `lib` (`_id` → `{ text, urlVideo, notes }`) et dans
 * `resolved` (l'id du **template** → l'`_id` de la **bibliothèque**) : la
 * planification continue comme pour une ligne bibliothèque ordinaire
 * (la `movement` = la `text` de la ligne, l'`exerciseId` = l'`_id` de la
 * **bibliothèque** — l'app n'écrit **que** des ids bibliothèque).
 */
async function resolveCatalogExercise(
  client: DdpClient,
  coachId: string,
  ref: string,
  lib: Map<string, { text: string; urlVideo?: string; notes?: string }>,
  resolved: Map<string, string>,
): Promise<void> {
  // Le snapshot **avant** import (le diff par `_id` — pas d'horloge : la
  // `createdAt` est côté serveur).
  const before = new Set([...lib.keys()]);
  const res = (await client.call("exerciseTemplates.checkForConflicts", [
    { exercises: [ref] },
  ])) as unknown;
  // Le `result` DDP est un **tableau** `[erreur, données]` : `[]` = pas de
  // conflit (l'import est fait) ; `[null, conflits]` = les copies
  // existantes du coach pour ce template.
  let conflicts: Record<string, unknown>[] = [];
  if (Array.isArray(res)) {
    if (res.length > 0 && res[0]) {
      throw new Error("QuickCoach : l'import de l'exercice du catalogue a été refusé (checkForConflicts) — vérifiez la référence via halex_search_exercises.");
    }
    const c = res[1];
    if (Array.isArray(c)) conflicts = c as Record<string, unknown>[];
  }
  if (conflicts.length > 0) {
    // **Conflit** : le coach a déjà une copie → on la planifie directement
    // (son `_id` est l'`exerciseId` des mutations — comme l'app le ferait).
    const c =
      conflicts.find((x) => ((x.template as Record<string, unknown> | undefined)?._id ?? undefined) === ref) ??
      conflicts[0]!;
    const libId = String(c._id ?? "");
    lib.set(libId, {
      text: String(c.text ?? ""),
      urlVideo: (c.urlVideo as string | undefined) ?? undefined,
      notes: (c.notes as string | undefined) ?? undefined,
    });
    resolved.set(ref, libId);
    return;
  }
  // **Pas de conflit** : l'import est fait — la **nouvelle** ligne de la
  // bibliothèque (le diff par `_id`).
  const rows = (await client.call("named_query_getExercises", [
    { filters: { userId: coachId } },
  ])) as Record<string, unknown>[];
  const fresh = (Array.isArray(rows) ? rows : []).filter((r) => !before.has(String(r._id ?? "")));
  if (fresh.length === 0) {
    throw new Error(
      `QuickCoach : l'import de l'exercice du catalogue dans la bibliothèque n'a pas abouti (réf inconnue du catalogue intégré ?) — vérifiez la référence via halex_search_exercises.`,
    );
  }
  const row = fresh.at(-1)!;
  const libId = String(row._id ?? "");
  lib.set(libId, {
    text: String(row.text ?? row.name ?? ""),
    urlVideo: row.urlVideo as string | undefined,
    notes: row.notes as string | undefined,
  });
  resolved.set(ref, libId);
}

/** Validation STRUCTURÉE QuickCoach (échec = rien d'écrit). */
function validateQuickcoachPlan(plan: PlanInput): string | null {
  const exs: PlannedExercise[] = plan.exercises ?? [];
  if (exs.length === 0) return "QuickCoach : planification STRUCTURÉE vide (aucun exercice).";
  for (let i = 0; i < exs.length; i++) {
    const e = exs[i]!;
    if (!e.quickcoachExerciseId) {
      return `QuickCoach : exercice n°${i + 1} sans référence « quickcoachExerciseId » (via halex_search_exercises).`;
    }
  }
  return null;
}

/**
 * Texte → **HTML** des **notes** QuickCoach (l'éditeur riche de l'app —
 * trames live : `workout.updateNotes` (les notes **globales** du plan) et
 * `workoutDetail.updateNotes` (la note **par exercice**) portent du **HTML**
 * : `"<p>test</p>"`). Une **ligne** du texte = un `<p>` ; les entités sont
 * échappées (le texte est du `instruction`/`description` de la demande —
 * jamais de HTML brut d'un tiers).
 */
function qcNotesHtml(text: string): string {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => `<p>${l.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</p>`)
    .join("");
}

/**
 * **Groupes de superset** d'une planification QuickCoach — les **séquelles
 * consécutives** d'exercices qui partagent le même libellé `superset` (non
 * vide). Une séquelle de **deux** exercices ou plus forme un superset (un seul
 * exercice n'en est pas un — il reste une ligne ordinaire). Renvoie les
 * plages d'indices `[start, end)` des groupes, dans l'ordre du plan.
 */
function supersetGroups(exs: PlannedExercise[]): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let i = 0;
  while (i < exs.length) {
    const label = (exs[i]!.superset ?? "").trim();
    if (!label) {
      i++;
      continue;
    }
    let j = i + 1;
    while (j < exs.length && (exs[j]!.superset ?? "").trim() === label) j++;
    if (j - i >= 2) out.push({ start: i, end: j });
    i = j;
  }
  return out;
}

/**
 * L'**id du superset** renvoyé par `transformSuperset` — la méthode est de
 * l'app **courante** (absente du bundle v705 de référence) : le `result` est
 * traité comme l'id du superset créé (une **chaîne**, ou un **objet** portant
 * l'`_id`/`supersetId`). `null` si non interprétable (le **repli** de
 * `createSuperset` re-lit alors les lignes du plan).
 */
function extractSupersetId(res: unknown): string | null {
  if (typeof res === "string" && res.length > 0) return res;
  if (res && typeof res === "object") {
    const o = res as Record<string, unknown>;
    if (typeof o._id === "string" && o._id.length > 0) return o._id;
    if (typeof o.supersetId === "string" && o.supersetId.length > 0) return o.supersetId;
  }
  return null;
}

/**
 * Les **`_id` des en-têtes de superset** d'un plan — les lignes
 * `named_query_getWorkoutDetails` avec `superset === "true"` (la ligne
 * d'en-tête, **sans** `movement`). Sert le **repli** de `createSuperset`
 * (l'en-tête **nouveau** par différence avant/après).
 */
async function readSupersetHeaderIds(client: DdpClient, workoutId: string): Promise<string[]> {
  const rows = (await client.call("named_query_getWorkoutDetails", [
    { filters: { workoutId }, options: { sort: { order: 1, suborder: 1 } } },
  ])) as WorkoutDetailRow[];
  return (Array.isArray(rows) ? rows : [])
    .filter((r) => r.superset === "true")
    .map((r) => r._id)
    .filter((id): id is string => typeof id === "string" && id.length > 0);
}

/**
 * **Crée un superset** à partir d'une 1ʳᵉ ligne — la méthode **live**
 * `workoutDetail.transformSuperset { _id }` : la ligne devient le **1ᵉʳ
 * item** du superset (un **nouvel** id est créé — l'en-tête
 * `superset: "true"`, sans `movement`). Renvoie l'**id du superset** (la
 * cible des `injectSupersetItem` suivants) : le `result` s'il est lisible,
 * sinon le **repli** (re-lecture des lignes — l'en-tête nouveau par
 * différence avant/après).
 */
async function createSuperset(client: DdpClient, workoutId: string, firstRowId: string): Promise<string> {
  const before = await readSupersetHeaderIds(client, workoutId);
  const res = await client.call("workoutDetail.transformSuperset", [{ _id: firstRowId }]);
  const direct = extractSupersetId(res);
  if (direct) return direct;
  const after = await readSupersetHeaderIds(client, workoutId);
  const fresh = after.find((id) => !before.includes(id));
  if (fresh) return fresh;
  throw new Error(
    "QuickCoach : « transformSuperset » n'a pas renvoyé d'id de superset lisible (ni dans le `result`, ni de nouvel en-tête à la re-lecture) — impossible de grouper les lignes en superset.",
  );
}

/**
 * **Groupe les exercices** en superset(s) — la suite du flux d'écriture, une
 * fois les lignes **remplies** (le superset opère sur des lignes porteuses).
 * Pour chaque séquelle de deux exercices ou plus partageant un libellé
 * `superset` :
 *  - `workoutDetail.transformSuperset { _id: 1ʳᵉ ligne }` → l'id du superset
 *    (la 1ʳᵉ ligne devient le 1ᵉʳ item) ;
 *  - `workoutDetail.injectSupersetItem { _id, supersetId, injectSuborder }`
 *    pour **chaque** ligne suivante (le `injectSuborder` live = `200000`).
 * Les méthodes sont de l'app **courante** (absentes du bundle v705) — un échec
 * remonte en message lisible (les lignes restent remplies, non groupées).
 */
async function applySupersets(
  client: DdpClient,
  workoutId: string,
  planRows: { _id?: string }[],
  exs: PlannedExercise[],
): Promise<void> {
  for (const g of supersetGroups(exs)) {
    const first = planRows[g.start];
    if (first?._id == null) {
      throw new Error("QuickCoach : la 1ʳᵉ ligne du superset ne porte pas de `_id` — impossible de le créer.");
    }
    const supersetId = await createSuperset(client, workoutId, first._id);
    for (let k = g.start + 1; k < g.end; k++) {
      const row = planRows[k];
      if (row?._id == null) {
        throw new Error("QuickCoach : une ligne du superset ne porte pas de `_id` — impossible de la regrouper.");
      }
      await client.call("workoutDetail.injectSupersetItem", [
        { _id: row._id, supersetId, injectSuborder: 200000 },
      ]);
    }
  }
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
    const { client } = await liveClient(creds);
    // Les séances du client — la **liste live** est
    // `named_query_getPlanOverview` `{ filters: { clientId } }` (sonde
    // live : `named_query_getWorkouts` / `previewGetWorkouts` — les noms
    // du bundle v705 — n'existent **pas** en production : « Method not
    // found » ; `getCoachClientsWorkouts` est un 3ᵉ écart). Une ligne = un
    // **plan** : `{ _id, title, createdAt, orderWorkout,
    // statusCompleteDate? }` — `statusCompleteDate` en **epoch ms**,
    // **seulement** si le client l'a **TERMINÉ** (les plans « à venir »/
    // brouillon n'en portent pas). HALex ne lit que les séances
    // **terminées** (une séance = une `statusCompleteDate`), puis les
    // **lignes** de chaque plan via `named_query_getWorkoutDetails`
    // (`{ filters: { workoutId }, options: { sort: { order: 1,
    // suborder: 1 } } }` — valeurs **chaînes**). **Aucun avalage** : un
    // refus de méthode remonte en message lisible (le « Method not found
    // silencieux → [] » est précisément le bug qui a masqué la mauvaise
    // lecture).
    const rows = (await client.call("named_query_getPlanOverview", [
      { filters: { clientId: account.externalId } },
    ])) as PlanOverviewRow[];
    const list = Array.isArray(rows) ? rows : [];
    const out: RawWorkout[] = [];
    for (const r of list) {
      if (typeof r.statusCompleteDate !== "number") continue; // plan en attente
      const date = new Date(r.statusCompleteDate).toISOString().slice(0, 10);
      if (date < window.startDate || date > window.endDate) continue;
      const details = (await client.call("named_query_getWorkoutDetails", [
        { filters: { workoutId: r._id }, options: { sort: { order: 1, suborder: 1 } } },
      ])) as WorkoutDetailRow[];
      out.push(toRawWorkout(r, Array.isArray(details) ? details : []));
    }
    return out;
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
    const { client } = await liveClient(creds);
    // Les performances passées du client — `named_query_getExercisePerformanceCoach`
    // (la query du **Historique** de l'app — **forme live** : l'app l'appelle
    // `{ filters: { clientId }, options: { limit, skip } }` ; trames devtools).
    // Une ligne = la performance d'UN **exercice** du client (bundle v705,
    // `exercisePerformanceLogs_Q.js`) : `{ _id, exerciseId, exercise: { text },
    // clientId, last: { exerciseName, createdAt }, lastResponse, trend }` —
    // `last.createdAt` est la date de la **dernière** réponse (tri live :
    // `sort: { "last.createdAt": -1 }`), `lastResponse` = le log de la
    // dernière réponse (`{ result, sets: [{ reps, weight, unit }], … }` —
    // le schema `exercisePerformanceLogs` du bundle). HALex agrège **par
    // date** (la 1ʳᵉ valeur non nulle par clé — les lignes sont triées
    // par `last.createdAt` décroissant). **Dégradation** : un déploiement
    // peut ne PAS l'exposer (live : « Method not found » — écart de version
    // SERVEUR) → la lecture est **vide** (PAS d'échec).
    let rows: PerformanceRow[];
    try {
      rows = (await client.call("named_query_getExercisePerformanceCoach", [
        { filters: { clientId: account.externalId }, options: { limit: 200, skip: 0 } },
      ])) as PerformanceRow[];
    } catch {
      return [];
    }
    const list = Array.isArray(rows) ? rows : [];
    const byDate: Record<string, Record<string, string | number | null>> = {};
    for (const r of list) {
      const date = (r.last?.createdAt ?? "").slice(0, 10);
      if (!date) continue;
      const bucket = byDate[date] ?? (byDate[date] = {});
      const result = typeof r.lastResponse?.result === "string" ? r.lastResponse.result.trim() : "";
      if (result && bucket["result"] == null) bucket["result"] = result;
      const sets = Array.isArray(r.lastResponse?.sets) ? r.lastResponse!.sets : [];
      const weight = sets.map((s) => s.weight).find((w): w is number => typeof w === "number");
      if (weight != null && bucket["weight"] == null) bucket["weight"] = weight;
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
    const { client, coachId } = await liveClient(creds);
    // La méthode **live** de l'app `exercises.searchForPlanBuilder`
    // `{ query, coachId }` : le `result` est un **objet** `{ tasks,
    // templates }` (PAS un tableau — l'attendre tel quel donnait `[]`) :
    //  - `tasks` : la **bibliothèque du coach** (les exercices
    //    **planifiables** — le `quickcoachExerciseId` = l'`_id` de la
    //    bibliothèque du coach, cf. la trame live `exerciseId:
    //    cDQJpJkXTmS8FJ66M` = l'`_id` de la bibliothèque) ;
    //  - `templates` : le **catalogue intégré** de l'app (les variantes de
    //    l'exercice — « squat » → 144 entrées). **Planifiables
    //    directement** par HALex : `planWorkout` les *importe*
    //    silencieusement dans la bibliothèque du coach (le flux natif de
    //    l'app — un **nouvel** `_id` est créé à l'import).
    // HALex renvoie les **deux** (la **liste complète** que l'app montre),
    // dédoublonnés par titre — la **bibliothèque passe d'abord** (ce qui est
    // planifiable directement ; un même titre en bibliothèque + catalogue
    // ne remonte qu'une fois, sur l'entrée planifiable).
    const res = (await client.call("exercises.searchForPlanBuilder", [
      { query: query.trim(), coachId },
    ])) as { tasks?: Record<string, unknown>[]; templates?: Record<string, unknown>[] };
    const tasks = Array.isArray(res?.tasks) ? res.tasks : [];
    const templates = Array.isArray(res?.templates) ? res.templates : [];
    const seen = new Set<string>();
    const out: { title: string; quickcoachExerciseId?: string }[] = [];
    const push = (e: Record<string, unknown>): void => {
      const title = ((e.text ?? e.title ?? e.name) as string) || "Exercice";
      const key = title.trim().toLowerCase();
      if (key.length === 0 || seen.has(key)) return;
      seen.add(key);
      out.push({ title, quickcoachExerciseId: ((e._id ?? e.id) as string) || undefined });
    };
    for (const e of tasks) push(e); // la bibliothèque d'abord (planifiable)
    for (const e of templates) push(e); // puis le catalogue intégré
    return out.slice(0, limit);
  },

  /**
   * ÉCRITURE — planifier une séance (un PLAN QuickCoach, **pas daté**). Le
   * `date` de `PlanInput` est **ignoré** (un plan QuickCoach n'est pas une
   * entrée d'agenda : il devient daté à la réalisation, `statusCompleteDate`).
   * Le flux **live** (trames devtools de l'app) : **création** par REST
   * ampt `planCreate` (`{ clientId, coachId, title, workoutConfig }` — le
   * plan est créé **vide**) → **lecture** des lignes
   * `named_query_getWorkoutDetails` → **mutations** par exercice
   * `workoutDetails.updateMovementWithExercise` +
   * `workoutDetails.updateField` (reps/sets/rest) → **publication**
   * `workout.publishWorkoutToClient` (méthode **plain** DDP). La cible est
   * le **client** rattaché à l'ATH-XXX. STRUCTURÉE : validation contre la
   * bibliothèque AVANT écriture (échec = rien d'écrit), y compris en
   * dry-run.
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
    const { client, coachId } = await liveClient(creds);
    // Toute la bibliothèque du COACH : `named_query_getExercises`
    // `params: [{ filters: { userId: <coach> } }]` — la forme **live**
    // (sonde live : le filtre `active` est **refusé** « This request isn't
    // allowed. » — le champ de la ligne s'appelle `activate`, pas `active` ;
    // la query n'est PAS auto-scopée : le filtre **doit** porter `userId`).
    // Le **titre** est dans `text` (PAS `name`).
    const rows = (await client.call("named_query_getExercises", [{ filters: { userId: coachId } }])) as Record<string, unknown>[];
    // La bibliothèque : `_id` → `{ text, urlVideo, notes }` — le **titre**
    // est dans `text` (PAS `name`) ; `urlVideo`/`notes` sont portés par la
    // ligne (la forme **live** de la mutation ci-dessous).
    const lib = new Map<string, { text: string; urlVideo?: string; notes?: string }>(
      (Array.isArray(rows) ? rows : []).map((e) => [
        ((e._id ?? e.id) as string),
        { text: ((e.text ?? e.name) as string) ?? "", urlVideo: e.urlVideo as string | undefined, notes: e.notes as string | undefined },
      ]),
    );
    // Les références **non bibliothèques** = les templates du **catalogue
    // intégré** (le `halex_search_exercises` en renvoie aussi) : l'**import
    // silencieux** dans la bibliothèque du coach (le flux **natif de
    // l'app** — le builder fait exactement cela quand le coach sélectionne
    // une variante du catalogue, plus d'étape « importez-le d'abord »).
    // **Réal** uniquement : le dry-run n'écrit **rien** (pas d'import).
    const unresolved = (plan.exercises ?? [])
      .map((e) => e.quickcoachExerciseId)
      .filter((ref): ref is string => !!ref && !lib.has(ref));
    // id du **template** → l'`_id` de la **bibliothèque** (l'import résout
    // l'un vers l'autre — les mutations n'écrivent que des ids
    // bibliothèque).
    const resolved = new Map<string, string>();
    if (unresolved.length > 0 && !plan.dryRun) {
      for (const ref of [...new Set(unresolved)]) {
        try {
          await resolveCatalogExercise(client, coachId, ref, lib, resolved);
        } catch (e) {
          return { ok: false, date: plan.date, name: plan.name, message: e instanceof Error ? e.message : String(e) };
        }
      }
    }
    const err = validateQuickcoachPlan(plan);
    if (err) return { ok: false, date: plan.date, name: plan.name, message: err };
    if (plan.dryRun) {
      const catalogNote =
        unresolved.length > 0
          ? ` — ${unresolved.length === 1 ? "1 référence catalogue sera" : unresolved.length + " références catalogue seront"} importée${unresolved.length > 1 ? "s" : ""} silencieusement dans la bibliothèque du coach à l'exécution`
          : "";
      return {
        ok: true,
        dryRun: true,
        date: plan.date,
        name: plan.name,
        message: `Dry-run QuickCoach : validation OK (références vérifiées dans la bibliothèque du coach${catalogNote}), rien d'écrit.`,
        preview: quickcoachPlanPreview(plan),
      };
    }
    // ÉCRITURE — le flux **live** (trames devtools de l'app) :
    //  1. **création** : REST ampt `planCreate` → `{ clientId, coachId,
    //     title, workoutConfig }` → `{ res: "Success", _id }` (l'`_id` = le
    //     `workoutId`). Le corps **n'apporte PAS** les exercices : le plan
    //     est créé **vide** (`workoutConfig` = les colonnes activées).
    //  2. **lecture** des lignes : `named_query_getWorkoutDetails`
    //     `{ filters: { workoutId }, options: { sort: { order: 1,
    //     suborder: 1 } } }` → les lignes `workoutDetails` (vides à la
    //     création — leur `_id` est la cible des mutations ci-dessous).
    //  3. **mutations** (DDP, par exercice) :
    //     `workoutDetails.updateMovementWithExercise { _id, movement,
    //     exerciseId }` (le **titre** de la bibliothèque + l'`_id` de
    //     l'exercice) + `workoutDetails.updateField { _id, field, value }`
    //     pour `reps`/`sets`/`rest` (les `value` sont des **chaînes** :
    //     `"10"`, `"3"`, `"90sec"`). Le plan est créé avec **6 lignes
    //     vides** (live) — les exercices **au-delà** sont **ajoutés** par
    //     `detail.insert { planId }` (méthode **plain** DDP, trame live) +
    //     re-lecture des lignes.
    //  4. **notes globales** du plan : `workout.updateNotes { _id, notes }`
    //     (le `notes` est du **HTML** — trame live : `"<p>test</p>"`) — si
    //     la demande porte une `description`.
    //  5. **superset(s)** : les séquelles d'exercices qui partagent un
    //     libellé `superset` sont groupées **une fois les lignes remplies** —
    //     `workoutDetail.transformSuperset { _id: 1ʳᵉ ligne }` (la 1ʳᵉ
    //     ligne devient le 1ᵉʳ item d'un superset **nouveau**) puis
    //     `workoutDetail.injectSupersetItem { _id, supersetId,
    //     injectSuborder: 200000 }` pour chaque ligne suivante (les méthodes
    //     de l'app **courante** — absentes du bundle v705).
    //  6. **publication** : `workout.publishWorkoutToClient { clientId,
    //     workoutId }` (méthode **plain** DDP).
    const ep = epFor(creds);
    const headers = browserHeaders(creds.autologin_token!, ep.origin);
    const createRes = await fetch(`${ep.amptBase}/api/v1/plans/create`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({
        clientId: account.externalId,
        coachId,
        title: plan.name,
        // Les colonnes du plan (le « Champs activés » du formulaire) —
        // tout activé (Séries / Rép. / Repos / Autres×3).
        workoutConfig: { sets: true, reps: true, rest: true, other: true, other1: true, other2: true },
      }),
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
    const created = (await createRes.json()) as { res?: string; _id?: string };
    const workoutId = created._id;
    if (!workoutId) {
      throw new Error("QuickCoach : le `planCreate` a abouti mais ne renvoie pas d'`_id` (le `workoutId`).");
    }
    // Les lignes du plan (vides à la création) — la lecture du builder.
    const detailRows = (await client.call("named_query_getWorkoutDetails", [
      { filters: { workoutId }, options: { sort: { order: 1, suborder: 1 } } },
    ])) as { _id?: string }[];
    let planRows = Array.isArray(detailRows) ? detailRows : [];
    const exs: PlannedExercise[] = plan.exercises ?? [];
    // Le plan est créé avec **6 lignes vides** (live) : au-delà, on
    // **ajoute** les lignes manquantes — la méthode **live**
    // `detail.insert { planId }` (trame devtools) — puis on **re-lit**
    // les lignes (le `result` de `detail.insert` n'est **pas** capturé :
    // la re-lecture triée `{ order: 1, suborder: 1 }` est la source de
    // vérité, les lignes insérées portent l'`order` le plus grand).
    if (planRows.length < exs.length) {
      for (let i = 0; i < exs.length - planRows.length; i++) {
        await client.call("detail.insert", [{ planId: workoutId }]);
      }
      const moreRows = (await client.call("named_query_getWorkoutDetails", [
        { filters: { workoutId }, options: { sort: { order: 1, suborder: 1 } } },
      ])) as { _id?: string }[];
      planRows = Array.isArray(moreRows) ? moreRows : [];
    }
    if (planRows.length < exs.length) {
      // Sans les lignes manquantes, on ne peut PAS ajouter les exercices
      // (la mutation porte le `_id` d'une ligne). Échec lisible (le
      // plan reste à nettoyer côté app).
      throw new Error(`QuickCoach : le plan ne porte pas assez de lignes (attendu : ${exs.length}, trouvé : ${planRows.length}) — impossible d'ajouter les exercices.`);
    }
    for (let i = 0; i < exs.length; i++) {
      const e = exs[i]!;
      const row = planRows[i];
      if (row?._id == null) {
        throw new Error("QuickCoach : la ligne du plan ne porte pas de `_id` — impossible d'ajouter l'exercice.");
      }
      const ref = e.quickcoachExerciseId;
      // L'`_id` de la **bibliothèque** : l'id tel quel s'il est déjà une
      // ligne bibliothèque, sinon la **résolution** de l'import silencieux
      // (l'id du template → l'`_id` de la copie — les mutations n'écrivent
      // **que** des ids bibliothèque, comme l'app).
      const libId = ref ? (resolved.get(ref) ?? ref) : undefined;
      // Le **titre** de l'exercice (la `text` de la bibliothèque) — la
      // `movement` de la ligne. La forme **live** de la mutation porte
      // aussi `urlVideo` + `notes` (la vidéo de démo + les notes de la
      // bibliothèque — trame live de l'app) ; le serveur les tolère vides
      // (omis).
      const meta = libId ? lib.get(libId) : undefined;
      const title = meta?.text ?? e.instruction?.trim() ?? "Exercice";
      await client.call("workoutDetails.updateMovementWithExercise", [
        {
          _id: row._id,
          movement: title,
          exerciseId: libId,
          images: [],
          ...(meta?.urlVideo ? { urlVideo: meta.urlVideo } : {}),
          ...(meta?.notes ? { notes: meta.notes } : {}),
        },
      ]);
      const reps = e.reps != null ? (Array.isArray(e.reps) ? e.reps[e.reps.length - 1] : e.reps) : null;
      if (reps != null) {
        await client.call("workoutDetails.updateField", [{ _id: row._id, field: "reps", value: String(reps) }]);
      }
      if (e.sets != null) {
        await client.call("workoutDetails.updateField", [{ _id: row._id, field: "sets", value: String(e.sets) }]);
      }
      if (e.rest != null) {
        await client.call("workoutDetails.updateField", [{ _id: row._id, field: "rest", value: `${e.rest}sec` }]);
      }
      // La **note par exercice** — la méthode **live**
      // `workoutDetail.updateNotes { _id, exerciseId, notes }` (trame
      // devtools : `_id` = la **ligne**, `exerciseId` = l'`_id` de la
      // bibliothèque, `notes` = du **HTML**). L'`instruction` de la
      // demande = la note visible par l'athlète (le tempo, l'enchaînement,
      // la technique — trame live : « 1. Set Up: … 2. Squat: … »).
      const ins = e.instruction?.trim();
      if (ins) {
        await client.call("workoutDetail.updateNotes", [
          { _id: row._id, exerciseId: libId, notes: qcNotesHtml(ins) },
        ]);
      }
    }
    // Les **superset(s)** — les séquelles d'exercices qui partagent un
    // libellé `superset` sont groupées **une fois les lignes remplies** :
    // `workoutDetail.transformSuperset { _id: 1ʳᵉ ligne }` (la 1ʳᵉ ligne
    // devient le 1ᵉʳ item d'un superset **nouveau**) puis
    // `workoutDetail.injectSupersetItem { _id, supersetId, injectSuborder }`
    // pour chaque ligne suivante (les méthodes de l'app **courante** —
    // absentes du bundle v705).
    await applySupersets(client, workoutId, planRows, exs);
    // Les **notes globales** du plan — la méthode **live**
    // `workout.updateNotes { _id, notes }` (trame devtools :
    // `notes: "<p>test</p>"` — le `notes` est du **HTML**, l'éditeur riche
    // de l'app) : la `description` de la demande → une ligne = un `<p>`.
    const desc = plan.description?.trim();
    if (desc) {
      await client.call("workout.updateNotes", [{ _id: workoutId, notes: qcNotesHtml(desc) }]);
    }
    // La **publication** live : DDP `workout.publishWorkoutToClient`.
    await client.call("workout.publishWorkoutToClient", [
      { clientId: account.externalId, workoutId },
    ]);
    return {
      ok: true,
      externalEventId: workoutId,
      date: plan.date,
      name: plan.name,
      message: `Séance « ${plan.name} » planifiée sur QuickCoach (plan créé, exercices ajoutés et publié au client — pas daté).`,
    };
  },

  /**
   * **LISTE** les plans du client (lecture) — la même query que
   * `fetchWorkouts` : `named_query_getPlanOverview { filters: { clientId } }`
   * (la **liste live** des plans du client). Une ligne = un plan
   * (`{ _id, title, clientId, statusCompleteDate? }`) → HALex renvoie
   * `{ planId, title }` (le `planId` = l'`_id`, la **cible** de
   * `deletePlan`). Sert la **suppression de plan** de la UI Coach (le
   * listing + la validation par titre).
   */
  async listPlans(credsRaw: Record<string, string>, account: PlatformAccountRef): Promise<PlanRef[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      // Brouillon : les « plans » du compte = les séances du mock (l'id =
      // l'`externalWorkoutId`, le titre). Zéro réseau.
      const list = readWorkouts("quickcoach", account.externalId, "strength");
      return list.map((w) => ({ planId: w.externalWorkoutId, title: w.title }));
    }
    const { client } = await liveClient(creds);
    const rows = (await client.call("named_query_getPlanOverview", [
      { filters: { clientId: account.externalId } },
    ])) as PlanOverviewRow[];
    return (Array.isArray(rows) ? rows : [])
      .filter((r) => typeof r._id === "string")
      .map((r) => ({ planId: r._id as string, title: (r.title ?? "").trim(), status: planStatusOf(r) }));
  },

  /**
   * **SUPPRIME** un plan du client (ÉCRITURE **destructive**) — l'ampt
   * `POST /api/v2/plans/delete` (**v2**, pas v1) : corps
   * `{ planIds: [planId], coachId }` → `{ res: "Success", _ids }` (le cookie
   * `autologin_token`, comme le `planCreate`). La **validation** (titre →
   * `planId`, confirmation du demandeur) est faite **en amont** (l'API
   * privée, scopée au coach) : ici on ne fait que l'appel plateforme.
   */
  async deletePlan(credsRaw: Record<string, string>, account: PlatformAccountRef, planId: string): Promise<PlanDeleteResult> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      const ok = removeWorkout("quickcoach", account.externalId, "strength", planId);
      return { ok, message: ok ? "Plan supprimé (brouillon)." : "Aucun plan à supprimer (brouillon)." };
    }
    const ep = epFor(creds);
    // Le `coachId` vient du resume (la `liveClient` ouvre la session DDP —
    // seul le `coachId` est requis ici : la suppression est un appel **ampt**,
    // pas du DDP).
    const { coachId } = await liveClient(creds);
    const headers = browserHeaders(creds.autologin_token!, ep.origin);
    const res = await fetch(`${ep.amptBase}/api/v2/plans/delete`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ planIds: [planId], coachId }),
    });
    if (!res.ok) {
      let detail = "";
      try {
        const e = (await res.json()) as { message?: string };
        detail = e.message ? ` — ${e.message}` : "";
      } catch {
        /* */
      }
      return { ok: false, message: `QuickCoach : la suppression du plan est refusée (HTTP ${res.status})${detail}.` };
    }
    const body = (await res.json()) as { res?: string };
    if (body.res !== "Success") {
      return { ok: false, message: `QuickCoach : la suppression du plan n'a pas abouti (${body.res ?? "inconnu"}).` };
    }
    return { ok: true, message: "Plan supprimé sur QuickCoach." };
  },

  /**
   * **LOGS** de performance d'UN **exercice** (lecture LIVE) —
   * `named_query_getExercisePerformanceLogs` : `{ filters: { clientId,
   * exerciseId, result: { $exists: true, $nin: ["-",""," "] } }, options:
   * { sort: { createdAt: 1 } } }` (**trames live**). Une ligne = le log d'UNE
   * **réponse** du client (la `result` + les `sets` — `weight`). HALex
   * **filtre par fenêtre** (le tri live est `createdAt` croissant).
   * **Dégradation** : la méthode peut ne PAS être exposée (écart de version
   * serveur — « Method not found ») → la lecture est **vide** (PAS d'échec).
   */
  async performanceLogs(
    credsRaw: Record<string, string>,
    account: PlatformAccountRef,
    exerciseId: string,
    window: { startDate: string; endDate: string },
  ): Promise<ExercisePerformanceLog[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return mockPerformanceLogs(account.externalId, exerciseId, window);
    }
    const { client } = await liveClient(creds);
    let rows: PerformanceLogRow[];
    try {
      rows = (await client.call("named_query_getExercisePerformanceLogs", [
        {
          filters: { clientId: account.externalId, exerciseId, result: { $exists: true, $nin: ["-", "", " "] } },
          options: { sort: { createdAt: 1 } },
        },
      ])) as PerformanceLogRow[];
    } catch {
      return [];
    }
    const list = Array.isArray(rows) ? rows : [];
    const out: ExercisePerformanceLog[] = [];
    for (const r of list) {
      const date = (typeof r.createdAt === "string" ? r.createdAt : typeof r.createdAt === "number" ? new Date(r.createdAt).toISOString() : "").slice(0, 10);
      if (!date) continue;
      if (date < window.startDate || date > window.endDate) continue;
      const result = typeof r.result === "string" ? r.result.trim() : "";
      const sets = Array.isArray(r.sets) ? r.sets : [];
      const weight = sets.map((s) => s?.weight).find((w): w is number => typeof w === "number") ?? null;
      out.push({ date, result, weight });
    }
    return out;
  },

  /**
   * **RETOURS DU CLIENT** (lecture LIVE) — les **réponses** du client au
   * questionnaire du COACH. Deux queries (le **feedback** = les réponses
   * appariées aux questions) :
   *  - `named_query_getCoachQuestionnaire { filters: { userId: coachId } }`
   *    — les **questions** (le questionnaire du **coach** ; le `userId` =
   *    l'`_id` du coach, PAS le `clientId`) ;
   *  - `named_query_getClientCoachQuestionnarie` — les **réponses** du
   *    client : `{ filters: { clientId, answered: true }, options: { sort:
   *    { createdAt: -1 }, limit: 8, skip: 0 } }` (**typo live « narie »
   *    conservée**).
   * Le parsing est **défensif** (plusieurs formes de champs) — le `result`
   * exact est validé en live.
   */
  async clientFeedback(credsRaw: Record<string, string>, account: PlatformAccountRef): Promise<ClientFeedbackEntry[]> {
    const creds = credsSchema.parse(credsRaw);
    if (isMockBase()) {
      return mockClientFeedback(account.externalId);
    }
    const { client, coachId } = await liveClient(creds);
    // Les **questions** du COACH (le questionnaire).
    let questions: QuestionRow[] = [];
    try {
      const q = (await client.call("named_query_getCoachQuestionnaire", [{ filters: { userId: coachId } }])) as QuestionRow[];
      questions = Array.isArray(q) ? q : [];
    } catch {
      questions = [];
    }
    const byQuestion = new Map<string, string>();
    for (const q of questions) {
      const id = typeof q?._id === "string" ? q._id : "";
      const text = typeof q?.text === "string" ? q.text : typeof q?.question === "string" ? q.question : "";
      if (id && text) byQuestion.set(id, text);
    }
    // Les **réponses** du CLIENT (les 8 dernières, répondues).
    let answers: AnswerRow[] = [];
    try {
      const a = (await client.call("named_query_getClientCoachQuestionnarie", [
        { filters: { clientId: account.externalId, answered: true }, options: { sort: { createdAt: -1 }, limit: 8, skip: 0 } },
      ])) as AnswerRow[];
      answers = Array.isArray(a) ? a : [];
    } catch {
      answers = [];
    }
    const out: ClientFeedbackEntry[] = [];
    for (const a of answers) {
      const date = (typeof a.createdAt === "string" ? a.createdAt : typeof a.createdAt === "number" ? new Date(a.createdAt).toISOString() : "").slice(0, 10);
      if (!date) continue;
      const questionId = typeof a.questionId === "string" ? a.questionId : a.question && typeof a.question._id === "string" ? a.question._id : "";
      const question = byQuestion.get(questionId) ?? (a.question && typeof a.question.text === "string" ? a.question.text : "");
      const answer = typeof a.answer === "string" ? a.answer : a.response && typeof a.response.text === "string" ? a.response.text : "";
      out.push({ date, question, answer });
    }
    return out;
  },
};

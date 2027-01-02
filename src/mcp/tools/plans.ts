import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Planner } from "../../planner.js";
import type { PrivacyFilter } from "../../privacy/filter.js";
import { json, err } from "../format.js";

/**
 * `halex_plan_workout` — UNIQUE outil d'écriture (planification).
 *
 * Documenté comme exception à la règle « lecture seule » : l'agent peut
 * planifier une séance chez les plateformes liées de l'athlète, jamais en
 * dehors. Le résultat ne contient que l'opaque + le récapitulatif.
 *
 * Deux formes :
 *   - TEXTE (pas d'`exercises`) : sport/distance/RPE/durée — Nolio, bloc
 *     texte TrainHeroic, ou Garmin (mode SSO de la fiche : template publié
 *     puis ajouté à l'agenda du compte rattaché). `sportName` requis pour
 *     Nolio (TEXTE **et** STRUCTURÉE).
 *   - STRUCTURÉE (`exercises`) : TrainHeroic, Garmin et Nolio — exercices de
 *     la BIBLIOTHÈQUE (`halex_search_exercises`) avec séries/reps/poids/RPE,
 *     chacun portant sa **référence de source** (`exerciseId` /
 *     `garminExercise` / `nolioExerciseId`), **validée contre le
 *     catalogue/bibliothèque AVANT écriture** (échec = rien d'écrit).
 *
 * Dry-run (`dryRun: true`) : valide la demande et renvoie la preview de ce
 * qui serait créé, SANS rien écrire — symétrique des sources (Nolio :
 * `dry_run` de l'API — le corps est validé sans être créé ; TrainHeroic :
 * validation des unités contre la bibliothèque, sans publication ; Garmin :
 * validation contre le catalogue EMBARQUÉ, preview construite côté HALex,
 * l'API n'a pas de `dry_run` natif).
 */
export function registerPlanTools(server: McpServer, planner: Planner, filter: PrivacyFilter): void {
  server.registerTool(
    "halex_plan_workout",
    {
      title: "Planifier une séance sur les plateformes",
      description:
        "Traduit une demande d'entraînement vers les plateformes de l'athlète " +
        "(Nolio : POST /planned/trainings/ ; TrainHeroic : publication dans le " +
        "calendrier de l'athlète, visible dans son app ; Garmin SSO : template " +
        "d'entraînement publié puis ajouté à l'agenda du compte rattaché ; " +
        "QuickCoach : plan créé ligne par ligne puis **publié au client** — " +
        "sans date, `exercises` uniquement). " +
        "Deux formes : (1) TEXTE — `sportName` (+ distance/durée/RPE/description) : " +
        "« ajoute une sortie de 10 km pour Faucon » ; (2) STRUCTURÉE — `exercises` " +
        "(TrainHeroic, Garmin et Nolio) : exercices de la BIBLIOTHÈQUE avec " +
        "séries/reps/temps/distance/poids par série/RPE, chacun portant sa " +
        "RÉFÉRENCE DE SOURCE (`exerciseId` / `garminExercise` / `nolioExerciseId`) — " +
        "le slot primaire porte `reps` OU `primary` + `primaryUnit` (« sec » / « m » / " +
        "« mi »/…, cf. `units` de `halex_search_exercises`), le slot secondaire `weight` " +
        "(« kg » Garmin, défaut « lb » TrainHeroic). `sportName` requis sur Nolio (TEXTE " +
        "**et** STRUCTURÉE). Chaque exercice est **validé contre le catalogue/bibliothèque " +
        "AVANT écriture** (échec = rien d'écrit). Garmin : portée par le mode SSO de la " +
        "fiche (clé API = lecture seule → refus explicite dans `results[]`) — STRUCTURÉE " +
        "= template de FORCE (sport `strength_training`). " +
        "Workflow attendu : `halex_search_exercises` (avec la `source` correcte) pour « faire " +
        "le lien » nom → référence de source, proposer au coach, soumettre après validation. " +
        "`dryRun: true` valide la demande SANS rien écrire (chaque `results[]` porte " +
        "`dryRun: true`, `preview` et, pour la STRUCTURÉE, `advisories` — Nolio : `dry_run` " +
        "de l'API ; Garmin : preview construite côté HALex, l'API n'a pas de `dry_run` natif). " +
        "Renvoie uniquement le code opaque, le pseudo et le récapitulatif — jamais " +
        "d'identifiant externe.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.enum(["nolio", "trainheroic", "garmin", "quickcoach", "all"]).default("all").describe("Plateforme cible (défaut : toutes les sources liées)"),
        name: z.string().min(1).describe("Titre de la séance, ex. « Sortie 10 km endurance »"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu"),
        sportName: z.string().min(1).optional().describe("Sport du catalogue de la plateforme, ex. « Course » / « Cyclisme » — REQUIS sur Nolio (TEXTE **et** STRUCTURÉE, résolu vers l'id du sport) ; ignoré pour une STRUCTURÉE Garmin (le sport est dérivé du template) ; optionnel pour un bloc texte TrainHeroic"),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("Heure de départ HH:MM"),
        durationMin: z.number().int().min(5).max(720).optional().describe("Durée en minutes"),
        distanceKm: z.number().min(0.1).max(400).optional().describe("Distance en km"),
        rpe: z.number().int().min(0).max(10).optional().describe("RPE cible (0-10)"),
        description: z.string().max(1000).optional().describe("Description libre (visible par l'athlète) — QuickCoach : les **notes globales** du plan (le `workout.updateNotes` de l'app)"),
        exercises: z
          .array(
            z.object({
              exerciseId: z.number().int().optional().describe("Id de la bibliothèque **TrainHeroic** (résultat de `halex_search_exercises`)"),
              garminExercise: z
                .object({ category: z.string().min(1), exerciseName: z.string().min(1) })
                .optional()
                .describe("Référence **Garmin** : les clés `{ category, exerciseName }` du catalogue embarqué (résultat de `halex_search_exercises` source `garmin`)"),
              nolioExerciseId: z.string().optional().describe("Référence **Nolio** : l'id `exf_…` de l'exercice (résultat de `halex_search_exercises` source `nolio`)"),
              quickcoachExerciseId: z.string().optional().describe("Référence **QuickCoach** : l'`_id` Mongo de l'exercice — bibliothèque du coach **ou** catalogue intégré (résultat de `halex_search_exercises` source `quickcoach`) : un id de catalogue est planifiable directement (import silencieux dans la bibliothèque du coach, le flux natif de l'app)"),
              sets: z.number().int().min(1).max(10).optional().describe("Nombre de séries (1-10)"),
              reps: z
                .union([z.number().int().min(0), z.array(z.number().int().min(0)).min(1).max(10)])
                .optional()
                .describe("Répétitions : scalaire (toutes les séries) ou tableau par série, ex. [5, 5, 3]"),
              weight: z
                .union([z.number().min(0), z.array(z.number().min(0)).min(1).max(10)])
                .optional()
                .describe("Charge : scalaire ou par série, ex. [100, 102.5, 105]"),
              weightUnit: z.string().optional().describe("Unité de la charge (« kg » / « lb ») — voir `units` de `halex_search_exercises` ; défaut « lb » (TrainHeroic), « kg » (Garmin — l'API stocke en kilogrammes — et Nolio)"),
              rest: z.number().int().min(0).max(3600).optional().describe("Repos entre les séries, en secondes (porté par Garmin — défaut 90 s — et Nolio ; ignoré par TrainHeroic)"),
              primary: z
                .union([z.number().min(0), z.array(z.number().min(0)).min(1).max(10)])
                .optional()
                .describe(
                  "Valeur du slot PRIMAIRE hors répétitions (temps, distance, …) : scalaire (toutes les séries) ou tableau par série — ex. 45 pour « 45 sec » ; REQUIS avec primaryUnit, EXCLUSIF avec reps (un seul slot primaire)",
                ),
              primaryUnit: z.string().optional().describe("Unité du slot primaire (« sec » / « m » / « mi » / « yd » / « ft » / « in » / « bpm » / « %max » / « RPE ») — voir `units` de `halex_search_exercises` ; REQUIS avec primary"),
              rpe: z.number().int().min(0).max(10).optional().describe("RPE cible de l'exercice (0-10)"),
              instruction: z.string().max(500).optional().describe("Note d'encouragement de l'exercice (visible par l'athlète)"),
              superset: z.string().max(100).optional().describe("Libellé de superset : les exercices qui partagent le libellé forment UN bloc (superset)"),
              blockTitle: z.string().max(100).optional().describe("Titre du bloc (sinon le libellé de superset, sinon le titre bibliothèque)"),
              blockInstruction: z.string().max(500).optional().describe("Instruction du bloc (repos, enchaînement…)"),
            }),
          )
          .min(1)
          .optional()
          .describe("Planification STRUCTURÉE — la référence de source vient de `halex_search_exercises` : `exerciseId` (TrainHeroic) / `garminExercise` (Garmin : category + exerciseName) / `nolioExerciseId` (Nolio : exf_…) / `quickcoachExerciseId` (QuickCoach). À l'absence : planification TEXTE"),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            "Dry-run : valide la planification et renvoie la preview de ce qui serait créé, SANS rien écrire — " +
              "symétrique des trois sources (Nolio : dry_run de l'API — le corps est validé sans être créé ; TrainHeroic : " +
              "les unités sont validées contre la bibliothèque, sans publication ; Garmin : le template FORCE est validé " +
              "contre le catalogue EMBARQUÉ, preview construite côté HALex — l'API n'a pas de dry_run natif). " +
              "`results[].preview` porte le récapitulatif, `results[].advisories` les avertissements de validation (STRUCTURÉE).",
          ),
      },
      // Écriture documentée : modifie l'environnement (séance créée sur la plateforme),
      // mais de façon ADDITIVE (pas de suppression/écrasement) ; pas idempotent
      // (un re-jeu duplique la séance) ; données EXTERNES.
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      // Validation croisée des slots d'exercice (le schéma porte les champs ;
      // les règles EXCLUSION/REQUIS sont ici — message lisible avant Zone 1).
      for (const e of input.exercises ?? []) {
        const refs = (e.exerciseId != null ? 1 : 0) + (e.garminExercise ? 1 : 0) + (e.nolioExerciseId ? 1 : 0) + (e.quickcoachExerciseId ? 1 : 0);
        if (refs === 0) {
          return err("Chaque exercice STRUCTURÉ doit porter sa référence de source : `exerciseId` (TrainHeroic) OU `garminExercise` (Garmin) OU `nolioExerciseId` (Nolio) OU `quickcoachExerciseId` (QuickCoach) — cf. halex_search_exercises.");
        }
        if (refs > 1) {
          return err("Chaque exercice STRUCTURÉ porte UNE SEULE référence de source (`exerciseId` OU `garminExercise` OU `nolioExerciseId` OU `quickcoachExerciseId`) — pas de mélange (cf. halex_search_exercises).");
        }
        if (e.reps != null && e.primary != null) {
          return err("reps et primary sont mutuellement exclusifs (un seul slot primaire) — pour du temps/distance, n'envoyez que primary + primaryUnit.");
        }
        if (e.primary != null && !(e.primaryUnit ?? "").trim()) {
          return err("primaryUnit est requis avec primary (l'unité du slot primaire — ex. « sec », « m », « mi » ; cf. `units` de halex_search_exercises).");
        }
      }
      const out = await planner.plan(input.athleteId, input.source, {
        name: input.name,
        date: input.date,
        time: input.time,
        sportName: input.sportName,
        durationMin: input.durationMin,
        distanceKm: input.distanceKm,
        rpe: input.rpe,
        description: input.description,
        exercises: input.exercises,
        dryRun: input.dryRun,
      });
      if (out.note) return err(out.note);
      const allOk = out.results.length > 0 && out.results.every((r) => r.ok);
      return json({
        athleteId: out.athleteId,
        alias: out.alias,
        results: out.results,
        note: allOk
          ? undefined
          : "Certaines sources n'ont pas pu recevoir la planification (détail dans `results`).",
      });
    },
  );

  server.registerTool(
    "halex_list_plans",
    {
      title: "Lister les plans d'un athlète (QuickCoach)",
      description:
        "Liste les plans du client QuickCoach lié à l'athlète, avec leur statut " +
        "(Brouillon / À venir / Sauté / Terminé). Sert à CHOOSEIR un plan à " +
        "supprimer via `halex_delete_plan`. Lecture : ne retourne que l'opaque, " +
        "le pseudo, le titre, le statut — jamais d'identifiant externe. Source " +
        "« quickcoach » uniquement (les autres sources n'ont pas de « plans »).",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.enum(["quickcoach"]).default("quickcoach").describe("Source des plans (QuickCoach uniquement)"),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      const res = await filter.listPlans(input.athleteId, input.source);
      if (!res.ok || !res.data) return err(res.note ?? "Erreur du pare-feu.");
      return json(res.data);
    },
  );

  server.registerTool(
    "halex_delete_plan",
    {
      title: "Supprimer un plan (QuickCoach) — DESTRUCTIVE",
      description:
        "SUPPRIME un plan du client QuickCoach lié à l'athlète. ÉCRITURE " +
        "**DESTRUCTIVE** (3ᵉ écriture documentée du MCP, avec `halex_plan_workout` " +
        "et `halex_platform_call`) — irréversible : le plan est supprimé **chez " +
        "le client**. Le `title` doit correspondre **EXACTEMENT** à **UN SEUL** " +
        "plan du listing (`halex_list_plans`) — sinon **RIEN** n'est supprimé " +
        "(zéro faute de frappe, zéro mauvais plan). Renvoie l'opaque + le récap — " +
        "jamais d'identifiant externe. Source « quickcoach » uniquement.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.enum(["quickcoach"]).default("quickcoach").describe("Source des plans (QuickCoach uniquement)"),
        title: z.string().min(1).describe("Le TITRE EXACT du plan à supprimer (le listing de halex_list_plans) — un seul match exact, sinon rien n'est supprimé"),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      const listed = await filter.listPlans(input.athleteId, input.source);
      if (!listed.ok || !listed.data) return err(listed.note ?? "Erreur du pare-feu.");
      const matches = listed.data.plans.filter((p) => p.title === input.title);
      if (matches.length !== 1) {
        return err(
          `Le titre « ${input.title} » ne correspond pas à un seul plan (trouvé : ${matches.length}) — rien n'est supprimé. Utilisez halex_list_plans pour le titre exact.`,
        );
      }
      const out = await planner.deletePlan(input.athleteId, input.source, matches[0]!.planId);
      if (!out.ok) return err(out.message);
      return json({ athleteId: out.athleteId, alias: out.alias, ok: true, title: input.title, message: out.message });
    },
  );
}

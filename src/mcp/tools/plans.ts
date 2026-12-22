import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Planner } from "../../planner.js";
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
 *     Nolio.
 *   - STRUCTURÉE (`exercises`) : TrainHeroic uniquement — exercices de la
 *     BIBLIOTHÈQUE (`halex_search_exercises`) avec séries/reps/poids/RPE/
 *     supersets, publiée dans le calendrier de l'athlète. Refusée sur
 *     Nolio et Garmin.
 *
 * Dry-run (`dryRun: true`) : valide la demande et renvoie la preview de ce
 * qui serait créé, SANS rien écrire — symétrique des sources (Nolio :
 * `dry_run` de l'API ; TrainHeroic : validation des unités contre la
 * bibliothèque, sans publication ; Garmin : preview construite côté HALex,
 * l'API n'a pas de `dry_run` natif).
 */
export function registerPlanTools(server: McpServer, planner: Planner): void {
  server.registerTool(
    "halex_plan_workout",
    {
      title: "Planifier une séance sur les plateformes",
      description:
        "Traduit une demande d'entraînement vers les plateformes de l'athlète " +
        "(Nolio : POST /planned/trainings/ ; TrainHeroic : publication dans le " +
        "calendrier de l'athlète, visible dans son app ; Garmin SSO : template " +
        "d'entraînement publié puis ajouté à l'agenda du compte rattaché). " +
        "Deux formes : (1) TEXTE — `sportName` (+ distance/durée/RPE/description) : " +
        "« ajoute une sortie de 10 km pour Faucon » ; (2) STRUCTURÉE — `exercises` " +
        "(TrainHeroic uniquement) : exercices de la BIBLIOTHÈQUE avec séries/reps/" +
        "temps/distance/poids par série/RPE/supersets — le slot primaire porte " +
        "`reps` OU `primary` + `primaryUnit` (« sec » / « m » / « mi »/…, cf. " +
        "`units` de `halex_search_exercises`), le slot secondaire `weight` " +
        "(refusée sur Garmin et Nolio). Garmin : " +
        "portée par le mode SSO de la fiche (clé API = lecture seule → refus " +
        "explicite dans `results[]`). " +
        "Workflow attendu : `halex_search_exercises` " +
        "pour « faire le lien » nom → exerciseId, proposer au coach, soumettre après " +
        "validation. `dryRun: true` valide la demande SANS rien écrire (chaque `results[]` " +
        "porte `dryRun: true`, `preview` et, pour le structuré TrainHeroic, `advisories` — " +
        "Garmin : preview construite côté HALex, l'API n'a pas de `dry_run` natif). " +
        "Renvoie uniquement le code opaque, le pseudo et le récapitulatif — jamais " +
        "d'identifiant externe.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.enum(["nolio", "trainheroic", "garmin", "all"]).default("all").describe("Plateforme cible (défaut : toutes les sources liées)"),
        name: z.string().min(1).describe("Titre de la séance, ex. « Sortie 10 km endurance »"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu"),
        sportName: z.string().min(1).optional().describe("Sport du catalogue de la plateforme, ex. « Course » / « Cyclisme » — REQUIS pour la planification TEXTE sur Nolio ; ignoré pour une planification STRUCTURÉE (`exercises`), et optionnel pour un bloc texte TrainHeroic"),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("Heure de départ HH:MM"),
        durationMin: z.number().int().min(5).max(720).optional().describe("Durée en minutes"),
        distanceKm: z.number().min(0.1).max(400).optional().describe("Distance en km"),
        rpe: z.number().int().min(0).max(10).optional().describe("RPE cible (0-10)"),
        description: z.string().max(1000).optional().describe("Description libre (visible par l'athlète)"),
        exercises: z
          .array(
            z.object({
              exerciseId: z.number().int().describe("Id de la bibliothèque (résultat de `halex_search_exercises`)"),
              sets: z.number().int().min(1).max(10).optional().describe("Nombre de séries (1-10)"),
              reps: z
                .union([z.number().int().min(0), z.array(z.number().int().min(0)).min(1).max(10)])
                .optional()
                .describe("Répétitions : scalaire (toutes les séries) ou tableau par série, ex. [5, 5, 3]"),
              weight: z
                .union([z.number().min(0), z.array(z.number().min(0)).min(1).max(10)])
                .optional()
                .describe("Charge : scalaire ou par série, ex. [100, 102.5, 105]"),
              weightUnit: z.string().optional().describe("Unité de la charge (« kg » / « lb ») — voir `units` de `halex_search_exercises` ; défaut « lb »"),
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
          .describe("Planification STRUCTURÉE (bibliothèque TrainHeroic uniquement) — à l'absence : planification TEXTE. Les `exerciseId` viennent de `halex_search_exercises`"),
        dryRun: z
          .boolean()
          .optional()
          .describe(
            "Dry-run : valide la planification et renvoie la preview de ce qui serait créé, SANS rien écrire " +
              "(Nolio : dry_run de l'API — le corps est validé sans être créé ; TrainHeroic : les unités sont validées " +
              "contre la bibliothèque, sans publication). Symétrique des deux sources ; `results[].preview` porte le " +
              "récapitulatif, `results[].advisories` les avertissements de validation (TrainHeroic structuré).",
          ),
      },
    },
    async (input) => {
      // Validation croisée des slots d'exercice (le schéma porte les champs ;
      // les règles EXCLUSION/REQUIS sont ici — message lisible avant Zone 1).
      for (const e of input.exercises ?? []) {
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
}

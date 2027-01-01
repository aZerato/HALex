import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Planner } from "../../planner.js";
import { json, err } from "../format.js";

/**
 * `halex_search_exercises` — la BIBLIOTHÈQUE d'exercices de la source demandée
 * (TrainHeroic par défaut, Garmin, Nolio) — lecture.
 *
 * Sert la planification STRUCTURÉE : l'agent « fait le lien » nom (et groupe
 * musculaire pour Garmin) → **référence de la source** (`exerciseId` TH /
 * `garminExercise` Garmin / `nolioExerciseId` Nolio), fait sa proposition au
 * coach, et soumet via `halex_plan_workout` (`exercises`) après validation.
 * Jamais de PII : références + titres (+ muscles/vidéo selon la source).
 */
export function registerLibraryTools(server: McpServer, planner: Planner): void {
  server.registerTool(
    "halex_search_exercises",
    {
      title: "Rechercher dans la bibliothèque d'exercices de la source",
      description:
        "Recherche floue dans la BIBLIOTHÈQUE d'exercices de la SOURCE demandée " +
        "(`source`, défaut « trainheroic ») pour « faire le lien » nom → RÉFÉRENCE DE " +
        "LA SOURCE avant une planification STRUCTURÉE (`halex_plan_workout` avec " +
        "`exercises`) : l'agent liste, propose au coach, qui valide, puis l'agent " +
        "soumet. « trainheroic » : la bibliothèque du compte (celle du coach, y " +
        "compris les exercices qu'il y a ajoutés) → `exerciseId` + `title` + `units` " +
        "(unités POSITIONNELLES [slot primaire, slot secondaire] — ex. [\"reps\", \"lb\"], " +
        "[\"sec\", null] — à indiquer via `primaryUnit` (slot 1) et `weightUnit` (slot 2)) " +
        "+ `hasVideo` (vidéo de démo) ; tri « version avec vidéo d'abord ». " +
        "« garmin » : le catalogue EMBARQUÉ (statique, zéro réseau) → " +
        "`garminExercise: { category, exerciseName }` + `muscles` (libellés FR) + " +
        "`isBodyWeight` ; recherche par nom ET groupe musculaire (« quadriceps », " +
        "« pectoraux »). « nolio » : le catalogue `GET /library/exercises/` du " +
        "compte → `nolioExerciseId` (`exf_…`) ; recherche par nom uniquement. " +
        "Jamais d'identifiant externe ni de nom réel.",
      inputSchema: {
        athleteId: z.string().min(1).describe("Identifiant opaque, ex. ATH-042"),
        source: z
          .enum(["trainheroic", "garmin", "nolio", "quickcoach"])
          .default("trainheroic")
          .describe(
            "Source de la bibliothèque : « trainheroic » (défaut — la bibliothèque du compte, y compris les exercices du coach), " +
              "« garmin » (catalogue embarqué : nom / catégorie / groupe musculaire → { category, exerciseName }), " +
              "« nolio » (catalogue `GET /library/exercises/` → `exf_…`) " +
              "ou « quickcoach » (bibliothèque du coach **et** catalogue intégré → `quickcoachExerciseId`, l'`_id` Mongo de l'exercice — " +
              "les variantes du catalogue sont planifiables directement : `halex_plan_workout` les importe silencieusement dans la bibliothèque du coach).",
          ),
        query: z
          .string()
          .min(1)
          .describe("Nom (partiel) de l'exercice, ex. « deadlift » ou « squat » — pour Garmin, aussi le groupe musculaire (« quadriceps », « pectoraux »)"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Nombre maximal de résultats"),
      },
      // Lecture seule, mais sur des données EXTERNES (bibliothèque/catalogue de la source).
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      const out = await planner.searchLibrary(input.athleteId, input.source, input.query, input.limit);
      if (out.note) return err(out.note);
      return json({ athleteId: out.athleteId, alias: out.alias, matches: out.matches });
    },
  );
}

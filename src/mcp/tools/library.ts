import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Planner } from "../../planner.js";
import { json, err } from "../format.js";

/**
 * `halex_search_exercises` — la BIBLIOTHÈQUE d'exercices TrainHeroic (lecture).
 *
 * Sert la planification STRUCTURÉE : l'agent « fait le lien » nom →
 * `exerciseId` (la liste reflète les exercices ajoutés par le coach),
 * fait sa proposition au coach, et soumet via `halex_plan_workout`
 * (`exercises`) après validation. Jamais de PII : ids + titres + unités.
 */
export function registerLibraryTools(server: McpServer, planner: Planner): void {
  server.registerTool(
    "halex_search_exercises",
    {
      title: "Rechercher dans la bibliothèque d'exercices TrainHeroic",
      description:
        "Recherche floue dans la BIBLIOTHÈQUE d'exercices du compte TrainHeroic lié à " +
        "l'athlète — celle du coach, donc Y COMPRIS les exercices qu'il y a ajoutés " +
        "(la liste reflète l'état actuel). À utiliser AVANT `halex_plan_workout` avec " +
        "`exercises` : « fait le lien » nom → exerciseId ; l'agent fait sa proposition " +
        "au coach, qui valide, puis l'agent soumet. " +
        "Renvoie `exerciseId` + `title` + `units` (unités suivies, POSITIONNELLES " +
        "[slot primaire, slot secondaire] — ex. [\"reps\", \"lb\"], [\"sec\", null] — " +
        "à indiquer via `primaryUnit` (slot 1) et `weightUnit` (slot 2) de la planification) " +
        "+ `hasVideo` (true si l'exercice porte une vidéo de démonstration). Les résultats " +
        "sont classés « version avec vidéo d'abord » : un même exercice présent en standard " +
        "(vidéo) ET en custom (pas de vidéo) est proposé dans sa version avec vidéo en premier. " +
        "Jamais d'identifiant externe ni de nom réel.",
      inputSchema: {
        athleteId: z.string().min(1).describe("Identifiant opaque, ex. ATH-042"),
        query: z.string().min(1).describe("Nom (partiel) de l'exercice, ex. « deadlift » ou « squat »"),
        limit: z
          .number()
          .int()
          .min(1)
          .max(25)
          .default(10)
          .describe("Nombre maximal de résultats"),
      },
    },
    async (input) => {
      const out = await planner.searchLibrary(input.athleteId, input.query, input.limit);
      if (out.note) return err(out.note);
      return json({ athleteId: out.athleteId, alias: out.alias, matches: out.matches });
    },
  );
}

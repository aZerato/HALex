import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PrivacyFilter } from "../../privacy/filter.js";
import { json, err } from "../format.js";

/** `halex_get_workouts` — séances par athlète et par source (filtrées). */
export function registerWorkoutTools(server: McpServer, filter: PrivacyFilter): void {
  server.registerTool(
    "halex_get_workouts",
    {
      title: "Séances d'un athlète (par source, lecture en direct)",
      description:
        "Récupère les séances d'un athlète sur une plage de dates, LUES EN DIRECT de la plateforme " +
        "(source unique pour les deux sources ; `planned` dérivée de la date : `date >= aujourd'hui`, jamais `true` pour une séance **réalisée**). " +
        "Jamais d'identifiant externe ni de donnée non autorisée par la politique de confidentialité.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.string().default("all").describe("nolio | trainheroic | garmin | quickcoach | all (défaut all)"),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu"),
        endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu"),
        summaryOnly: z.boolean().default(true).describe("omet le détail série par série (économie de contexte)"),
      },
      // Lecture seule, mais sur des données EXTERNES live (API des plateformes).
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (input) => {
      const res = await filter.getWorkouts({
        opaqueCode: input.athleteId,
        source: input.source,
        startDate: input.startDate,
        endDate: input.endDate,
        summaryOnly: input.summaryOnly,
      });
      if (!res.ok || !res.data) return err(res.note ?? "Erreur du pare-feu.");
      return json({ athleteId: input.athleteId, source: input.source, workouts: res.data.workouts });
    },
  );
}

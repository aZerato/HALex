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
 */
export function registerPlanTools(server: McpServer, planner: Planner): void {
  server.registerTool(
    "halex_plan_workout",
    {
      title: "Planifier une séance sur les plateformes",
      description:
        "Traduit une demande d'entraînement vers les plateformes de l'athlète " +
        "(Nolio : écriture réelle ; TrainHeroic : refus explicite, API en lecture seule). " +
        "Exemple : « ajoute une sortie de 10 km pour Faucon » → planifie sur la source liée. " +
        "Renvoie uniquement le code opaque, le pseudo et le récapitulatif — jamais d'identifiant externe.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.enum(["nolio", "trainheroic", "all"]).default("all").describe("Plateforme cible (défaut : toutes les sources liées)"),
        name: z.string().min(1).describe("Titre de la séance, ex. « Sortie 10 km endurance »"),
        date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu"),
        sportName: z.string().min(1).describe("Sport au sens de la plateforme, ex. « Course » / « Cyclisme »"),
        time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional().describe("Heure de départ HH:MM"),
        durationMin: z.number().int().min(5).max(720).optional().describe("Durée en minutes"),
        distanceKm: z.number().min(0.1).max(400).optional().describe("Distance en km"),
        rpe: z.number().int().min(0).max(10).optional().describe("RPE cible (0-10)"),
        description: z.string().max(1000).optional().describe("Description libre (visible par l'athlète)"),
      },
    },
    async (input) => {
      const out = await planner.plan(input.athleteId, input.source, {
        name: input.name,
        date: input.date,
        time: input.time,
        sportName: input.sportName,
        durationMin: input.durationMin,
        distanceKm: input.distanceKm,
        rpe: input.rpe,
        description: input.description,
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

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PrivacyFilter } from "../../privacy/filter.js";
import { json, err } from "../format.js";

/**
 * `halex_get_metrics` + `halex_get_privacy_manifest`.
 * Métriques / readiness filtrées selon la politique active : seul un champ
 * explicitement autorisé franchit ; si rien n'est autorisé, liste vide + note.
 */
export function registerMetricTools(server: McpServer, filter: PrivacyFilter): void {
  server.registerTool(
    "halex_get_metrics",
    {
      title: "Métriques / readiness d'un athlète",
      description:
        "Récupère les métriques quotidiennes / readiness d'un athlète par source sur une période. " +
        "Ne retourne que les champs autorisés par la politique de confidentialité.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
        source: z.string().default("all").describe("nolio | trainheroic | garmin | quickcoach | all (défaut all)"),
        days: z.number().int().min(1).max(90).default(14).describe("Fenêtre glissante en jours (1-90)"),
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
      const res = await filter.getMetrics({ opaqueCode: input.athleteId, source: input.source, days: input.days });
      if (!res.ok || !res.data) return err(res.note ?? "Erreur du pare-feu.");
      return json({ athleteId: input.athleteId, source: input.source, metrics: res.data.metrics, maskedNote: res.data.maskedNote });
    },
  );

  server.registerTool(
    "halex_get_privacy_manifest",
    {
      title: "Manifeste de confidentialité d'un athlète",
      description:
        "Indique quels champs sont actuellement autorisés ou masqués pour un athlète donné, " +
        "afin d'éviter de redemander des données volontairement bloquées par le coach.",
      inputSchema: {
        athleteId: z.string().describe("Identifiant opaque, ex. ATH-042"),
      },
      // Lecture seule sur un jeu de données fermé (politiques du registre local du coach).
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (input) => {
      const res = filter.getPrivacyManifest(input.athleteId);
      if (!res.ok || !res.data) return err(res.note ?? "Erreur du pare-feu.");
      return json(res.data);
    },
  );
}

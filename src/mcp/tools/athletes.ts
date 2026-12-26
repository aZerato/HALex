import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PrivacyFilter } from "../../privacy/filter.js";
import { json } from "../format.js";

/** `halex_list_athletes` — athlètes pseudonymisés + sources liées. */
export function registerAthleteTools(server: McpServer, filter: PrivacyFilter): void {
  server.registerTool(
    "halex_list_athletes",
    {
      title: "Liste des athlètes pseudonymisés",
      description:
        "Liste les athlètes suivis sous leur identifiant opaque (ATH-XXX), leur pseudo, et les plateformes reliées.",
      inputSchema: {},
      // Lecture seule sur un jeu de données fermé (registre local du coach, aucune
      // requête réseau) — répétition sans effet, pas de monde ouvert.
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      const athletes = filter.listAthletes();
      return json(athletes);
    },
  );
}

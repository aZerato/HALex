import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PrivacyFilter } from "../privacy/filter.js";
import { registerAthleteTools } from "./tools/athletes.js";
import { registerWorkoutTools } from "./tools/workouts.js";
import { registerMetricTools } from "./tools/metrics.js";

/**
 * Définition des outils MCP — ZONE 2, lecture seule.
 *
 * Chaque outil ne consomme que `PrivacyFilter` (jamais la base brute) :
 * la frontière de confidentialité est structurellement incontournable.
 */
export function createHalexMcpServer(filter: PrivacyFilter): McpServer {
  const server = new McpServer({ name: "halex", version: "3.0.0" });
  registerAthleteTools(server, filter);
  registerWorkoutTools(server, filter);
  registerMetricTools(server, filter);
  return server;
}

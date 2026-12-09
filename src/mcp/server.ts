import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Planner } from "../planner.js";
import type { PrivacyFilter } from "../privacy/filter.js";
import { registerAthleteTools } from "./tools/athletes.js";
import { registerWorkoutTools } from "./tools/workouts.js";
import { registerMetricTools } from "./tools/metrics.js";
import { registerPlanTools } from "./tools/plans.js";

/**
 * Définition des outils MCP — ZONE 2.
 *
 * Chaque outil ne consomme que `PrivacyFilter` (lecture) ou `Planner`
 * (planification, seule écriture documentée) : la frontière de
 * confidentialité est structurellement incontournable.
 */
export function createHalexMcpServer(filter: PrivacyFilter, planner: Planner): McpServer {
  const server = new McpServer({ name: "halex", version: "3.0.0" });
  registerAthleteTools(server, filter);
  registerWorkoutTools(server, filter);
  registerMetricTools(server, filter);
  registerPlanTools(server, planner);
  return server;
}

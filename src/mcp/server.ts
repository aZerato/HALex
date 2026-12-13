import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Planner } from "../planner.js";
import type { PrivacyFilter } from "../privacy/filter.js";
import type { PassthroughGateway } from "../passthrough.js";
import { registerAthleteTools } from "./tools/athletes.js";
import { registerWorkoutTools } from "./tools/workouts.js";
import { registerMetricTools } from "./tools/metrics.js";
import { registerPlanTools } from "./tools/plans.js";
import { registerLibraryTools } from "./tools/library.js";
import { registerPlatformTools } from "./tools/platform.js";

/**
 * Définition des outils MCP — ZONE 2.
 *
 * Chaque outil ne consomme que `PrivacyFilter` (lecture), `Planner`
 * (planification ciblée) ou `PassthroughGateway` (passthrough natif,
 * écriture documentée) : la frontière de confidentialité est
 * structurellement incontournable — aucune porte de contournement.
 */
export function createHalexMcpServer(filter: PrivacyFilter, planner: Planner, gateway: PassthroughGateway): McpServer {
  const server = new McpServer({ name: "halex", version: "3.0.0" });
  registerAthleteTools(server, filter);
  registerWorkoutTools(server, filter);
  registerMetricTools(server, filter);
  registerPlanTools(server, planner);
  registerLibraryTools(server, planner);
  registerPlatformTools(server, gateway);
  return server;
}

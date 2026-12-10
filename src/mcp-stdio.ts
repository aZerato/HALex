import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, selectDbPath } from "./config.js";
import { openDb } from "./db/client.js";
import { PolicyService } from "./privacy/policy-service.js";
import { PrivacyFilter } from "./privacy/filter.js";
import { createHalexMcpServer } from "./mcp/server.js";
import { Planner } from "./planner.js";
import { PassthroughGateway } from "./passthrough.js";

/**
 * Point d'entrée dédié MCP STDIO (lancement local par Claude Desktop /
 * Hermes Agent / OpenCode).
 *
 * Hygiène STDIO : `stdout` est STRICTEMENT réservé aux frames JSON-RPC.
 * Aucun log sur stdout — `console.error` (stderr) uniquement.
 */

async function main(): Promise<void> {
  const config = loadConfig();
  // MÊME sélecteur que l'app web : au moins une clé brouillon ON ⇒ instance
  // brouillon dédiée — l'agent lit (et planifie) ce que la session a
  // synchronisé, jamais l'instance réelle.
  const db = openDb(selectDbPath(config));
  const policy = new PolicyService(db);
  policy.seedGlobalDefaults();
  const filter = new PrivacyFilter(db, policy);
  const planner = new Planner(db, config.masterKey);
  const gateway = new PassthroughGateway(db, config.masterKey, policy);
  const server = createHalexMcpServer(filter, planner, gateway);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[halex] Serveur MCP prêt sur STDIO (lecture + planification + passthrough natif).");
}

main().catch((e) => {
  console.error("[halex] Erreur fatale :", e);
  process.exitCode = 1;
});

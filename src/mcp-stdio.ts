import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig } from "./config.js";
import { openDb } from "./db/client.js";
import { PolicyService } from "./privacy/policy-service.js";
import { PrivacyFilter } from "./privacy/filter.js";
import { createHalexMcpServer } from "./mcp/server.js";

/**
 * Point d'entrée dédié MCP STDIO (lancement local par Claude Desktop /
 * Hermes Agent / OpenCode).
 *
 * Hygiène STDIO : `stdout` est STRICTEMENT réservé aux frames JSON-RPC.
 * Aucun log sur stdout — `console.error` (stderr) uniquement.
 */

async function main(): Promise<void> {
  const config = loadConfig();
  const db = openDb(config.dbPath);
  const policy = new PolicyService(db);
  policy.seedGlobalDefaults();
  const filter = new PrivacyFilter(db, policy);
  const server = createHalexMcpServer(filter);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[halex] Serveur MCP prêt sur STDIO (outils de lecture seule).");
}

main().catch((e) => {
  console.error("[halex] Erreur fatale :", e);
  process.exitCode = 1;
});

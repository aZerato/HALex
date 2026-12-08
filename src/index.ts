import { loadConfig } from "./config.js";
import { createApp } from "./app.js";

/**
 * Point d'entrée principal : App Web/API Coach (Zone 1) + MCP HTTP optionnel.
 *
 * Le MCP STDIO vit dans `src/mcp-stdio.ts` (sortie stdout strictement JSON-RPC).
 * Ce processus est un serveur HTTP local — les logs (console) y sont autorisés.
 */

async function main(): Promise<void> {
  const config = loadConfig();
  const { app } = await createApp(config);

  const address = await app.listen({ host: config.host, port: config.port });
  console.error(`[halex] UI Coach : http://${config.host}:${config.port}`);
  if (config.mcpHttpEnabled) {
    console.error(`[halex] MCP Streamable HTTP : http://${config.host}:${config.port}/mcp`);
  } else {
    console.error("[halex] MCP HTTP désactivé — utilisez le STDIO (npm run mcp) ou activez HALEX_MCP_HTTP_ENABLED=true.");
  }
  console.error(`[halex] adresse effective : ${address}`);
}

main().catch((e) => {
  console.error("[halex] Erreur fatale :", e);
  process.exitCode = 1;
});

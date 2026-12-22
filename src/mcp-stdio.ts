import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, selectDbPath } from "./config.js";
import { openDb } from "./db/client.js";
import { bootstrapIfFresh } from "./db/migrate.js";
import { CoachService, type CoachRow } from "./coaches.js";
import { PrivacyFilter } from "./privacy/filter.js";
import { createHalexMcpServer } from "./mcp/server.js";
import { Planner } from "./planner.js";
import { PassthroughGateway } from "./passthrough.js";
import { HistoryReader } from "./history.js";

/**
 * Point d'entrée dédié MCP STDIO (lancement local par Claude Desktop /
 * Hermes Agent / OpenCode).
 *
 * Hygiène STDIO : `stdout` est STRICTEMENT réservé aux frames JSON-RPC.
 * Aucun log sur stdout — `console.error` (stderr) uniquement.
 *
 * MULTI-COACH : le processus STDIO REPRÉSENTE UN COACH, sélectionné par
 * `HALEX_MCP_COACH` (username) :
 *  - présente ⇒ ce coach (refus s'il est introuvable/désactivé) ;
 *  - absente + exactement 1 coach actif ⇒ sélection implicite ;
 *  - absente + plusieurs coachs ⇒ REFUS de démarrage (message clair).
 * Le pare-feu/planification/passthrough sont construits SCOPÉS à ce
 * `coach_id` : l'agent ne voit que les ATH-XXX DE CE COACH.
 */

async function main(): Promise<void> {
  const config = loadConfig();
  // MÊME sélecteur que l'app web : au moins une clé brouillon ON ⇒ instance
  // brouillon dédiée — l'agent lit (et planifie) EN DIRECT de la plateforme
  // brouillon, jamais l'instance réelle.
  const db = openDb(selectDbPath(config));
  // Bootstrap (IDEMPOTENT) — MÊME garde que l'app web : au 1er lancement,
  // `HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` sont requis.
  bootstrapIfFresh(db.raw, {
    adminUser: config.bootstrap?.adminUser,
    adminPass: config.bootstrap?.adminPass,
  });
  const coaches = new CoachService(db, config.masterKey);

  // Sélection du coach représenté par ce processus.
  let coach: CoachRow | undefined;
  if (config.mcpStdioCoach) {
    coach = coaches.lookupByUsername(config.mcpStdioCoach);
    if (!coach || coach.is_active !== 1) {
      console.error(`[halex] HALEX_MCP_COACH « ${config.mcpStdioCoach} » : coach introuvable ou désactivé.`);
      process.exitCode = 1;
      return;
    }
  } else {
    const actives = coaches.listActiveCoaches();
    const only = actives[0];
    if (actives.length === 1 && only) {
      coach = only;
    } else {
      console.error(
        `[halex] HALEX_MCP_COACH absente et ${actives.length} coachs actifs : ` +
          "posez HALEX_MCP_COACH=<username> pour désigner le coach que ce processus STDIO représente.",
      );
      process.exitCode = 1;
      return;
    }
  }

  const filter = new PrivacyFilter(db, config.masterKey, coach.id);
  const planner = new Planner(db, config.masterKey, coach.id);
  const gateway = new PassthroughGateway(db, config.masterKey, coach.id);
  const history = new HistoryReader(db, config.masterKey, coach.id);
  const server = createHalexMcpServer(filter, planner, gateway, history);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[halex] Serveur MCP prêt sur STDIO — coach « ${coach.username} » (lecture + planification + passthrough natif).`);
}

main().catch((e) => {
  console.error("[halex] Erreur fatale :", e);
  process.exitCode = 1;
});

import { loadConfig, type Config } from "./config.js";

let cached: Config | null = null;

/**
 * Chargement paresseux du config : les modules (connecteurs, serveur)
 * peuvent interroger l'environnement sans avoir à recevoir le config en paramètre.
 */
export function getConfig(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

/** Le mode brouillon (fixtures déterministes, zéro réseau) est-il actif ? */
export function isMockMode(): boolean {
  return getConfig().mockConnectors;
}

/** Réinitialise le cache (tests). */
export function _resetConfigForTests(): void {
  cached = null;
}

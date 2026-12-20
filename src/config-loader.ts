import { loadConfig, type Config } from "./config.js";
import type { SourceId } from "./connectors/contract.js";

let cached: Config | null = null;

/**
 * Chargement paresseux du config : les modules (connecteurs, serveur)
 * peuvent interroger l'environnement sans avoir à recevoir le config en paramètre.
 */
export function getConfig(): Config {
  if (!cached) cached = loadConfig();
  return cached;
}

/**
 * Le brouillon est-il actif pour LA SOURCE donnée (clé d'activation
 * indépendante par connecteur) ? C'est ce que lisent les connecteurs.
 */
export function isMockSource(source: SourceId): boolean {
  const c = getConfig();
  return c.mock?.[source] ?? false;
}

/** Réinitialise le cache (tests). */
export function _resetConfigForTests(): void {
  cached = null;
}

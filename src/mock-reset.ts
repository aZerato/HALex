import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { loadConfig } from "./config.js";

/**
 * Ré-initialisation de l'instance brouillon (sandbox) : supprime le fichier
 * `HALEX_MOCK_DB_PATH` (+ WAL/SHM). La prochaine ouverture re-sème les
 * fixtures déterministes (état mémoire) et la base repart de zéro —
 * c'est LA commande de « remise à zéro » du brouillon.
 *
 * L'instance RÉELLE n'est JAMAIS touchée.
 *
 * Usage : `npm run mock:reset`.
 */
export function resetMockDb(p: string): "removed" | "absent" | "locked" {
  const target = path.resolve(p);
  const files = [target, `${target}-wal`, `${target}-shm`];
  const existing = files.filter((f) => fs.existsSync(f));
  if (existing.length === 0) return "absent";
  try {
    for (const f of existing) fs.rmSync(f, { force: true });
    return "removed";
  } catch {
    // Fichier verrouillé : l'app est probablement en cours d'utilisation
    // sur cette base (Windows : le handle empêche la suppression).
    return "locked";
  }
}

function main(): void {
  const config = loadConfig();
  const status = resetMockDb(config.mockDbPath);
  const label = `[halex] instance brouillon ${config.mockDbPath} :`;
  if (status === "removed") {
    console.log(`${label} base supprimée — au prochain démarrage : base vide + fixtures re-semés (état mémoire).`);
  } else if (status === "absent") {
    console.log(`${label} déjà vide (fichier absent).`);
  } else {
    console.log(`${label} verrouillée — l'app utilise probablement cette base : arrêtez l'app puis relancez la commande.`);
  }
}

// Entrée CLI uniquement : pas d'effet de bord à l'import (tests).
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main();
}

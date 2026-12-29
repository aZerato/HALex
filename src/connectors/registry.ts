import type { PlatformConnector, SourceId } from "./contract.js";
import { garminConnector } from "./garmin/connector.js";
import { nolioConnector } from "./nolio/connector.js";
import { quickcoachConnector } from "./quickcoach/connector.js";
import { trainHeroicConnector } from "./trainheroic/connector.js";

/**
 * Registre extensible des connecteurs disponibles.
 * Ajouter une source = créer `src/connectors/<source>/connector.ts`
 * et l'enregistrer ici (aucun autre point d'entrée à modifier).
 */
class ConnectorRegistry {
  private readonly connectors = new Map<SourceId, PlatformConnector>([
    ["garmin", garminConnector],
    ["nolio", nolioConnector],
    ["quickcoach", quickcoachConnector],
    ["trainheroic", trainHeroicConnector],
  ]);

  list(): PlatformConnector[] {
    return [...this.connectors.values()];
  }

  get(id: SourceId): PlatformConnector {
    const c = this.connectors.get(id);
    if (!c) throw new Error(`Connecteur inconnu : ${id}`);
    return c;
  }

  isKnown(id: string): id is SourceId {
    return this.connectors.has(id as SourceId);
  }
}

export const registry = new ConnectorRegistry();

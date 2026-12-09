import type { PolicyService } from "./policy-service.js";

/**
 * Épureur de réponses brutes du passthrough natif (`src/privacy/scrub.ts`).
 *
 * CHAQUE réponse brute d'une plateforme (Zone 1) retournée par le
 * passthrough `halex_platform_call` DOIT passer par ce module avant de
 * franchir la Zone 2 (MCP). JSON récursif pur, l'entrée n'est jamais
 * mutée :
 *  - les clés `hard_blocked` sont masquées systématiquement (PII, GPS,
 *    tokens) — non négociable, quel que soit le contexte ;
 *  - les références d'athlètes (ids opaques plateforme, ex. `usr_…` Nolio)
 *    deviennent `ATH-XXX` + pseudo si le compte est lié, sinon un
 *    placeholder neutre — un identifiant externe ne franchit jamais,
 *    y compris celui du compte propre du coach ;
 *  - les valeurs de métriques suivent la politique effective par champ
 *    (surcharge athlète → global) : un item `sensitive_hidden_by_default`
 *    ne franchit qu'une fois démasqué (masquage par défaut).
 */

/** Clés masquées SANS CONDITION (hard_blocked structurel). */
const HARD_BLOCKED_KEYS = new Set([
  // Identité
  "email",
  "email_address",
  "first_name",
  "last_name",
  "full_name",
  "middle_name",
  "username",
  "date_of_birth",
  "birth_date",
  "dob",
  "address",
  "address_line1",
  "address_line2",
  "postal_code",
  "postcode",
  "zip_code",
  "street",
  "phone",
  "phone_number",
  "mobile",
  // GPS / localisation
  "lat",
  "lng",
  "latitude",
  "longitude",
  "coordinates",
  "coordinate",
  "gps",
  "track",
  "track_points",
  "polyline",
  "trace",
  "geotrack",
  "geojson",
  // Secrets
  "token",
  "api_key",
  "api_token",
  "access_token",
  "refresh_token",
  "client_secret",
  "password",
  "secret",
]);

export interface LinkedAccountRef {
  externalId: string;
  opaqueCode: string;
  alias: string;
}

export interface ScrubContext {
  /**
   * Comptes liés (toutes sources) : id externe → opaque + pseudo.
   * Une référence à l'un de ces ids est ré-écrite vers l'identifiant HALex.
   */
  linkedAccounts: LinkedAccountRef[];
  /** Préfixes d'ids d'athlète de la source (ex. `["usr_"]` pour Nolio). */
  sensitiveIdPrefixes: string[];
  /**
   * Id d'item métrique → clé canonique (ou `null` si l'item est inconnu du
   * manifeste — inconnu = laissé passer, la gouvernance ne porte que sur
   * les clés déclarées).
   */
  metricKeyById?: Record<string, string | null>;
  /** Politique (état effectif : surcharge athlète → global). */
  policy: PolicyService;
  /** UUID interne de l'athlète ciblé (`null` = compte propre du coach). */
  athleteDbId: string | null;
  /** Source de la requête (`"nolio"`, `"trainheroic"`). */
  source: string;
}

export interface ScrubResult {
  value: unknown;
  /** Clés/catégories masquées, dédupliquées (ordre de première apparition). */
  masked: string[];
}

const MASKED = "[masqué]";
const UNLINKED = "[compte externe non lié]";

/**
 * Épüre une réponse brute de plateforme.
 * @returns la valeur épurée (nouvelle structure) + la liste des masquages.
 */
export function scrubRawResponse(input: unknown, ctx: ScrubContext): ScrubResult {
  const masked: string[] = [];
  const seen = new Set<string>();
  const record = (key: string): void => {
    if (!seen.has(key)) {
      seen.add(key);
      masked.push(key);
    }
  };
  const value = scrubNode(input, ctx, record);
  return { value, masked };
}

function isLinkedExternalId(id: string, ctx: ScrubContext): boolean {
  return ctx.linkedAccounts.some((a) => a.externalId === id);
}

function isSensitiveId(id: string, ctx: ScrubContext): boolean {
  return ctx.sensitiveIdPrefixes.some((p) => id.startsWith(p));
}

function scrubNode(node: unknown, ctx: ScrubContext, record: (k: string) => void): unknown {
  // --- Réécriture des ids d'athlète sous forme de chaîne brute -----------
  // (les réponses Nolio échoisent `athletes: ["usr_…"]` en simples chaînes).
  if (typeof node === "string") {
    if (isLinkedExternalId(node, ctx)) {
      const ref = ctx.linkedAccounts.find((a) => a.externalId === node);
      if (ref) return ref.opaqueCode;
    }
    if (isSensitiveId(node, ctx)) {
      record("athlete_ref");
      return UNLINKED;
    }
    return node;
  }
  if (Array.isArray(node)) {
    return node.map((n) => scrubNode(n, ctx, record));
  }
  if (node === null || typeof node !== "object") return node;

  const obj = node as Record<string, unknown>;
  const idValue = typeof obj.id === "string" ? obj.id : null;
  const linkedRef = idValue ? ctx.linkedAccounts.find((a) => a.externalId === idValue) : null;
  const isAthleteRef = !!idValue && (linkedRef !== undefined || isSensitiveId(idValue, ctx));

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (HARD_BLOCKED_KEYS.has(k)) {
      out[k] = MASKED;
      record(k);
      continue;
    }
    if (k === "id" && isAthleteRef) {
      if (linkedRef) {
        out[k] = linkedRef.opaqueCode;
      } else {
        out[k] = UNLINKED;
        record("athlete_ref");
      }
      continue;
    }
    if (k === "name" && isAthleteRef) {
      // Le `name` d'une référence d'athlète est le nom réel — jamais
      // exposé ; le `name` d'une autre ressource (séance, sport, groupe)
      // est de la donnée métier et passe.
      if (linkedRef) {
        out[k] = linkedRef.alias;
      } else {
        out[k] = MASKED;
        record("name");
      }
      continue;
    }
    if (k === "value" && ctx.metricKeyById && typeof obj.item === "string") {
      const key = ctx.metricKeyById[obj.item];
      if (key && ctx.policy.isExposed(ctx.athleteDbId, ctx.source, `metrics.${key}`) === 0) {
        out[k] = null;
        record(`metrics.${key}`);
        continue;
      }
    }
    out[k] = scrubNode(v, ctx, record);
  }
  return out;
}

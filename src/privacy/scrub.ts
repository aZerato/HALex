import type { PolicyService } from "./policy-service.js";

/**
 * Épureur de réponses brutes du passthrough natif (`src/privacy/scrub.ts`).
 *
 * CHAQUE réponse brute d'une plateforme (Zone 1) retournée par le
 * passthrough `halex_platform_call` DOIT passer par ce module avant de
 * franchir la Zone 2 (MCP). JSON récursif pur, l'entrée n'est jamais
 * mutée :
 *  - les clés `hard_blocked` sont masquées systématiquement (PII, GPS,
 *    tokens) — non négociable, quel que soit le contexte ; les listes
 *    portent les deux conventions de clés (snake_case Nolio/TrainHeroic,
 *    camelCase Garmin) et les variantes de noms/ids de profil/URL de
 *    photos/séries, **et une couche par motif** (formes identifiant/PII —
 *    `*Pk`, `*guid`, `*serial`, `profileImg*`, `*birth*`/`dob`, `*mail`,
 *    `*phone` — « quel que soit le nom du champ », sans faux-positif sur la
 *    donnée métier) : une clé absente traversait vers la Zone 2 (le bloc
 *    `author`, le profil social, les activités, les dispositifs) ;
 *  - les clés sensibles par SOURCE (ex. Garmin : `weight`/`height`/sommeil
 *    — du compte, données de santé) sont masquées pour cette source
 *    uniquement, pas pour les sources où le même mot est métier ;
 *  - les ENDPOINTS de profil/dispositif (100 % PII/identifiants) sont
 *    bloqués par défaut : la réponse entière est masquée (le chemin est
 *    porté par le contexte `path`) ;
 *  - les références d'athlètes (ids opaques plateforme, ex. `usr_…` Nolio)
 *    deviennent `ATH-XXX` + pseudo si le compte est lié, sinon un
 *    placeholder neutre — un identifiant externe ne franchit jamais,
 *    y compris celui du compte propre du coach ;
 *  - les valeurs de métriques suivent la politique effective par champ
 *    (surcharge athlète → global) : un item `sensitive_hidden_by_default`
 *    ne franchit qu'une fois démasqué (masquage par défaut).
 */

/**
 * Clés masquées SANS CONDITION (hard_blocked structurel).
 *
 * Les plateformes répondent dans des conventions de clés différentes
 * (Nolio/TrainHeroic : snake_case ; Garmin : camelCase) — la liste porte les
 * deux. Une clé absente de cette liste (ex. le `fullName`/`ownerId` Garmin)
 * traversait vers la Zone 2 : c'est LA fuite du profil `author` sur
 * `POST /workout-service/workout`.
 */
const HARD_BLOCKED_KEYS = new Set([
  // Identité — noms (toutes conventions)
  "email",
  "email_address",
  "first_name",
  "last_name",
  "full_name",
  "fullName",
  "userProfileFullName",
  "ownerFullName",
  "fullname",
  "middle_name",
  "username",
  // Identité — ids de compte / de profil (jamais d'id externe en Zone 2)
  "user_id",
  "userId",
  "userProfilePk",
  "ownerProfilePk",
  "ownerId",
  "userProfileId",
  "profileId",
  "garminGUID",
  "garminUserId",
  // Images de profil (le chemin d'URL embarque l'identifiant Garmin)
  "profileImgNameSmall",
  "profileImgNameMedium",
  "profileImgNameLarge",
  "profileImageUrl",
  "photoUrl",
  "imageUrl",
  "photo_url",
  "image_url",
  "imgUrl",
  "img_url",
  // Naissance / sexe
  "date_of_birth",
  "birth_date",
  "dob",
  "dateOfBirth",
  "birthDate",
  "birthdate",
  "sex",
  "gender",
  // Adresse / localisation
  "address",
  "address_line1",
  "address_line2",
  "postal_code",
  "postcode",
  "zip_code",
  "street",
  "city",
  "cityName",
  "homeCity",
  "phone",
  "phone_number",
  "mobile",
  // GPS / localisation
  "lat",
  "lng",
  "latitude",
  "longitude",
  // camelCase (Garmin : le point de départ d'une activité)
  "startLatitude",
  "startLongitude",
  "coordinates",
  "coordinate",
  "gps",
  "track",
  "track_points",
  "polyline",
  "trace",
  "geotrack",
  "geojson",
  // Séries / dispositifs (identifiants de capteurs)
  "serialNumber",
  "serial",
  "sensorSerial",
  "sensorSerialNumber",
  "deviceId",
  "registrationId",
  "deviceRegistrationId",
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

/**
 * Clés masquées PAR SOURCE : le même mot est de la donnée MÉTIER sur une
 * source et du PII / du corps sur une autre — le masquage suit la source
 * de la requête, pas une liste globale. Garmin : `weight`/`height` sont le
 * poids/la taille du COMPTE (données de santé, Loi 25) — alors que sur
 * TrainHeroic/Nolio `weight` est la charge soulevée (donnée métier).
 */
const HARD_BLOCKED_SOURCE_KEYS: Record<string, ReadonlySet<string>> = {
  garmin: new Set([
    "weight",
    "height",
    "sleepDuration",
    "sleepDurationMinutes",
    "sleepDurationInSecs",
    "sleepDurationMs",
  ]),
};

/**
 * Endpoints 100 % PII/identifiants : la réponse entière est bloquée par
 * défaut (masquée d'office, aucun champ ne franchit) — le profil social
 * (e-mail, nom complet, ville, GUID, photos) et l'enregistrement des
 * dispositifs (séries, `deviceId`, `registrationId`) n'ont AUCUNE valeur
 * coaching : le blocage par défaut prime sur l'épurement par champ.
 */
const WHOLE_MASKED_ENDPOINTS = [
  "/userprofile-service/",
  "/device-service/deviceregistration",
];

/**
 * Clés dont la valeur (un PROFIL de compte — nom, images de profil, ids) est
 * masquée **en entier** dès qu'elle apparaît : le bloc `author` d'une séance
 * Garmin est le profil de son propriétaire (nom réel, `profileImgName*` qui
 * embarquent le PK, `userPro`…) — du PII intégral, jamais exposé, quelle que
 * soit la source. Masquer l'objet entier (plut que champ par champ) est
 * robuste : un champ PII ajouté à ce bloc le serait d'office.
 */
/**
 * Clés masquées par MOTIF (deuxième couche de robustesse — « quel que soit
 * le nom du champ ») : des formes identifiant/PII qui ne sont JAMAIS de la
 * donnée métier — capture les noms de champ absents de la liste exacte,
 * sans faux-positif sur la donnée métier (`activityName`, `workoutName`,
 * `sport`… ne matchent jamais).
 */
const HARD_BLOCKED_KEY_PATTERNS: readonly RegExp[] = [
  /Pk$/, // clefs primaires de profil (userProfilePk, ownerProfilePk, …)
  /guid$/i, // GUID Garmin (garminGUID, deviceGuid, …)
  /serial/i, // n° de série capteurs (serialNumber, sensorSerial, …)
  /profile(Img|Photo|Image)/i, // photos de profil (profileImgName*, profilePhoto, …)
  /(birth|dob)/i, // naissance (dateOfBirth, birthdate, …)
  /e-?mail/i, // e-mails (email, emailAddress, eMail, …)
  /phone/i, // téléphones (phoneNumber, mobilePhone, …)
];

/** Clé `hard_blocked` : liste exacte OU motif (toutes conventions). */
function isHardBlockedKey(k: string): boolean {
  return HARD_BLOCKED_KEYS.has(k) || HARD_BLOCKED_KEY_PATTERNS.some((re) => re.test(k));
}

const MASKED_WHOLE_KEYS = new Set([
  "author",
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
  /** Source de la requête (`"nolio"`, `"trainheroic"`, `garmin`). */
  source: string;
  /**
   * Chemin de la requête native (passthrough) : les endpoints de
   * profil/dispositif (100 % PII/identifiants) y sont bloqués par défaut —
   * la réponse entière est masquée, quel que soit le champ.
   */
  path?: string;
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
  // Endpoints 100 % PII (profils, enregistrement de dispositifs) : la
  // réponse entière est masquée — blocage par défaut (aucun champ ne
  // franchit, au-delà des listes par clé).
  if (ctx.path) {
    const hit = WHOLE_MASKED_ENDPOINTS.find((p) => ctx.path!.startsWith(p));
    if (hit) {
      record("endpoint_pii");
      return {
        value: {
          note: `Réponse bloquée par défaut : endpoint de profil/dispositif (contenu 100 % PII/identifiants) — ${hit}`,
          data: MASKED,
        },
        masked,
      };
    }
  }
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

  const sourceBlocked = HARD_BLOCKED_SOURCE_KEYS[ctx.source];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (isHardBlockedKey(k) || (sourceBlocked?.has(k) ?? false)) {
      out[k] = MASKED;
      record(k);
      continue;
    }
    if (MASKED_WHOLE_KEYS.has(k)) {
      // Profil de compte (ex. `author`) : masqué EN ENTIER (jamais de PII).
      out[k] = MASKED;
      record(k);
      continue;
    }
    if (MASKED_WHOLE_KEYS.has(k)) {
      // Profil de compte (ex. `author`) : masqué EN ENTIER (jamais de PII).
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

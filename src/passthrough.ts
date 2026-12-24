import { randomUUID } from "node:crypto";
import type { Db } from "./db/client.js";
import { registry } from "./connectors/registry.js";
import { PolicyService } from "./privacy/policy-service.js";
import { scrubRawResponse } from "./privacy/scrub.js";
import { resolveLiveCredentials } from "./sync/orchestrator.js";
import type { PassthroughRequest, SourceId } from "./connectors/contract.js";

/**
 * Gateway du passthrough natif (ÉCRITURE + LECTURE) — `halex_platform_call`.
 *
 * HALex est *juste là pour l'anonymisation* : l'agent compose la requête
 * NATIVE de la plateforme (corps complet, ex. `workout` Nolio avec cibles
 * pace/zone/RPE, récurrence, `dry_run`), et le gateway :
 *  1. résout `ATH-XXX` → compte lié (Zone 1) — ou compte propre (`self`) ;
 *  2. déchiffre les credentials (Zone 1, jamais persistés en clair) ;
 *  3. IMPOSE la cible : `?athlete=`, `body.athletes`, `body.group` —
 *     l'agent ne peut ni viser ni fuiter un compte d'UN AUTRE COACH ;
 *  4. exécute la requête (connecteur `passthroughCall`) ;
 *  5. épure la réponse (`src/privacy/scrub.ts`) avant Zone 2 ;
 *  6. trace l'appel dans `passthrough_audit` (jamais le corps).
 *
 * La réponse ne contient que : le statut, la donnée épurée, et la liste
 * des catégories masquées — jamais d'identifiant externe, de nom réel
 * ni de secret.
 *
 * MULTI-COACH : un `PassthroughGateway` est CONSTRUIT pour UN `coachId` —
 * la cible (`ATH-XXX` ou `self`), le compte lié et la carte d'épuration
 * (opaque + pseudo) ne couvrent que les comptes DE CE COACH.
 */

export interface PassthroughInput {
  /** `ATH-XXX` du compte lié ciblé ; `null` = compte propre du coach. */
  athleteId: string | null;
  source: string;
  method: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  params?: Record<string, string>;
  body?: unknown;
}

export interface PassthroughOutcome {
  ok: boolean;
  note?: string;
  status?: number;
  data?: unknown;
  /** Catégories épurées (non vide → la réponse a été épurée). */
  scrubbed?: string[];
}

/** Plafond de contexte LLM : au-delà, la réponse est tronquée (avec note). */
const MAX_RESPONSE_CHARS = 120_000;

export class PassthroughGateway {
  private readonly policy: PolicyService;

  constructor(
    private readonly db: Db,
    private readonly masterKey: string,
    private readonly coachId: string,
  ) {
    // Politique DE CE COACH (le masquage par champ suit la tenancy).
    this.policy = new PolicyService(db, coachId);
  }

  async call(input: PassthroughInput): Promise<PassthroughOutcome> {
    const source = input.source;
    if (!registry.isKnown(source)) {
      return { ok: false, note: `Source non prise en charge par HALex : ${source}` };
    }
    const connector = registry.get(source as SourceId);
    if (!connector.passthroughCall) {
      return {
        ok: false,
        note: `Passthrough natif non implémenté pour « ${connector.label} » : utilisez halex_get_workouts / halex_get_metrics (lecture en direct).`,
      };
    }

    // 1. Résolution de la cible (Zone 1) — DANS CE COACH.
    let athleteDbId: string | null = null;
    let externalId: string;
    let connectionId: string;
    if (input.athleteId == null) {
      // Compte propre du coach (jamais nommé par `athletes`). Pour Garmin, il
      // n'existe PAS de « compte propre » : le compte y est rattaché par
      // athlète (clé API ou SSO) — il faut nommer l'ATH-XXX.
      if (source === "garmin") {
        return {
          ok: false,
          note:
            "Garmin : le compte est rattaché par athlète (clé API ou SSO) — nommez l'ATH-XXX cible. " +
            "Il n'y a pas de « compte propre » Garmin.",
        };
      }
      externalId = "self";
      const conn = this.db.raw
        .prepare("SELECT id FROM platform_connections WHERE source = ? AND coach_id = ? ORDER BY created_at LIMIT 1")
        .get(source, this.coachId) as { id: string } | undefined;
      if (!conn) return { ok: false, note: `Aucune connexion ${source} dans HALex.` };
      connectionId = conn.id;
    } else {
      const ath = this.db.raw
        .prepare("SELECT id, opaque_code FROM athletes WHERE opaque_code = ? AND coach_id = ?")
        .get(input.athleteId, this.coachId) as { id: string; opaque_code: string } | undefined;
      if (!ath) return { ok: false, note: `Athlète inconnu : ${input.athleteId}` };
      athleteDbId = ath.id;
      // Compte géré (id externe réel) prioritaire sur le compte propre
      // (`self`) quand les deux sont liés à la même fiche. Les connexions
      // RÉVOQUÉES ne sont PAS lues (refresh_token jetée au repos → aucune
      // donnée ne transite) : le compte reste lié (ROUGE dans l'UI) mais la
      // lecture ne le tente pas (pas d'appel réseau, pas d'erreur).
      const link = this.db.raw
        .prepare(
          `SELECT a.external_id, a.connection_id
           FROM athlete_links l
           JOIN platform_accounts a ON a.id = l.platform_account_id
           JOIN platform_connections pc ON pc.id = a.connection_id
           WHERE l.athlete_id = ? AND l.source = ? AND pc.revoked_at IS NULL
           ORDER BY (a.external_id = 'self') ASC
           LIMIT 1`,
        )
        .get(ath.id, source) as { external_id: string; connection_id: string } | undefined;
      if (!link) return { ok: false, note: `${input.athleteId} n'a aucun compte ${source} lié.` };
      externalId = link.external_id;
      connectionId = link.connection_id;
    }

    // Connexion RÉVOQUÉE (auto-service) : la refresh_token est jetée au
    // repos → aucune donnée ne transite (le compte reste ROUGE dans l'UI).
    const revokedRow = this.db.raw
      .prepare("SELECT revoked_at FROM platform_connections WHERE id = ?")
      .get(connectionId) as { revoked_at: number | null } | undefined;
    if (revokedRow && revokedRow.revoked_at !== null) {
      return {
        ok: false,
        note: `La connexion est révoquée (accès Garmin coupé par l'athlète) — aucune donnée ne transite.`,
      };
    }

    // 2. Credentials (Zone 1, mémoire uniquement) — « live » : le mode SSO
    //    sans mot de passe porte un `access_token` résolu (refresh silencieux).
    const creds = await resolveLiveCredentials(this.db, this.masterKey, connectionId);

    // 3. Imposition de la cible — l'agent ne nomme jamais un compte.
    const isSelf = externalId === "self";
    const params: Record<string, string> = { ...(input.params ?? {}) };
    if (isSelf) {
      delete params.athlete;
    } else {
      params.athlete = externalId;
    }
    let body: unknown = input.body;
    if (body !== undefined && body !== null && typeof body === "object" && !Array.isArray(body)) {
      const b = { ...(body as Record<string, unknown>) };
      if (isSelf) {
        if ("athletes" in b) {
          return {
            ok: false,
            note: "Compte propre : le corps ne peut pas cibler d'athlète géré (retirer `athletes` du corps).",
          };
        }
      } else {
        if ("group" in b) {
          return {
            ok: false,
            note: "Un ATH-XXX ne peut pas cibler un groupe : `group` est réservé au compte propre.",
          };
        }
        b.athletes = [externalId];
      }
      body = b;
    }

    // 4. Exécution (connecteur).
    const req: PassthroughRequest = {
      method: input.method,
      path: input.path.startsWith("/") ? input.path : `/${input.path}`,
      params,
      body,
    };
    let res: { status: number; data: unknown; meta?: { metricKeyById?: Record<string, string | null> } };
    try {
      res = await connector.passthroughCall(creds, { externalId, externalName: "" }, req);
    } catch (e) {
      return { ok: false, note: e instanceof Error ? e.message : String(e) };
    }

    // 5. Épure — AVANT Zone 2 (PII, GPS, secrets, refs d'athlète, politique).
    //    La carte « externe → opaque » couvre UNIQUEMENT ce coach : un id
    //    externe d'un autre coach devient un placeholder neutre, jamais un
    //    `ATH-XXX` d'ici.
    const linkedRows = this.db.raw
      .prepare(
        `SELECT a.external_id, at.opaque_code, at.alias
         FROM athlete_links l
         JOIN platform_accounts a ON a.id = l.platform_account_id
         JOIN athletes at ON at.id = l.athlete_id
         WHERE at.coach_id = ?
         ORDER BY l.linked_at ASC`,
      )
      .all(this.coachId) as { external_id: string; opaque_code: string; alias: string }[];
    const seen = new Set<string>();
    const linkedAccounts: { externalId: string; opaqueCode: string; alias: string }[] = [];
    for (const r of linkedRows) {
      if (seen.has(r.external_id)) continue;
      seen.add(r.external_id);
      linkedAccounts.push({ externalId: r.external_id, opaqueCode: r.opaque_code, alias: r.alias });
    }
    const scrub = scrubRawResponse(res.data, {
      linkedAccounts,
      sensitiveIdPrefixes: connector.sensitiveIdPrefixes ?? [],
      metricKeyById: res.meta?.metricKeyById,
      policy: this.policy,
      athleteDbId,
      source,
      // Le chemin porte le blocage par défaut des endpoints 100 % PII
      // (profils, enregistrement de dispositifs — réponse entière masquée).
      path: req.path,
    });

    // 6. Audit (jamais le corps — il peut porter du texte libre).
    this.db.raw
      .prepare(
        `INSERT INTO passthrough_audit (id, source, athlete_id, method, path, status, ok, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        source,
        athleteDbId,
        input.method,
        req.path.slice(0, 500),
        res.status,
        1,
        Date.now(),
      );

    const text = JSON.stringify(scrub.value);
    if (text.length > MAX_RESPONSE_CHARS) {
      return {
        ok: true,
        status: res.status,
        data: {
          note: `Réponse tronquée (${text.length} caractères, plafond ${MAX_RESPONSE_CHARS}) — affinez la requête (limit, dates, starting_after).`,
          preview: text.slice(0, 2_000),
        },
        scrubbed: scrub.masked,
      };
    }
    return { ok: true, status: res.status, data: scrub.value, scrubbed: scrub.masked };
  }
}

import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PassthroughGateway } from "../../passthrough.js";
import { json, err } from "../format.js";

/**
 * `halex_platform_call` — PASSTHROUGH NATIF (écriture + lecture).
 *
 * Surface d'écriture DOCUMENTÉE (exception à la règle « lecture seule ») :
 * HALex est juste là pour l'anonymisation — l'agent compose la requête
 * native de la plateforme (corps complet, ex. Nolio : `POST
 * /planned/trainings/` avec la structure `workout` — cibles pace/zone/RPE,
 * `repeat`/`emom`/`for_time` —, récurrence, `dry_run` ; `PATCH`/`DELETE`
 * sur `ptrn_…` ; `GET /sports/`, `GET /library/exercises/`, …). Le gateway
 * impose la cible (l'agent ne nomme jamais un compte) et épure la réponse
 * (PII, GPS, secrets, politique par champ) avant Zone 2.
 */
export function registerPlatformTools(server: McpServer, gateway: PassthroughGateway): void {
  server.registerTool(
    "halex_platform_call",
    {
      title: "Passthrough natif vers l'API d'une plateforme (fonctionnalités complètes)",
      description:
        "Exécute une requête NATIVE de l'API plateforme à travers le sas d'anonymisation HALex : " +
        "HALex résout ATH-XXX vers le compte lié, injecte les credentials, impose la cible " +
        "(l'agent ne nomme jamais un compte : `athlete`/`athletes`/`group` sont gérés par HALex) et " +
        "épure la réponse (PII, GPS, tokens, métriques sensibles selon la politique). " +
        "TOUTES les fonctionnalités de l'API sont accessibles : ex. Nolio — POST /planned/trainings/ " +
        "avec la structure `workout` complète (nœuds step/repeat/exercise/superset/emom/for_time/amrap, " +
        "cibles raw pace « 4:15 » unit « /km », zone, rpe, metric %), récurrence, dry_run: true pour " +
        "valider sans écrire ; PATCH/DELETE /planned/trainings/{id}/ (renvoyer `revision` via If-Match) ; " +
        "GET /sports/ et GET /library/exercises/ pour les catalogues ; ?with_description_html=true, etc. " +
        "`athleteId` omis = compte propre du coach (scope /me/). " +
        "Écriture documentée : à utiliser avec soin — le coach est le seul à autoriser.",
      inputSchema: {
        source: z.enum(["nolio", "trainheroic", "garmin", "quickcoach"]).describe("Plateforme cible"),
        athleteId: z
          .string()
          .optional()
          .describe("ATH-XXX du compte lié ciblé ; omis = compte propre du coach (scope /me/)"),
        method: z.enum(["GET", "POST", "PATCH", "DELETE"]),
        path: z.string().min(1).describe("Chemin de l'API, ex. /planned/trainings/ (barre finale Nolio)"),
        params: z.record(z.string(), z.string()).optional().describe("Paramètres de requête (limit, date_from, with_description_html, …)"),
        body: z.unknown().optional().describe("Corps JSON natif, tel que documenté par l'API de la plateforme"),
      },
      // Écriture documentée : requête NATIVE arbitraire (GET/POST/PATCH/DELETE) —
      // peut supprimer/écraser (destructif), pas idempotent, données EXTERNES.
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (input) => {
      const out = await gateway.call({
        athleteId: input.athleteId ?? null,
        source: input.source,
        method: input.method,
        path: input.path,
        params: input.params,
        body: input.body,
      });
      if (!out.ok) return err(out.note ?? "Échec du passthrough.");
      return json({
        source: input.source,
        target: input.athleteId ?? "compte propre (self)",
        status: out.status,
        data: out.data,
        ...(out.scrubbed && out.scrubbed.length > 0 ? { privacy: { masked: out.scrubbed } } : {}),
      });
    },
  );
}

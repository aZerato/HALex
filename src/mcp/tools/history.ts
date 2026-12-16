import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HistoryReader } from "../../history.js";
import type { HistoryQuery } from "../../connectors/contract.js";
import { json, err } from "../format.js";

/**
 * `halex_get_training_history` — l'HISTORIQUE d'entraînement TrainHeroic
 * (lecture LIVE, au-delà de la fenêtre de sync de 90 j).
 *
 * Quatre formes (`kind`) :
 *  - `workouts` : les SÉANCES d'un compte sur une fenêtre (défaut 90 j) ;
 *  - `exercise` : l'historique d'UN exercice (toutes ses occurrences) ;
 *  - `records` : records personnels (working max + PR / 1RM) ;
 *  - `analytics` : rapport PAR ATHLÈTE (readiness / training-summary /
 *    lift-1rm / working-max).
 *
 * La confidentialité est gérée par le `HistoryReader` (scopé par coach) :
 * seule une whitelist de champs sportifs franchit, les textes libres
 * (notes) ne passent que si `workouts.comments` est exposée, et un
 * épureur final masque PII/GPS/secrets. Jamais d'identifiant externe.
 */
export function registerHistoryTools(server: McpServer, reader: HistoryReader): void {
  server.registerTool(
    "halex_get_training_history",
    {
      title: "Historique d'entraînement TrainHeroic (live, au-delà de 90 j)",
      description:
        "Lit l'HISTORIQUE d'entraînement complet du compte TrainHeroic lié à l'athlète — " +
        "AU-DELÀ de la fenêtre de synchronisation (90 j), en lecture LIVE. " +
        "Quatre formes (`kind`) : " +
        "`workouts` = les séances de la fenêtre (dates optionnelles, défaut 90 j) ; " +
        "`exercise` = l'historique d'UN exercice (toutes ses occurrences : séries/charges/1RM) — `exerciseId` requis ; " +
        "`records` = records personnels (working max + PR / 1RM des levées principales) ; " +
        "`analytics` = rapport par athlète — `metric` requis (readiness-athlete, training-summary-athlete, " +
        "lift-1rm-history, working-max-history). " +
        "Renvoie l'opaque + le pseudo + la donnée façonnée ; jamais d'identifiant externe ni de nom réel. " +
        "Source « trainheroic » uniquement (les autres sources renvoient un refus explicite).",
      inputSchema: {
        athleteId: z.string().min(1).describe("Identifiant opaque, ex. ATH-042"),
        source: z
          .string()
          .min(1)
          .describe("Source de l'historique : « trainheroic » (seule source avec historique)"),
        kind: z
          .enum(["workouts", "exercise", "records", "analytics"])
          .describe("Forme d'historique : workouts | exercise | records | analytics"),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu")
          .optional()
          .describe("Début de fenêtre (workouts / exercise) — à l'absence : profondeur par défaut (90 j)"),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu")
          .optional()
          .describe("Fin de fenêtre (workouts / exercise) — à l'absence : aujourd'hui"),
        exerciseId: z
          .number()
          .int()
          .optional()
          .describe("Id de l'exercice (requis si kind=« exercise » ; aussi pour lift-1rm/working-max)"),
        metric: z
          .string()
          .optional()
          .describe(
            "Métrique de rapport (requis si kind=« analytics ») : readiness-athlete, " +
              "training-summary-athlete, lift-1rm-history, working-max-history",
          ),
        date: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu")
          .optional()
          .describe("Date ponctuelle (analytics)"),
        dateStart: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu")
          .optional()
          .describe("Début de plage (analytics)"),
        dateEnd: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD attendu")
          .optional()
          .describe("Fin de plage (analytics)"),
      },
    },
    async (input) => {
      const { athleteId, source, kind } = input;
      let query: HistoryQuery;
      if (kind === "exercise") {
        if (input.exerciseId == null) return err("« exerciseId » est requis pour kind=« exercise ».");
        query = {
          kind,
          exerciseId: input.exerciseId,
          ...(input.startDate ? { startDate: input.startDate } : {}),
          ...(input.endDate ? { endDate: input.endDate } : {}),
        };
      } else if (kind === "analytics") {
        if (!input.metric) return err("« metric » est requis pour kind=« analytics ».");
        query = {
          kind,
          metric: input.metric,
          ...(input.date ? { date: input.date } : {}),
          ...(input.dateStart ? { dateStart: input.dateStart } : {}),
          ...(input.dateEnd ? { dateEnd: input.dateEnd } : {}),
          ...(input.exerciseId != null ? { exerciseId: input.exerciseId } : {}),
        };
      } else if (kind === "workouts") {
        query = {
          kind,
          ...(input.startDate ? { startDate: input.startDate } : {}),
          ...(input.endDate ? { endDate: input.endDate } : {}),
        };
      } else {
        query = { kind: "records" };
      }
      const out = await reader.read(athleteId, source, query);
      return json(out);
    },
  );
}

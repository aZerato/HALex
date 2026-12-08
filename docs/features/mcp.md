# Feature Spec : Serveur MCP & API Anonymisée (Zone 2)

## 1. Objectif
Exposer au LLM (**Claude**, **Hermes Agent**, ou un **LLM local**) un ensemble d'outils MCP simples et fiables permettant d'interroger les données sportives par pseudo (`ATH-042`) et par source (`nolio`, `trainheroic`, etc.), avec la garantie technique qu'aucune donnée non autorisée ne franchit la frontière.

---

## 2. Modes de Transport Supportés
1. **MCP `STDIO` (`src/mcp-stdio.ts`) :**
   - Lancement direct en sous-processus par Claude Desktop, Hermes Agent ou OpenCode.
   - Aucun log sur `stdout` (`console.error` uniquement).
2. **MCP `Streamable HTTP` (`/mcp` sur Fastify) :**
   - Optionnel pour connecter un agent distant sur réseau privé ou conteneur local.

---

## 3. Catalogue des Outils MCP (V1 — Lecture Seule)

### `halex_list_athletes`
- **Description :** Liste les athlètes suivis sous leur identifiant opaque et leur pseudo, ainsi que les plateformes reliées.
- **Entrées :** aucune.
- **Sortie exemple :**
  ```json
  [
    {
      "athleteId": "ATH-042",
      "alias": "Faucon",
      "linkedSources": ["nolio", "trainheroic"]
    }
  ]
  ```

### `halex_get_workouts`
- **Description :** Récupère les séances d'un athlète sur une plage de dates, filtrables par plateforme d'origine.
- **Entrées :**
  - `athleteId` (`string`, ex. `"ATH-042"`)
  - `source` (`string`, optionnel, défaut `"all"` — ex. `"trainheroic"`, `"nolio"`, `"all"`)
  - `startDate` (`YYYY-MM-DD`)
  - `endDate` (`YYYY-MM-DD`)
  - `summaryOnly` (`boolean`, défaut `true` — omet le détail série par série pour économiser le contexte LLM)
- **Traitement :**
  1. Résout `ATH-042` en interne (Zone 1).
  2. Charge les séances correspondantes en conservant `source` (`"trainheroic"` ou `"nolio"`).
  3. Applique `privacy/filter.ts` : supprime `external_workout_id`, tout PII et tout champ non autorisé par `field_exposure_policies`.

### `halex_get_metrics`
- **Description :** Récupère les métriques quotidiennes / readiness d'un athlète par source sur une période.
- **Entrées :**
  - `athleteId` (`string`, ex. `"ATH-042"`)
  - `source` (`string`, optionnel, défaut `"all"`)
  - `days` (`number`, défaut `14`, max `90`)
- **Traitement :**
  - Ne retourne **que** les clés explicitement autorisées dans `field_exposure_policies` pour cet athlète et cette source. Si aucun champ métrique n'est activé, retourne une liste vide accompagnée d'une note indiquant que les métriques sont masquées par la politique de confidentialité.

### `halex_get_privacy_manifest`
- **Description :** Permet à l'agent IA de savoir quels champs sont actuellement autorisés ou masqués pour un athlète donné, afin d'éviter de redemander des données volontairement bloquées par le coach.
- **Entrées :** `athleteId` (`string`).

---

## 4. Exemples d'Usage Côté Coach (Claude / Hermes)
- *« Liste mes athlètes disponibles et leurs sources connectées. »* → appelle `halex_list_athletes`.
- *« Donne-moi les séances TrainHeroic de ATH-042 sur les 2 dernières semaines. »* → appelle `halex_get_workouts(athleteId: "ATH-042", source: "trainheroic", ...)`.
- *« Compare la charge muscu (TrainHeroic) et le volume course (Nolio) de Faucon ce mois-ci. »* → appelle `halex_get_workouts(athleteId: "ATH-042", source: "all", ...)`.
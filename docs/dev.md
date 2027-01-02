# Dev

## Lancement local (dev)

**Prérequis :** Node.js ≥ 20 (`fetch` global et Web Crypto).

```bash
npm install
cp .env.example .env       # puis éditer .env
npm start                  # UI Coach + API sur 127.0.0.1:3400
```

* `npm run dev` — mode watch.
* `npm run typecheck` / `npm test` (unitaires) / `npm run e2e` / `npm run build` — suite attendue : 0 erreur TypeScript, tous les tests unitaires au vert, 0 échec E2E, build OK.

### Mode brouillon (sans comptes réels)

Fausse API en mémoire pour tester sans compte réel : voir [mock.md](features/mock.md) (activation, base dédiée, comportement par source, `mock:reset`).

### Bootstrap (1er lancement uniquement — base vide)

`HALEX_ADMIN_USERNAME` et `HALEX_ADMIN_PASSWORD` sont requis au premier démarrage (sinon le démarrage est refusé) pour créer le premier administrateur pur (gestion des comptes uniquement, aucune donnée métier ; onglets *Ma sécurité* et *Administration*). Une fois la base initialisée, ces variables ne sont plus lues et peuvent être retirées du `.env`. Voir [data_model.md](data_model.md) §5.

Chaque coach est créé par l'administrateur dans l'onglet *Administration*. Sa clé MCP Bearer et son secret TOTP sont générés à la création et affichés **une seule fois**. L'administrateur n'a ni MFA (mais peut l'activer) ni clé MCP (car n'a pas d'athlète).

---

## MCP

Les deux transports exposent les mêmes outils et appliquent le même pare-feu scopé au coach : voir [mcp.md](features/mcp.md) (catalogue des outils, clé Bearer, `HALEX_MCP_COACH` en STDIO).

* **Lectures (en direct, sans copie locale) :** `halex_list_athletes`, `halex_get_workouts`, `halex_get_metrics`, `halex_get_privacy_manifest`, `halex_get_training_history`.
* **Bibliothèque :** `halex_search_exercises`.
* **Écritures documentées :** `halex_plan_workout` (forme texte ou structurée), `halex_platform_call` (passthrough natif, cible imposée par HALex) et `halex_delete_plan` (suppression destructive d'un plan QuickCoach, validée par le demandeur sur le titre exact).
* **QuickCoach (source `quickcoach`)** : `halex_list_plans` (listing + statut des plans), `halex_get_exercise_performance` (logs de performance par exercice), `halex_get_client_feedback` (retours du client — sensible, masqué par défaut).

---

## Déploiement (Docker + Caddy)

Voir [deploy.md](deploy.md) : génération du package (`npm run package:prod`), `docker compose up -d --build`, TLS Let's Encrypt, volume nommé, sauvegarde, MCP STDIO.

---

## Arborescence (points d'entrée)

```text
src/app.ts              # UI Coach + API privée + /mcp (HTTP)
src/mcp-stdio.ts        # Point d'entrée MCP STDIO (1 processus = 1 coach)
src/mcp/server.ts       # Outils MCP (Zone 2)
src/planner.ts          # Planification (écriture) — résolution opaque en Zone 1
src/passthrough.ts      # Passthrough natif — cible imposée + réponse épurée
src/connectors/         # Connecteurs (garmin, nolio, quickcoach, trainheroic, mock) + registre
src/privacy/            # Filtre + épureur (frontière Zone 2)
src/web/ui/             # UI Coach (React + Vite + Tailwind)
```

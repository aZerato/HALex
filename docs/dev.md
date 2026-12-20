# Dev

## Lancement local (dev)

**Prérequis :** Node.js ≥ 20 (`fetch` global et Web Crypto).

```bash
npm install
cp .env.example .env       # puis éditer .env
npm start                  # UI Coach + API sur 127.0.0.1:3400
```

* `npm run dev` — mode watch.
* `npm run typecheck` / `npm test` (unitaires) / `npm run e2e` / `npm run build` — suite attendue : 0 erreur TypeScript, 75/75 tests unitaires, 0 échec E2E, build OK.

### Mode brouillon (sans comptes réels)

`HALEX_MOCK_NOLIO`, `HALEX_MOCK_TRAINHEROIC` et `HALEX_MOCK_GARMIN` (`true`, clés indépendantes par source) activent une fausse API en mémoire (aucun appel réseau). Les écritures d'agent y sont appliquées de façon éphémère et mutable, et l'application (ainsi que le MCP) s'appuie sur la base dédiée `HALEX_MOCK_DB_PATH` sans jamais toucher aux données réelles. `npm run mock:reset` réinitialise l'instance brouillon.

### Bootstrap (1er lancement uniquement — base vide)

`HALEX_ADMIN_USERNAME` et `HALEX_ADMIN_PASSWORD` sont requis au premier démarrage (sinon le démarrage est refusé) pour créer le premier administrateur pur (gestion des comptes uniquement, aucune donnée métier ; onglets *Ma sécurité* et *Administration*). Une fois la base initialisée, ces variables ne sont plus lues et peuvent être retirées du `.env`.

Chaque coach est créé par l'administrateur dans l'onglet *Administration*. Sa clé MCP Bearer et son secret TOTP sont générés à la création et affichés **une seule fois**. L'administrateur n'a ni MFA (mais peut l'activer) ni clé MCP (car n'a pas d'athlète).

---

## MCP

Les deux transports exposent les mêmes outils et appliquent le même pare-feu scopé au coach :

* **Streamable HTTP :** `HALEX_MCP_HTTP_ENABLED=true` → `POST /mcp`. La clé Bearer identifie le coach (résolution par SHA-256) et isole strictement son référentiel `ATH-XXX`, ses politiques et son passthrough.
* **STDIO :** `npm run mcp` (lancement local par Claude Desktop, Hermes Agent ou OpenCode). Un processus correspond à un seul coach, sélectionné via `HALEX_MCP_COACH` :
  * renseignée : utilise ce coach (refus s'il est introuvable ou inactif) ;
  * absente avec un seul coach actif : sélection implicite ;
  * absente avec plusieurs coachs : refus de démarrage avec message explicite.
  * `stdout` est strictement réservé aux trames JSON-RPC.

Outils disponibles :

* **Lectures (LIVE, sans copie locale) :** `halex_list_athletes`, `halex_get_workouts`, `halex_get_metrics`, `halex_get_privacy_manifest`, `halex_get_training_history`.
* **Bibliothèque :** `halex_search_exercises`.
* **Écritures documentées :** `halex_plan_workout` (texte ou structurée) et `halex_platform_call` (passthrough natif, cible imposée par HALex).

Détails dans `docs/features/mcp.md`.

---

## Préparer le package de déploiement

Le domaine public (DDNS) reste uniquement dans `.env.prod` (`HALEX_DEPLOY_HOST`, ignoré par Git ; voir `.env.prod.example`). Le `Caddyfile` est généré depuis `Caddyfile.template` :

```bash
npm run package:prod
```

* Valide `HALEX_DEPLOY_HOST` dans `.env.prod`.
* Génère le `Caddyfile` (à partir du template `Caddyfile.template`).
* Assemble `dist/halex-prod/` : sources, `Dockerfile`, `docker-compose.yml`, `Caddyfile` et `INSTALL.txt` (sans `.env`, volume ni `node_modules`).

## Déploiement (Docker + Caddy)

Copie le contenu de `dist/halex-prod/` dans le dossier du projet sur l'hôte (en conservant le `.env` existant), puis :

```bash
docker compose up -d --build   # 1er déploiement ou mise à jour
```

* **Reverse proxy :** Caddy gère le TLS Let's Encrypt (challenge HTTP-01 sur le port 80) et redirige vers `halex:3400` (port 3400 non exposé ; ports 80 et 443 redirigés sur le routeur). `HALEX_TRUST_PROXY=true` est défini dans `docker-compose.yml`.
* **Persistance :** volume nommé `halex_data` (bases SQLite + WAL), initialisé par l'image (`node:node`), sans bind-mount.
* **Points d'entrée :**
  * `https://<domaine>/halex/` → UI Coach + API privée ;
  * `https://<domaine>/halex/mcp` → MCP Streamable HTTP (si activé).
* **Mise à jour :** `npm run package:prod`, copie sur l'hôte, puis `docker compose up -d --build`.
* **Purge complète :** `docker volume rm -f halex_data` (et `caddy_data` si besoin de régénérer le TLS), puis `docker compose up -d --build`. ⚠️ Ne change **jamais** `HALEX_MASTER_KEY` sur une base existante, sous peine de rendre les identifiants chiffrés indéchiffrables.
* **Sauvegarde :** `docker compose exec halex npm run backup:db` produit un snapshot cohérent (`VACUUM INTO`, WAL repliée, vérification d'intégrité) dans `/data/backups/halex-AAAAMMJJ-HHMMSS.db`. Récupération : `docker compose cp halex:/data/backups/<fichier> <dossier-hôte>/`.

---

## Arborescence (points d'entrée)

```text
src/app.ts              # UI Coach + API privée + /mcp (HTTP)
src/mcp-stdio.ts        # Point d'entrée MCP STDIO (1 processus = 1 coach)
src/mcp/server.ts       # Outils MCP (Zone 2)
src/planner.ts          # Planification (écriture) — résolution opaque en Zone 1
src/passthrough.ts      # Passthrough natif — cible imposée + réponse épurée
src/connectors/         # Connecteurs (garmin, nolio, trainheroic, mock) + registre
src/privacy/            # Filtre + épureur (frontière Zone 2)
src/web/ui/             # UI Coach (React + Vite + Tailwind)
```
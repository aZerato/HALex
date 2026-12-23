# Déploiement (Docker + Caddy)

## Préparer le package

Le domaine public (DDNS) reste uniquement dans `.env.prod` (`HALEX_DEPLOY_HOST`, ignoré par Git — voir `.env.prod.example`). Le `Caddyfile` est généré depuis `Caddyfile.template` :

```bash
npm run package:prod
```

* Valide `HALEX_DEPLOY_HOST` dans `.env.prod`.
* Génère le `Caddyfile` (à partir du template).
* Assemble `dist/halex-prod/` : sources, `Dockerfile`, `docker-compose.yml`, `Caddyfile` et `INSTALL.txt` (sans `.env`, sans volume, sans `node_modules`).

## Lancer sur l'hôte

Copie le contenu de `dist/halex-prod/` dans le dossier du projet sur l'hôte (en conservant le `.env` existant), puis :

```bash
docker compose up -d --build   # 1er déploiement ou mise à jour
```

* **Image :** build multi-stage sur `node:22-slim` (glibc requis pour `better-sqlite3`) ; l'interface Vite est compilée durant le build, seules les dépendances de production sont conservées ; le processus tourne sous l'utilisateur `node`, expose le port `3400` et dispose d'un healthcheck sur `GET /healthz`.
* **Reverse proxy :** Caddy gère automatiquement les certificats Let's Encrypt (challenge HTTP-01 sur le port 80) et redirige `https://<domaine>/halex/` (ainsi que `/halex/mcp`) vers `halex:3400` en **retirant le préfixe `/halex`** (le port 3400 n'est pas exposé ; les ports 80 et 443 sont redirigés sur le routeur). `HALEX_TRUST_PROXY=true` est défini dans `docker-compose.yml`.
* **Persistance :** les deux bases SQLite (réelle et brouillon) vivent dans le volume nommé `halex_data` monté sur `/data` (`HALEX_DB_PATH=/data/halex.db`, `HALEX_MOCK_DB_PATH=/data/halex-mock.db`), initialisé par l'image (`node:node`), sans bind-mount.
* **Points d'entrée :**
  * `https://<domaine>/halex/` → UI Coach + API privée ;
  * `https://<domaine>/halex/mcp` → MCP Streamable HTTP (si activé).
* **MCP STDIO :** le serveur MCP en mode STDIO n'est pas exécuté dans le conteneur web : il est lancé directement par l'agent (ex. Hermes) avec le même `.env` et un accès au même dossier de données.
* **Mise à jour :** `npm run package:prod`, copie sur l'hôte, puis `docker compose up -d --build`.
* **Purge complète :** `docker volume rm -f halex_data` (et `caddy_data` si besoin de régénérer le TLS), puis `docker compose up -d --build`. ⚠️ Ne change **jamais** `HALEX_MASTER_KEY` sur une base existante : tous les identifiants chiffrés deviennent indéchiffrables.
* **Sauvegarde :** `docker compose exec halex npm run backup:db` produit un instantané cohérent (`VACUUM INTO`, WAL repliée, vérification d'intégrité) dans `/data/backups/halex-AAAAMMJJ-HHMMSS.db`. Récupération : `docker compose cp halex:/data/backups/<fichier> <dossier-hôte>/`.
* **Réinitialiser le brouillon (dans le conteneur) :** `docker compose exec halex npm run mock:reset` (voir [mock.md](features/mock.md)).

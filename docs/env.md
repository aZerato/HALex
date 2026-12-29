# Variables d'Environnement

Toutes les variables `HALEX_*` sont documentées ici — source unique de vérité. Les autres documents ([architecture.md](architecture.md), [dev.md](dev.md), [config.md](config.md), features/…) y renvoient au lieu de répéter la liste.

## Sécurité & journal

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `HALEX_MASTER_KEY` | — (générée au 1er lancement) | Clé secrète de 32 octets (hex ou base64) qui chiffre tous les secrets en base (AES-256-GCM, `src/crypto/vault.ts`). Si absente, HALex en génère un fichier en permission `600` au premier lancement. ⚠️ Ne **jamais** la changer sur une base existante : tous les secrets stockés deviennent indéchiffrables. |
| `HALEX_LOG_LEVEL` | `info` | Niveau de logs Fastify (`info`, `error`, `silent`…). |

## Serveur

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `HALEX_PORT` | `3400` | Port TCP de l'interface Coach et de l'API privée. |
| `HALEX_HOST` | `127.0.0.1` | Interface d'écoute (`0.0.0.0` sous Docker). |
| `HALEX_MCP_HTTP_ENABLED` | `false` | `true` : expose le serveur MCP en Streamable HTTP sur `/mcp` (voir [mcp.md](features/mcp.md)). |
| `HALEX_TRUST_PROXY` | `false` | `true` derrière un reverse proxy (Caddy) : permet de lire `X-Forwarded-For` et de marquer les cookies `Secure`. |

## Bases de données

| Variable | Défaut | Rôle |
| --- | --- | --- |
| `HALEX_DB_PATH` | `./data/halex.db` | Base SQLite réelle (Drizzle). |
| `HALEX_MOCK_DB_PATH` | `./data/halex-mock.db` | Base SQLite utilisée en mode brouillon (voir [mock.md](features/mock.md)). |

## Mode brouillon (sandbox en mémoire)

`HALEX_MOCK_NOLIO`, `HALEX_MOCK_TRAINHEROIC`, `HALEX_MOCK_GARMIN`, `HALEX_MOCK_QUICKCOACH` (`true`/`false`, indépendantes par source) : chacune active la fausse API en mémoire de la source correspondante (zéro requête réseau). Dès qu'au moins une est active, l'application et le MCP basculent sur `HALEX_MOCK_DB_PATH` sans jamais polluer la base réelle. Détail : [mock.md](features/mock.md).

## Authentification & premier lancement

* `HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` — requis **uniquement** au premier lancement (base vide) pour créer le premier administrateur ; ne sont plus lues ensuite (peuvent être retirées du `.env`). Voir [data_model.md](data_model.md) §5.
* `HALEX_MCP_COACH` *(optionnel)* — nom d'utilisateur du coach utilisé en **mode MCP STDIO** (un processus = un coach) ; inutile en HTTP, où la clé Bearer identifie le coach. Voir [mcp.md](features/mcp.md) §2.

## Déploiement

* `HALEX_DEPLOY_HOST` — domaine public, uniquement dans `.env.prod` (jamais dans Git). Sert à générer le `Caddyfile`. Voir [deploy.md](deploy.md).

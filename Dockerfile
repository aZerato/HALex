# HALex — image de production (auto-hébergement local).
#
# Base `node:22-slim` (Debian, glibc) volontairement : `better-sqlite3` est un
# module NATIF — les prebuilds officielles couvrent glibc (x64/arm64) ;
# sur Alpine/musl il faudrait compiler (toolchain C++) — évité ici.
#
# Stages : build (UI Vite) → prod (app Node + UI servie, non-root).

FROM node:22-slim AS build
WORKDIR /app

# Toolchain C++ UNIQUEMENT dans ce stage : `better-sqlite3` (module natif)
# embarque des prebuilds glibc, mais si le téléchargement est indisponible,
# il recompile — il faut alors python3 + make + g++. La prod reste slim.
RUN apt-get update && apt-get install -y --no-install-recommends \
        python3 make g++ ca-certificates \
    && rm -rf /var/lib/apt/lists /var/cache/apt/archives

# Dépendances d'abord (cache par couche) — `npm ci` reproductible via le lock.
COPY package.json package-lock.json ./
RUN npm ci

# Code + build de l'UI Coach (Vite → `src/web/ui/dist`, servi par Fastify).
COPY . .
RUN npm run build

# On ne garde que les deps de production (tsx = loader TS du runtime `npm start`).
RUN npm prune --omit=dev

# --- Production -----------------------------------------------------------
FROM node:22-slim
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/package.json ./package.json
COPY --from=build /app/src ./src
# Scripts de l'exploitant (ex. backup de base — `npm run backup:db`).
COPY --from=build /app/scripts ./scripts

# Données SQLite (instance réelle + brouillon, WAL inclus) : `/data`.
# Ce `chown` est CE QUI FAIT MARCHER le volume nommé du compose : au
# premier usage, Docker initialise le volume `halex-data` avec l'entrée
# d'image `/data` — dont la propriété (`node:node`) — et le container
# (user `node`) y écrit ses bases sans friction. (Un bind-mount `./data`
# auto-créé par Docker serait root:root → « unable to open database file ».)
# Les chemins de bases viennent de l'env (`HALEX_DB_PATH` /
# `HALEX_MOCK_DB_PATH`), posés par le compose sur `/data/…`.
RUN mkdir -p /data && chown -R node:node /data

USER node
EXPOSE 3400
VOLUME /data

# Liveness : `GET /healthz` (ajoutée pour le container — aucune donnée).
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3400/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["npm", "run", "start"]

# HALex

Agrégateur de coaching **local / auto-hébergé** + **pare-feu de confidentialité** +
serveur **MCP / API**. Un coach relie ses plateformes d'entraînement
(**Nolio**, **TrainHeroic** — et d'autres sources futures), rattache les comptes
extérieurs d'un athlète sous un seul pseudonyme opaque (`ATH-XXX`), et expose
à un agent IA (Claude, Hermes Agent, LLM local) des données sportives
**anonymisées et gouvernées par champ** — jamais de nom réel, d'identifiant
externe, de GPS ni de secret.

- **Zone 1 (cœur privé)** : credentials chiffrées (AES-256-GCM, clé
  `HALEX_MASTER_KEY`), noms réels, notes, payloads bruts.
- **Zone 2 (MCP / API)** : lecture/écriture **ciblée** (planification,
  passthrough) — chaque réponse traverse le filtre
  (`src/privacy/filter.ts`, `src/privacy/scrub.ts`).

Docs de référence : `docs/architecture.md`, `docs/data_model.md`,
`docs/features/confidentiality_proxy.md`, `docs/features/coach_ui.md`,
`docs/features/mcp.md`.

---

## Lancement local (dev)

**Prérequis :** Node.js ≥ 20 (global `fetch` + Web Crypto).

```bash
npm install
cp .env.example .env       # puis éditer .env
npm start                  # UI Coach + API sur 127.0.0.1:3400
```

- `npm run dev` — watch mode.
- `npm run typecheck` / `npm test` (unit) / `npm run e2e` / `npm run build` —
  la **suite verte** attendue : typecheck 0 erreur, unit 68/68, E2E 0 KO,
  build OK.

### Mode brouillon (développement sans comptes réels)

`HALEX_MOCK_NOLIO=true` / `HALEX_MOCK_TRAINHEROIC=true` (clés
**indépendantes** par source) activent la fausse API **en mémoire** (zéro
réseau) : les écritures d'agent y sont appliquées (état **gable**, éphémère),
et l'app (et le MCP) opèrent sur l'instance brouillon dédiée
(`HALEX_MOCK_DB_PATH`) — les artefacts de brouillon ne polluent **jamais**
l'instance réelle. `npm run mock:reset` ré-initialise l'instance brouillon.

### Bootstrap (1er lancement UNIQUEMENT — base vide)

`HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` sont **requis** au 1er
lancement (sinon **refus de démarrage**) : ils créent le 1er **admin pur**
(gère les coachs, **aucune** donnée à lui — ses onglets sont « Ma sécurité »
et « Administration »). Après le 1er lancement, les comptes vivent dans la
base : ces env ne sont **plus** lus (supprimables).

Chaque **coach** est créé **par l'admin** (UI « Administration ») : il reçoit
**sa** clé MCP Bearer + **son** TOTP, générés à la création et affichés
**une seule fois** (jamais re-chargeables). Pas de MFA pour l'admin, pas de
clé MCP pour l'admin.

---

## MCP

Deux transports, **mêmes** outils, **même** pare-feu scopé au coach :

- **Streamable HTTP** : `HALEX_MCP_HTTP_ENABLED=true` → `POST /mcp`. La
  **clé Bearer EST l'identité du coach** (résolution par SHA-256) : la clé du
  coach A ne voit que les `ATH-XXX` de A (référentiel, politique de champs,
  passthrough compris).
- **STDIO** : `npm run mcp` (lancement local par Claude Desktop / Hermes
  Agent / OpenCode). Le processus **représente UN coach**, sélectionné par
  `HALEX_MCP_COACH` (username) :
  - posée ⇒ ce coach (refus s'il est introuvable/désactivé) ;
  - absente + **exactement 1** coach actif ⇒ sélection implicite ;
  - absente + **plusieurs** coachs ⇒ **refus de démarrage** (message clair) —
    à poser après la 1re création de coach.
  - Hygiène : `stdout` est **strictement** réservé aux frames JSON-RPC.

Outils : lectures (`halex_list_athletes`, `halex_get_workouts`,
`halex_get_metrics`, `halex_get_privacy_manifest`, `halex_get_training_history`), bibliothèque
(`halex_search_exercises`), écriture documentée
(`halex_plan_workout` — TEXTE ou STRUCTURÉE ; `halex_platform_call` —
passthrough natif, cible **imposée** par HALex). Séances, métriques et historique : lecture **LIVE** (aucune copie locale). Voir `docs/features/mcp.md`.

---

## Préparer le package de déploiement

Le **domaine public** (DDNS) n'est **pas** commité : il vit UNIQUEMENT
dans `.env.prod` (`HALEX_DEPLOY_HOST` — gitignored ; cf
`.env.prod.example`). Le `Caddyfile` est **généré** depuis
`Caddyfile.template` :

```bash
npm run package:prod
```

- lit `HALEX_DEPLOY_HOST` dans `.env.prod` (refus si invalide) ;
- génère le `Caddyfile` (racine du repo + dans le package) ;
- assemble **`dist/halex-prod/`** : source + `Dockerfile` +
  `docker-compose.yml` + `Caddyfile` + `INSTALL.txt` — **pas** de `.env`,
  **pas** de volume, **pas** de `node_modules`.

## Déploiement (Docker + Caddy)

**Le copier-coller est à toi** : le contenu de `dist/halex-prod/` vers le
dossier du projet sur l'hôte de déploiement (le `.env` y reste tel quel),
puis :

```bash
docker compose up -d --build   # 1re fois ou MAJ
```

- **Caddy** est le seul frontal : Let's Encrypt **auto** (challenge HTTP-01
  port 80), proxy → `halex:3400` ; le port 3400 **n'est pas** publié. Le modem
  redirige 80 + 443 vers l'hôte. `HALEX_TRUST_PROXY=true` est posé par
  `docker-compose` (X-Forwarded-For + cookie `Secure`) — rien à faire dans
  `.env`.
- **Bases** : volume nommé `halex_data` (les 2 instances SQLite + WAL) —
  initialisé **par l'image** (chown `node:node`) ; pas de bind-mount.
- **Entrées** (le `Caddyfile` porte le domaine) :
  - `https://<domaine>/halex/` → UI Coach + API privée ;
  - `https://<domaine>/halex/mcp` → MCP Streamable HTTP (si
    `HALEX_MCP_HTTP_ENABLED=true`).
- **MAJ du code** : `npm run package:prod` (regénère `Caddyfile` +
  `dist/halex-prod/`), copier le package sur l'hôte, puis
  `docker compose up -d --build` (le build embarque le code).
- **Base FRAÎCHE (purg)** : `docker volume rm -f halex_data` (+ `caddy_data`
  pour repartir le TLS) puis `docker compose up -d --build`. ⚠️
  `HALEX_MASTER_KEY` est à **NE JAMAIS changer** une fois en service : elle
  déchiffre les credentials stockées — une base purgée + même clé =
  redémarrage propre ; changer de clé sans purger = credentials
  indéchiffrables.
- **Backup de la base** : `docker compose exec halex node
  scripts/backup-db.mjs` (ou `npm run backup:db`) — snapshot cohérent
  `VACUUM INTO` (sûr **même si le service tourne**, WAL repliée dans le
  fichier) → `/data/backups/halex-AAAAJJJJ-HHMMSS.db` (+ `integrity_check`).
  Récupérer sur l'hôte : `docker compose cp halex:/data/backups/<fichier>
  <dossier-hôte>/`.

---

## Arborescence (points d'entrée)

```
src/app.ts               # UI Coach + API privée + /mcp (HTTP)
src/mcp-stdio.ts        # point d'entrée MCP STDIO (1 processus = 1 coach)
src/mcp/server.ts       # outils MCP (Zone 2)
src/planner.ts          # planification (ÉCRITURE) — résout l'opaque (Zone 1)
src/passthrough.ts      # passthrough natif — cible imposée + réponse épurée
src/connectors/         # connecteurs (nolio, trainheroic, mock) + registry
src/privacy/            # filtre + épureur (frontière Zone 2)
src/web/ui/             # UI Coach (React + Vite + Tailwind)
```

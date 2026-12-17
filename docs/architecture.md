# Architecture Technique — HALex

## 1. Vision & Positionnement
**HALex** est une application locale / auto-hébergée conçue comme un **sas de confidentialité et d'agrégation multi-plateformes** pour coach sportif. **Multi-coach (tenancy)** : un déploiement héberge plusieurs coachs **entièrement isolés** (chacun porte son référentiel `ATH-XXX`, ses connexions Nolio/TrainHeroic, ses politiques, SA clé MCP Bearer, SON OTP TOTP) — gérés par un **admin pur** qui ne voit que les comptes et des compteurs (jamais les données). L'isolation est **structurelle** (colonne `coach_id` + FK CASCADE, instances pare-feu/planification/passthrough **construites** par `coach_id`) : pas de « filtre oublié » possible.

1. **Zéro changement pour les athlètes :** ils continuent d'utiliser leurs plateformes habituelles (**Nolio**, **TrainHeroic**, et d'autres sources à venir).
2. **Unification des comptes sous pseudonyme :** dans l'interface privée HALex, le coach relie les comptes externes d'un athlète sous un identifiant opaque (`ATH-042`) et un pseudo (*Faucon*).
3. **Pare-feu de confidentialité :** les données personnelles identifiantes (PII), traces GPS et secrets API sont bloqués structurellement. Les champs sensibles (commentaires libres, poids, santé/biométrie) sont **masqués par défaut** et déblocables champ par champ par le coach avec avertissement explicite.
4. **Exposition MCP & API anonymisée :** un agent IA (**Claude**, **Hermes Agent**, ou un **LLM local**) interroge HALex par pseudo et par source (ex. *« les séances TrainHeroic de ATH-042 »*) sans jamais accéder à l'identité réelle. HALex est **juste là pour l'anonymisation** : au-delà des lectures gouvernées, le passthrough natif (`halex_platform_call`) laisse l'agent piloter l'API **complète** des plateformes (structure d'entraînement, pace/zone/RPE, récurrence, `dry_run`…) — la cible est imposée par HALex, la réponse est épurée avant de franchir.

---

## 2. Architecture en Deux Zones Étanches

```text
[Sources : Nolio, TrainHeroic, futures plateformes...]
         │  (Identifiants / Tokens chiffrés AES-256-GCM)
         ▼
┌────────────────────────────────────────────────────────────────┐
│  ZONE 1 : CŒUR PRIVÉ HALex (Local / Auto-hébergé)              │
│  • Coffre-fort de connexions plateformes                       │
│  • Référentiel privé : Nom réel <-> ATH-042 (Pseudo) <-> Comptes│
│  • Lecture LIVE des séances/métriques (pas de copie locale)      │
│  • Registre de gouvernance champ par champ (Opt-in + Warning)  │
└───────────────────────────────┬────────────────────────────────┘
                                │
                    [ Privacy Firewall / Filter ]
          (Supprime PII, GPS, IDs externes & champs masqués)
                                │
                                ▼
┌────────────────────────────────────────────────────────────────┐
│  ZONE 2 : COUCHE D'EXPOSITION ANONYMISÉE (MCP + API Locale)    │
│  • Serveur MCP (STDIO & Streamable HTTP)                       │
│  • API REST locale lecture seule (optionnelle)                 │
│  • Ne connaît que ATH-042, le pseudo et les champs autorisés   │
└───────────────────────────────┬────────────────────────────────┘
                                │
                                ▼
               [ Claude / Hermes Agent / LLM Local ]
                                 │
┌───────────────────────────────────────────────────────────────────┐
│ Écritures documentées (exceptions à la lecture seule)             │
│ • halex_plan_workout : planification ciblée (corps normalisé) —   │
│   Planner : ATH-XXX → comptes liés + déchiffre en Zone 1.         │
│ • halex_platform_call : PASSTHROUGH NATIF — l'agent pilote l'API  │
│   complète (workout, pace/zone/RPE, récurrence, dry_run) ; le     │
│   gateway impose la cible, la réponse est ÉPURÉE (PII/GPS/tokens/ │
│   politique) avant Zone 2 ; chaque appel est audité               │
│   (passthrough_audit).                                            │
│ Jamais d'ID externe, de nom réel ni de secret ; les autres        │
│ écritures restent hors MCP (UI Coach / API 127.0.0.1).            │
└───────────────────────────────────────────────────────────────────┘
```

**Multi-coach :** le pare-feu est **par coach** — `PrivacyFilter`,
`Planner` et `PassthroughGateway` sont **construits pour un `coach_id`**
(session UI, ou la clé MCP Bearer qui IDENTIFIE le coach en HTTP, ou
`HALEX_MCP_COACH` en STDIO). La clé Bearer du coach A ne voit que les
`ATH-XXX` de A ; le compte propre (self) de B est LA connexion de B.
L'admin pur ne possède aucune instance : il gère les comptes.

---

## 3. Stack Technique
- **Runtime :** Node.js >= 20, TypeScript strict (ESM).
- **Backend & API :** Fastify (serveur local pour l'UI Coach, vérification de connexions et API REST anonymisée).
- **Serveur MCP :** `@modelcontextprotocol/sdk` supportant `StdioServerTransport` (lancement local direct par Claude Desktop / Hermes) et `StreamableHTTPServerTransport` (connexion HTTP locale/réseau privé).
- **Base de données :** SQLite (`better-sqlite3`) + `drizzle-orm` (fichier local `data/halex.db`).
- **Sécurité & Validation :** `zod` pour la validation des schémas, `node:crypto` (AES-256-GCM) pour le chiffrement des accès plateformes.
- **Interface Coach :** React + Vite + Tailwind CSS (servie localement par Fastify en production).

---

## 4. Arborescence du Projet

```text
halex/
├── AGENTS.md
├── docs/
│   ├── architecture.md
│   ├── data_model.md
│   └── features/
│       ├── confidentiality_proxy.md  # Contrat PlatformConnector + pare-feu
│       ├── coach_ui.md              # Espace Coach (connexions, liaison, gouvernance)
│       └── mcp.md                   # Serveur MCP & API anonymisée (Zone 2)
├── src/
│   ├── index.ts                      # Point d'entrée principal (App Web/API + MCP HTTP optionnel)
│   ├── app.ts                        # Assemblage Fastify : UI statique + API privées scopées + /mcp
│   ├── coaches.ts                    # CoachService : comptes, login, clé MCP (SHA-256), OTP, garde
│   ├── planner.ts                    # Planification : résolution opaque→comptes liés (écriture, Zone 1, scopée)
│   ├── passthrough.ts                # Gateway passthrough natif : cible imposée + réponse épurée (scopée)
│   ├── mcp-stdio.ts                  # Point d'entrée dédié MCP STDIO (stdout strictement JSON-RPC)
│   ├── config.ts                     # Chargement & validation Zod (.env, HALEX_MASTER_KEY, bootstrap)
│   ├── config-loader.ts              # Accès paresseux au config partagé
│   ├── mock-reset.ts                 # Ré-initialisation de l'instance brouillon
│   ├── auth/
│   │   ├── password.ts               # scrypt natif (`saltHex:hashHex`)
│   │   ├── totp.ts                   # TOTP RFC 6238 (génération/vérif, fenêtre ±1)
│   │   ├── session.ts                # Sessions UI en mémoire (12 h glissantes) — porte {coachId, isAdmin}
│   │   └── cookies.ts                # Cookie `halex_session` (parse/serialize)
│   ├── crypto/
│   │   └── vault.ts                  # Chiffrement/déchiffrement AES-256-GCM (credentials + secrets TOTP)
│   ├── db/
│   │   ├── schema.ts                 # Schéma Drizzle SQLite (coaches + tenancy `coach_id`)
│   │   ├── client.ts                 # Ouverture SQLite + création idempotente des tables
│   │   └── migrate.ts                # Bootstrap 1er admin (pur) — version fraîche, PAS de migration
│   ├── connectors/
│   │   ├── contract.ts               # Interface PlatformConnector + FieldManifest déclaratif
│   │   ├── registry.ts               # Registre extensible des connecteurs disponibles
│   │   ├── mock.ts                   # Fixtures déterministes (semis du brouillon)
│   │   ├── mock-state.ts             # État brouillon en mémoire : gérable (ajout/suppr.), éphémère
│   │   ├── nolio/                    # Connecteur Nolio + manifeste de champs
│   │   └── trainheroic/              # Connecteur TrainHeroic (SDK officiel @trainheroic-unofficial — e-mail + mot de passe)
│   ├── sync/
│   │   └── orchestrator.ts           # Vérification de connexion (comptes) — lecture LIVE, sans copie
│   ├── privacy/
│   │   ├── policy-service.ts         # Règles par coach (global + surcharge athlète) + audit + graine par coach
│   │   ├── filter.ts                 # Pare-feu : pseudonymisation + allowlist avant Zone 2 (scopée par coach)
│   │   └── scrub.ts                  # Épureur JSON récursif du passthrough (PII/GPS/secrets/opaque)
│   ├── mcp/
│   │   ├── server.ts                 # Définition des outils MCP (lecture + 2 écritures documentées)
│   │   ├── format.ts                 # Réponses MCP (texte JSON / erreurs)
│   │   └── tools/
│   │       ├── athletes.ts            # halex_list_athletes
│   │       ├── workouts.ts            # halex_get_workouts (par source, summaryOnly, LIVE)
│   │       ├── metrics.ts             # halex_get_metrics + halex_get_privacy_manifest
│   │       ├── history.ts             # halex_get_training_history (TH, 3 kinds, LIVE)
│   │       ├── library.ts             # halex_search_exercises (bibliothèque TH)
│   │       ├── plans.ts               # halex_plan_workout (planification ciblée)
│   │       └── platform.ts            # halex_platform_call (passthrough natif)
│   └── web/
│       └── ui/                       # Application Coach (React + Vite + Tailwind)
│                                       #   Login + Connexions + Athlètes + Privacy + Ma sécurité + Admin
├── tests/
│   ├── vault.test.ts                 # AES-256-GCM : roundtrip, IV, refus clé erronée
│   ├── privacy-filter.test.ts        # Tests stricts anti-fuite PII / GPS / champs masqués (par coach)
│   ├── scrub.test.ts                 # Épureur passthrough : PII/GPS/secrets/opaque
│   ├── session.test.ts               # Sessions UI : {coachId, isAdmin}, expiration glissante
│   ├── totp.test.ts                  # TOTP : codes, fenêtre, secrets
│   ├── connectors.test.ts            # Tests de normalisation par connecteur
│   ├── sync.test.ts                  # Vérification (comptes) + lectures LIVE du pare-feu (mock)
│   ├── mock-state.test.ts            # État brouillon : gérable, éphémère, clé par source
│   ├── mock-reset.test.ts            # Ré-initialisation de l'instance brouillon
│   └── nolio-v2.test.ts              # Intégration API v2 réelle (émulation HTTP locale 127.0.0.1)
├── e2e-e2e.ts                        # E2E bout-en-bout (mock) : bootstrap, multi-coach, isolation, MCP, bootstrap frais + auth
├── Dockerfile / docker-compose.yml / Caddyfile   # Déploiement (Caddy TLS Let's Encrypt, volume /data)
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 5. Variables d'Environnement (`.env`)
- `HALEX_MASTER_KEY` : Clé secrète (32 octets hex/base64) utilisée pour chiffrer les identifiants/tokens des plateformes dans SQLite. Si absente au premier lancement, une clé aléatoire est générée et écrite dans `.env` (mode 600).
- `HALEX_DB_PATH` : Chemin vers la base SQLite de l'instance **réelle** (défaut : `./data/halex.db`).
- `HALEX_MOCK_DB_PATH` : Chemin vers la base SQLite de l'instance **brouillon** dédiée (défaut : `./data/halex-mock.db`).
- `HALEX_PORT` : Port HTTP local de l'interface Coach & API (défaut : `3400`).
- `HALEX_HOST` : Interface de bind (défaut : `127.0.0.1` — auto-hébergement locale).
- `HALEX_MCP_HTTP_ENABLED` : `true|false` pour exposer `/mcp` en Streamable HTTP sur le serveur local.
- `HALEX_MOCK_NOLIO` : `true|false` — clé d'activation INDÉPENDANTE du brouillon Nolio (fausse API en mémoire, zéro réseau).
- `HALEX_MOCK_TRAINHEROIC` : `true|false` — clé d'activation INDÉPENDANTE du brouillon TrainHeroic.

  Brouillon = fausse API en mémoire **gable et éphémère** : une commande
  d'agent (`halex_plan_workout`, ou passthrough `POST`/`DELETE` Nolio) la
  modifie, la lecture LIVE suivante la voit ; un redémarrage re-sème les
  fixtures (rien n'est persisté). Le brouillon ne s'active QUE par ces clés
  (autorité UNIQUE). **Deux instances SQLite** : au moins une clé ON ⇒
  l'app ET le MCP opèrent sur l'instance brouillon dédiée
  (`HALEX_MOCK_DB_PATH`, sandbox) ; sinon sur `HALEX_DB_PATH` (réelle) —
  les artefacts de brouillon (connexions `mock://…` « Activer le brouillon
  », comptes, fiches, séances) ne polluent JAMAIS l'instance réelle.
  `mock://` reste refusé (400) à la création quand la clé de la source est
  off ; `npm run mock:reset` ré-initialise l'instance brouillon au besoin
  (fichier supprimé — base vide + fixtures re-semés au redémarrage) ; l'UI
  affiche une bande « instance brouillon » et marque les connexions
  BROUILLON / OFFICIELLE.
- `HALEX_LOG_LEVEL` : Niveau de journalisation Fastify (`info`, `error`, `silent`…).
- **Bootstrap multi-coach (1er lancement UNIQUEMENT) :** l'auth est
  **toujours active** (il y a toujours au moins un admin) ; l'UI exige
  username + mot de passe + code TOTP (le champ TOTP est toujours saisi,
  ignoré si le compte n'a pas de MFA — pas de fuite « qui a MFA »).
  - `HALEX_ADMIN_USERNAME` + `HALEX_ADMIN_PASSWORD` : le 1er **admin**
    (pur — gère les coachs, **aucune** donnée à lui). **Requis** au 1er
    lancement (base vide) — sinon **refus de démarrage** (pas de mode dev).
    Après le 1er lancement, les comptes vivent dans la base : ces env ne
    sont PLUS lus (supprimables du `.env`).
  - **Nouveaux coachs** : créés par l'admin (UI « Administration ») —
    mot de passe posé par l'admin, secret TOTP + clé MCP **générés** et
    affichés UNE SEULE FOIS (jamais re-chargeables) — full version
    fraîche, PAS de migration legacy / « héritier ».
- `HALEX_MCP_COACH` (**optionnel**) : username du coach que le processus
  **MCP STDIO** représente : posée ⇒ ce coach (refus s'il est
  introuvable/désactivé) ; absente + exactement **1** coach actif ⇒
  sélection implicite ; absente + **plusieurs** coachs actifs ⇒ **refus de
  démarrage** (message clair). Sans effet sur le MCP HTTP (la clé Bearer y
  identifie le coach).
- `HALEX_TRUST_PROXY` : `true` quand Caddy (reverse proxy TLS) est devant
  l'app — `req.ip` lit `X-Forwarded-For` (le rate-limiter du login voit le
  vrai client) et le cookie de session gagne le drapeau `Secure` derrière
  le proxy. Posé par le compose (l'entrée publique EST Caddy).

## 6. Déploiement (Docker)
* **Image** (`Dockerfile`) : multi-stage sur `node:22-slim` (Debian/glibc —
  `better-sqlite3` est un module **natif** : ses prebuilds officielles
  couvrent glibc x64/arm64 ; on n'utilise PAS Alpine/musl qui forcerait la
  compilation C++). L'UI Vite est **construite dans l'image** (build stage),
  puis `npm prune --omit=dev` ne garde que les deps de production
  (`tsx` = loader TS du runtime `npm start`).
* **Processus** : non-root (user `node`), `EXPOSE 3400`, healthcheck natif
  sur `GET /healthz` (route ajoutée pour le container — aucune donnée).
* **Données** : volume **nommé** `halex-data` posé sur `/data` = les deux
  instances SQLite (réelle + brouillon, fichiers WAL inclus). Le compose
  pose `HALEX_DB_PATH=/data/halex.db` et
  `HALEX_MOCK_DB_PATH=/data/halex-mock.db` (prioritaire sur l'env hôte).
  Volume **nommé** `data` (nom complet `halex_data` avec le préfixe projet)
  posé sur `/data`, pas de bind-mount `./data` : au 1er usage, Docker
  l'initialise **par l'image** — dont le `/data` est `chown node:node` —
  donc le container (user `node`) y écrit toujours, quel que soit l'hôte ;
  un bind-mount auto-créé par Docker serait `root:root` →
  « unable to open database file ». Inspection / sauvegarde des fichiers :
  `docker run --rm -v halex_data:/d alpine ls -ln /d` (exporter vers un
  dossier via un conteneur temporaire au besoin). Alternative bind-mount
  transparente (dossier dans le projet) : chown du dossier au uid de
  l'user `node` de l'image (1000) **avant** le 1er lancement
  (`docker run --rm -v ./data:/d alpine chown -R 1000:1000 /d`).
* **Secrets** : `HALEX_MASTER_KEY` + clés de brouillon + **env de
  bootstrap** (`HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD`)
  viennent du `.env` de l'hôte via `env_file` (JAMAIS dans l'image — cf
  `.dockerignore`). Le 1er lancement **refuse de démarrer** sans
  `HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` ; après, les comptes
  vivent dans la base (ces env ne sont plus lus).
  `HALEX_HOST=0.0.0.0` est imposé par le compose (le défaut code est
  `127.0.0.1`).
* **Entrée publique & TLS** (`Caddyfile`, service `caddy` du compose) :
  Caddy gère le **Let's Encrypt** du domaine de déploiement **tout seul**
  (demande + renouvellement ~30 j avant, challenge HTTP-01 sur le port 80)
  et proxy `https://<domaine>/halex/…` → `halex:3400`. Le `Caddyfile` est
  **GÉNÉRÉ** (pas commité) par `npm run package:prod`
  (`scripts/package-prod.mjs`) depuis `Caddyfile.template`, le domaine
  venant de `HALEX_DEPLOY_HOST` dans `.env.prod` (gitignored — le SEUL
  endroit où le domaine vit).
  (préfixe `/halex` **retiré** avant le proxy — l'app reste « à la
  racine », la racine du domaine reste libre ; un redirect 308 `/halex`
  → `/halex/` impose le slash final que la résolution relative des
  assets exige). La clé privée ne rentre JAMAIS dans le conteneur HALex
  (elle vit dans le volume `caddy_data` de Caddy). Le modem redirige
  **80 + 443** vers l'hôte ; le port 3400 n'est plus publié.
  DDNS-friendly : le cert suit le **domaine**, pas l'IP — rien à
  re-copier quand l'IP publique bouge. Un **seul** composant détient le
  cert du domaine (pas un autre conteneur, pas d'autre reverse proxy).
* **Lancement** : `docker compose up -d --build` (package préparé par
  `npm run package:prod`) — l'entrée publique est Caddy :
  `https://<domaine>/halex/` (UI + API) et `https://<domaine>/halex/mcp`
  (si `HALEX_MCP_HTTP_ENABLED=true`). Le MCP **STDIO** ne vit pas dans ce
  container : il est lancé par l'agent (ex. Hermes) avec le MÊME `.env` et
  accès au MÊME `data` (volume partagé s'il tourne aussi sur le même hôte) — il
  opère donc sur la MÊME instance que l'app web (même sélecteur) et
  **représente UN coach** : `HALEX_MCP_COACH=<username>` (absente +
  exactement 1 coach actif ⇒ implicite ; absente + plusieurs ⇒ refus de
  démarrage).
* **Brouillon dans le container** : `docker compose exec halex npm run mock:reset`
  ré-initialise l'instance brouillon (fichier supprimé ; base vide +
  fixtures re-semés au redémarrage) — l'instance réelle n'est jamais touchée.
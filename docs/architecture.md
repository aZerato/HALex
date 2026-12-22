# Architecture Technique — HALex

## 1. Vision & Positionnement

**HALex** est une application locale / auto-hébergée conçue comme un **sas de confidentialité et d'agrégation multi-plateformes** pour coach sportif.

* **Multi-coach isolé :** un déploiement peut héberger plusieurs coachs totalement étanches. Chacun possède son propre référentiel `ATH-XXX`, ses connexions plateformes, ses politiques de confidentialité, sa clé MCP (Bearer) et son 2FA (TOTP). L'administrateur gère uniquement les comptes et des compteurs globaux, sans jamais voir les données des athlètes. L'isolation est structurelle (`coach_id` + clés étrangères en cascade, instances `PrivacyFilter` / `Planner` / `PassthroughGateway` instanciées par `coach_id`).
* **Zéro changement pour les athlètes :** ils continuent d'utiliser leurs plateformes habituelles (**Nolio**, **TrainHeroic**, **Garmin**, et d'autres à venir).
* **Unification des comptes sous pseudonyme :** le coach associe les comptes externes d'un athlète sous un identifiant opaque (`ATH-042`) et un pseudo (*Faucon*).
* **Pare-feu de confidentialité :** les données personnelles identifiantes (PII), traces GPS et secrets API sont bloqués structurellement. Les champs sensibles (commentaires libres, poids, santé/biométrie) sont **masqués par défaut** et déblocables champ par champ par le coach avec avertissement explicite.
* **Exposition MCP & API anonymisée :** un agent IA (**Claude**, **Hermes Agent**, LLM local) interroge HALex par pseudo et par source. Au-delà des lectures filtrées, le passthrough natif (`halex_platform_call`) permet à l'agent de piloter l'API complète des plateformes (structure d'entraînement, allure/zones/RPE, récurrence, `dry_run`…).

---

## 2. Architecture en Deux Zones Étanches

```text
[Sources : Nolio, TrainHeroic, Garmin, futures plateformes...]
         │  (Identifiants / Tokens chiffrés AES-256-GCM)
         ▼
┌─────────────────────────────────────────────────────────────────┐
│  ZONE 1 : CŒUR PRIVÉ HALex (Local / Auto-hébergé)               │
│  • Coffre-fort des connexions par plateforme                    │
│  • Référentiel privé : Nom réel <-> ATH-042 (Pseudo) <-> Comptes│
│  • Lecture LIVE des séances/métriques (pas de copie locale)     │
│  • Registre de gouvernance champ par champ (Opt-in + Warning)   │
└───────────────────────────────┬─────────────────────────────────┘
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
```

### Écritures autorisées via MCP (exceptions à la lecture seule)

* **`halex_plan_workout`** : planification ciblée avec corps normalisé. Le `Planner` résout `ATH-XXX` vers les comptes liés et déchiffre les accès en Zone 1.
* **`halex_platform_call`** : passthrough natif vers l'API complète de la plateforme. Le `PassthroughGateway` impose la cible, épure la réponse (PII, GPS, tokens, politique active) avant de la renvoyer en Zone 2, et journalise chaque appel dans `passthrough_audit`.

Aucun ID externe, nom réel ni secret ne transite par le MCP. Les autres écritures restent limitées à l'interface Coach et à l'API locale.

### Isolation multi-coach

`PrivacyFilter`, `Planner` et `PassthroughGateway` sont instanciés pour un unique `coach_id` :

* En **HTTP**, il est résolu via la session UI ou la clé MCP Bearer.
* En **STDIO**, il est fixé par `HALEX_MCP_COACH`.
* L'administrateur pur ne possède aucune instance métier.

---

## 3. Stack Technique

* **Runtime :** Node.js >= 20, TypeScript strict (ESM).
* **Backend & API :** Fastify (interface Coach, vérification des connexions, API locale et endpoint `/mcp`).
* **Serveur MCP :** `@modelcontextprotocol/sdk` (`StdioServerTransport` et `StreamableHTTPServerTransport`).
* **Base de données :** SQLite (`better-sqlite3`) + `drizzle-orm` (`data/halex.db`).
* **Sécurité & Validation :** `zod`, `node:crypto` (AES-256-GCM pour les secrets, `scrypt` pour les mots de passe, TOTP RFC 6238).
* **Interface Coach :** React + Vite + Tailwind CSS (servie en statique par Fastify).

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
│       ├── coach_ui.md               # Espace Coach (connexions, liaison, gouvernance)
│       └── mcp.md                    # Serveur MCP & API anonymisée (Zone 2)
├── src/
│   ├── index.ts                      # Point d'entrée principal (App Web/API + MCP HTTP)
│   ├── app.ts                        # Assemblage Fastify : UI statique + API privées + /mcp
│   ├── coaches.ts                    # CoachService : comptes, login, clé MCP (SHA-256), OTP
│   ├── planner.ts                    # Planification ciblée (Zone 1, scopée par coach)
│   ├── passthrough.ts                # Gateway passthrough natif (cible imposée + épurage)
│   ├── mcp-stdio.ts                  # Point d'entrée MCP STDIO (stdout strictement JSON-RPC)
│   ├── config.ts / config-loader.ts  # Chargement & validation Zod (.env)
│   ├── mock-reset.ts                 # Réinitialisation de la base brouillon
│   ├── auth/                         # password.ts (scrypt), totp.ts, session.ts, cookies.ts
│   ├── crypto/vault.ts               # Chiffrement/déchiffrement AES-256-GCM
│   ├── db/                           # schema.ts, client.ts, migrate.ts (bootstrap admin)
│   ├── connectors/
│   │   ├── contract.ts / registry.ts # Interface PlatformConnector + FieldManifest
│   │   ├── mock.ts / mock-state.ts   # Fixtures déterministes et état brouillon en mémoire
│   │   ├── garmin/                   # Connecteur Garmin (clé API lecture seule + SSO e-mail+mdp + SSO « sans mot de passe » [lien temporaire, refresh_token DI, refresh silencieux], sso.ts)
│   │   ├── nolio/                    # Connecteur Nolio + manifeste de champs
│   │   └── trainheroic/              # Connecteur TrainHeroic (@trainheroic-unofficial)
│   ├── sync/orchestrator.ts          # Vérification des comptes (lecture LIVE, sans copie)
│   ├── privacy/
│   │   ├── policy-service.ts         # Règles par coach (global + surcharge athlète) + audit
│   │   ├── filter.ts                 # Pare-feu : pseudonymisation + allowlist avant Zone 2
│   │   └── scrub.ts                  # Épureur JSON récursif pour le passthrough
│   ├── mcp/
│   │   ├── server.ts / format.ts     # Définition des outils MCP et formatage JSON
│   │   └── tools/                    # athletes, workouts, metrics, history, library, plans, platform
│   └── web/ui/                       # Interface Coach (React + Vite + Tailwind)
├── tests/                            # Tests unitaires et intégration (vault, filter, scrub, auth, mock, nolio-v2, garmin)
├── e2e-e2e.ts                        # Tests E2E (multi-coach, isolation, MCP, bootstrap, auth)
├── Dockerfile / docker-compose.yml / Caddyfile.template
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 5. Variables d'Environnement (`.env`)

* **Chiffrement & serveur :**
  * `HALEX_MASTER_KEY` : clé secrète de 32 octets (hex/base64) pour chiffrer les secrets en base. Générée automatiquement en mode `600` si absente au premier lancement.
  * `HALEX_PORT` / `HALEX_HOST` : port et interface d'écoute (défaut : `127.0.0.1:3400`).
  * `HALEX_MCP_HTTP_ENABLED` : `true|false` pour exposer `/mcp` en Streamable HTTP.
  * `HALEX_TRUST_PROXY` : `true` derrière Caddy (permet de lire `X-Forwarded-For` et de marquer les cookies `Secure`).
  * `HALEX_LOG_LEVEL` : niveau de logs Fastify (`info`, `error`, `silent`…).
* **Bases de données :**
  * `HALEX_DB_PATH` : base SQLite réelle (défaut : `./data/halex.db`).
  * `HALEX_MOCK_DB_PATH` : base SQLite brouillon (défaut : `./data/halex-mock.db`).
* **Mode brouillon (sandbox en mémoire) :**
  * `HALEX_MOCK_NOLIO` / `HALEX_MOCK_TRAINHEROIC` / `HALEX_MOCK_GARMIN` : `true|false`, activent indépendamment une fausse API en mémoire (zéro requête réseau) pour simuler les lectures et écritures d'un agent.
  * Dès qu'au moins une de ces variables est active, l'application et le MCP basculent sur `HALEX_MOCK_DB_PATH` afin de ne jamais polluer la base réelle. Un redémarrage réinitialise les fixtures en mémoire (`npm run mock:reset` réinitialise le fichier SQLite brouillon).
* **Authentification & bootstrap :**
  * `HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD` : requis uniquement au premier lancement (base vide) pour créer le premier compte administrateur. Ces variables ne sont plus lues ensuite.
  * Les nouveaux coachs sont créés par l'administrateur depuis l'interface (le secret TOTP et la clé MCP générés ne sont affichés qu'une seule fois).
  * `HALEX_MCP_COACH` *(optionnel)* : nom d'utilisateur du coach utilisé en mode MCP STDIO (inutile en HTTP, où la clé Bearer identifie le coach).

---

## 6. Déploiement (Docker + Caddy)

* **Image (`Dockerfile`) :** build multi-stage sur `node:22-slim` (glibc requis pour `better-sqlite3`). L'interface Vite est compilée durant le build et seules les dépendances de production sont conservées. Le processus tourne sous l'utilisateur `node`, expose le port `3400` et dispose d'un healthcheck sur `GET /healthz`.
* **Persistance :** les deux bases SQLite (réelle et brouillon) sont stockées dans le volume Docker nommé `halex-data` monté sur `/data` (`HALEX_DB_PATH=/data/halex.db` et `HALEX_MOCK_DB_PATH=/data/halex-mock.db`).
* **Configuration :** les secrets et variables de bootstrap sont injectés via `env_file` (jamais copiés dans l'image). `HALEX_HOST=0.0.0.0` est défini dans `docker-compose.yml`.
* **TLS & Reverse Proxy (Caddy) :** Caddy gère automatiquement les certificats Let's Encrypt (ports `80` et `443`) et redirige `https://<domaine>/halex/` (ainsi que `/halex/mcp`) vers `halex:3400` en retirant le préfixe `/halex`. Le `Caddyfile` est généré par `npm run package:prod` à partir de `Caddyfile.template` et de `HALEX_DEPLOY_HOST` (`.env.prod`).
* **Lancement & MCP STDIO :** `docker compose up -d --build`. Le serveur MCP en mode STDIO n'est pas exécuté dans le conteneur web : il est lancé directement par l'agent (ex. Hermes) avec le même `.env` et un accès au même dossier de données. Pour réinitialiser le brouillon dans le conteneur : `docker compose exec halex npm run mock:reset`.
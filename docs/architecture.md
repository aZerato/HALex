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
│  • Lecture en direct des séances/métriques (pas de copie locale) │
│  • Registre de gouvernance champ par champ (Opt-in + Warning)   │
└───────────────────────────────┬─────────────────────────────────┘
                                │
                    [ Pare-feu de confidentialité ]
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
* **`halex_delete_plan`** : suppression **destructive** d'un plan QuickCoach (source `quickcoach`). Validée par le **demandeur** sur le **titre exact** (le listing `halex_list_plans`, un seul match, sinon rien n'est supprimé). Le `Planner` résout `ATH-XXX` vers le compte lié et déchiffre les accès en Zone 1.

Aucun ID externe, nom réel ni secret ne transite par le MCP. Les autres écritures (politique de confidentialité, fiches, connexions) restent limitées à l'interface Coach et à l'API locale.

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
│   ├── config.md                 # Obtention des credentials plateformes
│   ├── data_model.md
│   ├── deploy.md                 # Déploiement (Docker + Caddy)
│   ├── dev.md
│   ├── env.md                    # Variables d'environnement (source unique)
│   └── features/
│       ├── coach_ui.md           # Espace Coach (connexions, liaison, gouvernance)
│       ├── confidentiality_proxy.md  # Contrat PlatformConnector + pare-feu
│       ├── garmin.md             # Garmin : 3 modes d'auth, lien temporaire,
│       │                           #   révocation, catalogue d'exercices
│       ├── mcp.md                # Serveur MCP & API anonymisée (Zone 2)
│       ├── mock.md               # Mode brouillon (sandbox en mémoire)
│       └── quickcoach.md         # QuickCoach : capture unique du autologin_token
│                                 #   (DDP/SockJS + REST « ampt », API non-officielle)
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
│   │   ├── garmin/                   # Connecteur Garmin (clé API lecture seule + SSO e-mail+mdp
│   │   │                               #   + SSO « sans mot de passe » [lien temporaire, refresh_token
│   │   │                               #   DI, refresh silencieux], sso.ts, exercises.json embarqué)
│   │   ├── nolio/                    # Connecteur Nolio + manifeste de champs
│   │   ├── quickcoach/               # Connecteur QuickCoach (API non-officielle : DDP/SockJS
│   │   │                               #   + REST « ampt », capture unique du autologin_token)
│   │   └── trainheroic/              # Connecteur TrainHeroic (@trainheroic-unofficial)
│   ├── sync/orchestrator.ts          # Vérification des comptes (lecture en direct, sans copie)
│   ├── privacy/
│   │   ├── policy-service.ts         # Règles par coach (global + surcharge athlète) + audit
│   │   ├── filter.ts                 # Pare-feu : pseudonymisation + allowlist avant Zone 2
│   │   └── scrub.ts                  # Épureur JSON récursif pour le passthrough
│   ├── mcp/
│   │   ├── server.ts / format.ts     # Définition des outils MCP et formatage JSON
│   │   └── tools/                    # athletes, workouts, metrics, history, library, plans, platform
│   └── web/ui/                       # Interface Coach (React + Vite + Tailwind)
├── tests/                            # Tests unitaires et intégration (vault, filter, scrub, auth, mock, nolio-v2, garmin, quickcoach)
├── e2e-e2e.ts                        # Tests E2E (multi-coach, isolation, MCP, bootstrap, auth)
├── Dockerfile / docker-compose.yml / Caddyfile.template
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 5. Variables d'Environnement (`.env`)

Toutes les variables sont documentées dans [env.md](env.md) (source unique de vérité) : sécurité (`HALEX_MASTER_KEY`, `HALEX_LOG_LEVEL`), serveur (`HALEX_PORT`, `HALEX_HOST`, `HALEX_MCP_HTTP_ENABLED`, `HALEX_TRUST_PROXY`), bases (`HALEX_DB_PATH`, `HALEX_MOCK_DB_PATH`), mode brouillon (`HALEX_MOCK_*` — voir [mock.md](features/mock.md)), premier lancement (`HALEX_ADMIN_USERNAME` / `HALEX_ADMIN_PASSWORD`) et MCP STDIO (`HALEX_MCP_COACH`).

---

## 6. Déploiement (Docker + Caddy)

Voir [deploy.md](deploy.md) (source unique de vérité) : génération du package (`npm run package:prod`), `docker compose up -d --build`, TLS Let's Encrypt, volume `halex_data`, sauvegarde. Points clés : Caddy redirige `https://<domaine>/halex/` vers `halex:3400` en retirant le préfixe `/halex` ; les deux bases SQLite vivent dans le volume ; ⚠️ ne **jamais** changer `HALEX_MASTER_KEY` sur une base existante.

# Architecture Technique — HALex

## 1. Vision & Positionnement
**HALex** est une application locale / auto-hébergée conçue comme un **sas de confidentialité et d'agrégation multi-plateformes** pour coach sportif :
1. **Zéro changement pour les athlètes :** ils continuent d'utiliser leurs plateformes habituelles (**Nolio**, **TrainHeroic**, et d'autres sources à venir).
2. **Unification des comptes sous pseudonyme :** dans l'interface privée HALex, le coach relie les comptes externes d'un athlète sous un identifiant opaque (`ATH-042`) et un pseudo (*Faucon*).
3. **Pare-feu de confidentialité (conformité Loi 25 Québec) :** les données personnelles identifiantes (PII), traces GPS et secrets API sont bloqués structurellement. Les champs sensibles (commentaires libres, poids, santé/biométrie) sont **masqués par défaut** et déblocables champ par champ par le coach avec avertissement explicite.
4. **Exposition MCP & API anonymisée :** un agent IA (**Claude**, **Hermes Agent**, ou un **LLM local**) interroge HALex par pseudo et par source (ex. *« les séances TrainHeroic de ATH-042 »*) sans jamais accéder à l'identité réelle.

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
│  • Ingestion & normalisation conservant la provenance (source) │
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
        ┌─────────────────────────────────────────────────────────┐
        │ Écriture documentée (unique) : halex_plan_workout        │
        │   LLM → Zone 2 (opaque + demande) → Zone 1 : Planner     │
        │   résout ATH-XXX → comptes liés + déchiffre (Zone 1)    │
        │   → plateforme (Nolio POST /planned/trainings/).         │
        │   Réponse : opaque + récapitulatif, jamais d'ID externe │
        │   ni de nom réel. Les autres écritures restent hors MCP  │
        │   (UI Coach / API privée 127.0.0.1).                    │
        └─────────────────────────────────────────────────────────┘
```

---

## 3. Stack Technique
- **Runtime :** Node.js >= 20, TypeScript strict (ESM).
- **Backend & API :** Fastify (serveur local pour l'UI Coach, synchronisation et API REST anonymisée).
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
│       ├── confidentiality_proxy.md  # Contrat PlatformConnector + pare-feu (Loi 25)
│       ├── coach_ui.md              # Espace Coach (connexions, liaison, gouvernance)
│       └── mcp.md                   # Serveur MCP & API anonymisée (Zone 2)
├── src/
│   ├── index.ts                      # Point d'entrée principal (App Web/API + MCP HTTP optionnel)
│   ├── app.ts                        # Assemblage Fastify : UI statique + API privées + /mcp
│   ├── planner.ts                    # Planification : résolution opaque→comptes liés (écriture, Zone 1)
│   ├── mcp-stdio.ts                  # Point d'entrée dédié MCP STDIO (stdout strictement JSON-RPC)
│   ├── config.ts                     # Chargement & validation Zod (.env, HALEX_MASTER_KEY)
│   ├── config-loader.ts              # Accès paresseux au config partagé
│   ├── crypto/
│   │   └── vault.ts                  # Chiffrement/déchiffrement AES-256-GCM des credentials
│   ├── db/
│   │   ├── schema.ts                 # Schéma Drizzle SQLite
│   │   └── client.ts                 # Ouverture SQLite + création idempotente des tables
│   ├── connectors/
│   │   ├── contract.ts               # Interface PlatformConnector + FieldManifest déclaratif
│   │   ├── registry.ts               # Registre extensible des connecteurs disponibles
│   │   ├── mock.ts                   # Fixtures déterministes (mode HALEX_MOCK_CONNECTORS)
│   │   ├── nolio/                    # Connecteur Nolio + manifeste de champs
│   │   └── trainheroic/              # Connecteur TrainHeroic (OAuth client credentials)
│   ├── sync/
│   │   └── orchestrator.ts           # Synchronisation manuelle / planifiée vers SQLite
│   ├── privacy/
│   │   ├── policy-service.ts         # Règles globales et par athlète + audit Loi 25
│   │   └── filter.ts                 # Pare-feu : pseudonymisation + allowlist avant Zone 2
│   ├── mcp/
│   │   ├── server.ts                 # Définition des outils MCP (lecture + planification documentée)
│   │   ├── format.ts                 # Réponses MCP (texte JSON / erreurs)
│   │   └── tools/
│   │       ├── athletes.ts            # halex_list_athletes
│   │       ├── workouts.ts            # halex_get_workouts (par source, summaryOnly)
│   │       ├── metrics.ts             # halex_get_metrics + halex_get_privacy_manifest
│   │       └── plans.ts               # halex_plan_workout (seule écriture, exception documentée)
│   └── web/
│       └── ui/                       # Application Coach (React + Vite + Tailwind)
├── tests/
│   ├── vault.test.ts                 # AES-256-GCM : roundtrip, IV, refus clé erronée
│   ├── privacy-filter.test.ts        # Tests stricts anti-fuite PII / GPS / champs masqués
│   ├── connectors.test.ts            # Tests de normalisation par connecteur
│   ├── sync.test.ts                  # Pipeline synchro complet (mock) + idempotence
│   └── nolio-v2.test.ts              # Intégration API v2 réelle (émulation HTTP locale 127.0.0.1)
├── e2e-e2e.ts                        # E2E bout-en-bout (mock) : UI, liaison, MCP plan, cascade suppression
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 5. Variables d'Environnement (`.env`)
- `HALEX_MASTER_KEY` : Clé secrète (32 octets hex/base64) utilisée pour chiffrer les identifiants/tokens des plateformes dans SQLite. Si absente au premier lancement, une clé aléatoire est générée et écrite dans `.env` (mode 600).
- `HALEX_DB_PATH` : Chemin vers la base SQLite (défaut : `./data/halex.db`).
- `HALEX_PORT` : Port HTTP local de l'interface Coach & API (défaut : `3400`).
- `HALEX_HOST` : Interface de bind (défaut : `127.0.0.1` — auto-hébergement locale).
- `HALEX_MCP_HTTP_ENABLED` : `true|false` pour exposer `/mcp` en Streamable HTTP sur le serveur local.
- `HALEX_MOCK_CONNECTORS` : `true|false` — mode brouillon des connecteurs (fixtures déterministes, zéro réseau) pour développer sans comptes réels.
- `HALEX_LOG_LEVEL` : Niveau de journalisation Fastify (`info`, `error`, `silent`…).
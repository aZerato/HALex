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
│   ├── data-model.md
│   └── features/
│       ├── connecteurs_et_confidentialite.md
│       ├── espace_coach.md
│       └── serveur_mcp_et_agent.md
├── src/
│   ├── index.ts                      # Point d'entrée principal (App Web/API + MCP HTTP optionnel)
│   ├── mcp-stdio.ts                  # Point d'entrée dédié MCP STDIO (sans pollution stdout)
│   ├── config.ts                     # Chargement & validation Zod (.env, HALEX_MASTER_KEY)
│   ├── crypto/
│   │   └── vault.ts                  # Chiffrement/déchiffrement AES-256-GCM des credentials
│   ├── db/
│   │   ├── schema.ts                 # Schéma Drizzle SQLite
│   │   └── client.ts                 # Connexion SQLite & migrations
│   ├── connectors/
│   │   ├── contract.ts               # Interface PlatformConnector + FieldManifest déclaratif
│   │   ├── registry.ts               # Registre extensible des connecteurs disponibles
│   │   ├── nolio/                    # Connecteur Nolio (API/OAuth/Token) + manifeste de champs
│   │   └── trainheroic/              # Connecteur TrainHeroic (compte/token) + manifeste de champs
│   ├── sync/
│   │   └── orchestrator.ts           # Synchronisation manuelle / planifiée vers SQLite
│   ├── privacy/
│   │   ├── policy-service.ts         # Gestion des règles globales et par athlète
│   │   └── filter.ts                 # Pare-feu qui filtre et pseudonymise avant Zone 2
│   ├── mcp/
│   │   ├── server.ts                 # Définition des outils MCP (lecture seule sur Zone 2)
│   │   └── tools/
│   │       ├── athletes.ts           # Liste des athlètes pseudonymisés & sources liées
│   │       ├── workouts.ts           # Séances par athlète et par source (nolio, trainheroic, all)
│   │       └── metrics.ts            # Métriques/readiness filtrées selon la politique active
│   └── web/
│       ├── routes/                   # Routes API privées (Zone 1) pour l'interface Coach
│       └── ui/                       # Application frontend Coach (React + Vite)
├── tests/
│   ├── privacy-filter.test.ts        # Tests stricts anti-fuite PII / GPS / champs masqués
│   └── connectors.test.ts            # Tests de normalisation par connecteur
├── .env.example
├── package.json
└── tsconfig.json
```

---

## 5. Variables d'Environnement (`.env`)
- `HALEX_MASTER_KEY` : Clé secrète (32 octets hex/base64) utilisée pour chiffrer les identifiants/tokens des plateformes dans SQLite.
- `HALEX_DB_PATH` : Chemin vers la base SQLite (défaut : `./data/halex.db`).
- `HALEX_PORT` : Port HTTP local de l'interface Coach & API (défaut : `3400`, bind sur `127.0.0.1` par défaut).
- `HALEX_MCP_HTTP_ENABLED` : `true|false` pour exposer `/mcp` en Streamable HTTP sur le serveur local.
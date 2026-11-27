# Architecture Technique — Plateforme de Coaching & Agent IA Hybride

## 1. Vision & Contraintes Architecturales
* **Confidentialité stricte (Privacy-by-Design) :** Aucune donnée physiologique ou médicale ne transite vers des API commerciales tierces (OpenAI, Anthropic, etc.). L'inférence LLM s'exécute soit en **local chez le coach**, soit sur un **serveur auto-hébergé dédié** sous le contrôle exclusif du coach.
* **Agnosticisme d'Inférence :** Le moteur d'agent communique via un protocole standardisé (API compatible OpenAI `/v1/chat/completions` ou Ollama `/api/chat`), permettant de basculer à chaud entre un modèle local léger et un modèle plus lourd hébergé sur un serveur GPU distant.
* **Stack JS/TS Légère :** Unification du langage (Node.js / TypeScript) pour réduire la friction de développement et la consommation mémoire.
* **Architecture Hybride :**
  * **Côté Athlète :** Application Web légère (PWA) consultable sur mobile au bord de la piste ou en salle.
  * **Côté Coach :** Interface Web locale ou Client Lourd léger (Tauri v2) permettant de configurer la cible d'inférence et de piloter l'agent.

---

## 2. Stack Technologique Recommandée

### Backend & Base de Données (Léger & Auto-hébergeable)
* **Runtime :** Node.js (v22+) ou **Bun** (ultra-rapide, support TypeScript natif).
* **Framework API :** **Hono** ou **Fastify** (extrêmement légers, rapides, typage strict).
* **Base de données :** **SQLite** (via `better-sqlite3` ou `Drizzle ORM`) + extension **`sqlite-vec`** pour la recherche vectorielle (RAG) sans avoir besoin d'un serveur lourd comme PostgreSQL/pgvector ou Qdrant.
* **Temps réel / Sync :** WebSockets natifs ou Server-Sent Events (SSE) pour notifier le coach dès qu'un athlète soumet un retour ou alerte une douleur.

### Frontend (Athlète & Coach)
* **Framework :** **Preact**, **Vue 3** ou **SvelteKit** (bundles très légers, réactivité native sans la lourdeur de gros écosystèmes).
* **UI / CSS :** **Tailwind CSS** + composants minimalistes (ex. PicoCSS ou DaisyUI).
* **Client Lourd Coach (Optionnel) :** **Tauri v2** (utilise la WebView du système, binaire de ~10 Mo contre ~150 Mo pour Electron, permet d'exécuter des commandes système pour piloter un runtime local).

### Moteur IA & Serveurs d'Inférence (Local & Distant)
* **Runtimes supportés :**
  * **Local :** **Ollama**, **LM Studio** ou **`llama-server`** (`llama.cpp`) exécuté sur la machine du coach (`http://127.0.0.1:11434` ou `:8080`).
  * **Serveur Dédié :** **vLLM**, **Ollama** ou **`llama-server`** déployé sur un serveur GPU privé (auto-hébergé ou bare-metal dédié).
* **Modèles recommandés :** `Qwen 2.5 14B / 32B Instruct` ou `Gemma 2 9B / 27B Instruct` (quantifiés en `Q4_K_M` ou `Q5_K_M` selon la VRAM disponible sur la cible choisie).
* **Couche d'abstraction :** Client HTTP unifié (`LlmClient`) en TypeScript gérant les profils de connexion, le *healthcheck*, les *timeouts* et le basculement (*fallback*).

---

## 3. Schéma des Flux de Données & Topologie Réseau

```text
[App Web Athlète (PWA)]
       │
       ├──► HTTPS / WSS (Chiffré TLS + Auth JWT/Passkey)
       ▼
[API Centrale (Node/Hono) + SQLite / sqlite-vec]
       │
       ├──► Stockage isolé par coach_id / athlete_id
       │
       ▼ (Connexion locale ou VPN/Tailscale sécurisé)
[Interface Coach (Web ou Tauri)] ◄───► [Couche Abstraction LlmClient]
                                              │
                 ┌────────────────────────────┴────────────────────────────┐
                 ▼ (Mode Local)                                            ▼ (Mode Serveur Dédié)
    [Runtime Local (127.0.0.1)]                           [Tunnel WireGuard / Tailscale / HTTPS]
    (Ollama / llama-server)                                                │
                                                                           ▼
                                                          [Serveur GPU Dédié (vLLM / Ollama)]
```

### Sécurité & Vie Privée (Local & Distant)
1. **Chiffrement au repos :** Chiffrement de la base SQLite (SQLCipher) ou chiffrement applicatif des notes de blessures et des clés d'API des serveurs distants.
2. **Transport chiffré vers le serveur d'inférence :** Tout appel vers un serveur de modèle distant doit transiter par **HTTPS** ou un réseau privé maillé (**Tailscale / WireGuard**) sans exposer le port d'inférence publiquement sur Internet.
3. **Minimisation et Zéro-Log :** Seul le contexte strictement nécessaire à l'analyse (état de forme, phase, données biométriques récentes, extraits RAG) est transmis au serveur d'inférence. La journalisation des prompts/réponses est désactivée sur le serveur distant.
4. **Human-in-the-Loop (Validation obligatoire) :** L'agent IA n'a jamais le droit d'écriture directe (`INSERT`/`UPDATE`) sur le calendrier de l'athlète. Il écrit dans une table `ai_suggestions` que le coach doit valider (`status: approved | rejected | edited`).

---

## 4. Structure du Monorepo (Proposition)

```text
/coaching-platform
├── apps/
│   ├── api/              # Serveur Node/Hono + Drizzle + SQLite
│   ├── web-athlete/      # PWA mobile-first pour les athlètes
│   └── coach-studio/     # App Web ou Tauri pour le coach + sélecteur LLM
├── packages/
│   ├── shared-types/     # Interfaces TS (Séances, Biométrie, Alertes, LlmConfig)
│   └── ai-agent/         # Client LLM unifié, prompts système, outils et logique RAG
└── data/
    ├── app.db            # Base de données principale + vecteurs
    └── knowledge-base/   # PDF/Markdown (protocoles blessures, périodisation)
```
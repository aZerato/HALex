# Feature Spec : Moteur d'Agent IA & Pipeline de Raisonnement (`ai-agent`)

## 1. Philosophie de l'Agent
L'agent n'est pas un simple chatbot générique : c'est un **système agentique déterministe** alimenté par le contexte structuré de l'athlète et encadré par des règles physiologiques strictes. Il est découplé du moteur d'inférence sous-jacent afin de fonctionner aussi bien sur un poste local léger que sur un serveur GPU dédié.

---

## 2. Abstraction du Fournisseur LLM (`LlmClient`)
Pour permettre au coach de changer de cible d'inférence sans modifier la logique métier de l'agent :

* **Interface unifiée :** L'orchestrateur consomme une abstraction `LlmClient` capable d'adresser indifféremment :
  * Un endpoint **compatible OpenAI** (`/v1/chat/completions`, `/v1/models`) exposé par `llama-server`, `vLLM`, `LM Studio` ou un reverse proxy.
  * Un endpoint natif **Ollama** (`/api/chat`, `/api/tags`).
* **Résolution dynamique du profil :** À chaque requête (chat ou génération de suggestion), le backend charge le profil actif sélectionné par le coach (`baseUrl`, `model`, `apiKey`, `timeoutMs`).
* **Gestion des erreurs & Fallback :** En cas d'échec réseau ou de dépassement du `timeoutMs` sur un serveur distant, le client renvoie une erreur typée permettant à l'interface coach de proposer une bascule immédiate vers le profil local.
* **Support du Function Calling :** Détection automatique des capacités du modèle cible (natif via `tools` dans l'API, ou repli structuré via schéma JSON strict pour les plus petits modèles locaux).

---

## 3. Construction Dynamique du Contexte (Context Injection)
Avant chaque analyse ou réponse au coach, le backend assemble un **Snapshot Athlète** structuré et minimaliste (format JSON ou Markdown compact, sans identifiants superflus) injecté dans le prompt :

```markdown
### PROFIL ATHLÈTE : Marc D. (34 ans)
- **Objectif :** Semi-marathon (1h22) - J-28
- **Phase actuelle :** Spécifique Semi-Marathon (Semaine 3/4)
- **Restrictions / Blessures actives :** Antécédent périostite tibiale gauche (guérie il y a 3 semaines, vigilance sur volume choc).
- **Biométrie (7 derniers jours) :**
  - VFC moyenne 60j : 68 ms | Aujourd'hui : 52 ms (-23% - Alerte)
  - Sommeil moyen : 3.2/5
- **Dernières séances :**
  - Hier : 14km dont 3x3000m allure semi -> RPE 8.5/10 (Cible était 7/10). Note : "Jambes très lourdes sur le dernier bloc, petite tension tibia gauche à froid ce matin."
- **Séance prévue demain :** 18km Endurance Fondamentale avec 4km allure marathon.
```

---

## 4. Outils de l'Agent (Function Calling / Tools)
Plutôt que de laisser le LLM faire des calculs mathématiques (où il peut se tromper), on lui fournit des **outils TypeScript** exécutés côté serveur applicatif (jamais sur le serveur d'inférence distant) :

1. `get_athlete_metrics(athlete_id, days)` : Récupère l'historique brut VFC, RPE et charge.
2. `calculate_training_load(athlete_id)` : Calcule le ratio de charge aiguë/chronique (ACWR) et la monotonie de Foster.
3. `search_knowledge_base(query)` : Interroge la base vectorielle locale (`sqlite-vec`) contenant les protocoles de rééducation, règles de périodisation et études scientifiques sélectionnées par le coach.
4. `propose_workout_modification(athlete_id, workout_id, new_workout_json, rationale)` : Crée une suggestion structurée dans la file d'attente de validation du coach.

---

## 5. Base de Connaissances Locale (RAG)
Pour éviter que le modèle ne s'appuie uniquement sur ses connaissances générales :
* **Ingestion :** Le coach dépose ses propres documents (PDF de cours, livres de référence sur la course/musculation, protocoles kiné, méthodologie personnelle) dans `/data/knowledge-base`.
* **Découpage & Embeddings :** Un script Node.js découpe les textes en segments et génère les vecteurs localement via un modèle d'embedding léger (ex. `nomic-embed-text` ou `bge-m3`), garantissant que l'indexation reste locale même si l'inférence principale est déportée sur un serveur dédié.
* **Citation des sources :** Lorsqu'il suggère une adaptation (ex. réduction de charge sur douleur tendineuse), l'agent cite le document interne sur lequel il s'appuie.

---

## 6. Boucle d'Amélioration Continue (Dataset de Fine-Tuning)
Chaque interaction dans l'application permet de préparer un futur fine-tuning sans effort supplémentaire :
* Quand le coach **valide** ou **corrige** une suggestion de l'IA, le couple `(Contexte Athlète + Suggestion Validée par le Coach)` est sauvegardé dans une table `training_dataset`.
* Au bout de quelques mois d'utilisation, le coach dispose d'un dataset propriétaire de haute qualité reflétant **sa propre méthodologie d'entraînement**, prêt à être utilisé pour fine-tuner un modèle (via QLoRA) qui pourra ensuite être déployé sur son serveur dédié.
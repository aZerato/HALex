# Modèle de Données — HALex (`SQLite` + `sqlite-vec`)

## 1. Principes de Conception
* **Base unique locale :** Toutes les données relationnelles et vectorielles (RAG) résident dans un fichier SQLite unique (`data/halex.db`), piloté via **Drizzle ORM** et `better-sqlite3`.
* **Isolation stricte Athlete / Coach :** Les tables privées du coach (`llm_providers`, `ai_suggestions`, notes internes) ne sont jamais exposées aux endpoints de l'application athlète.
* **Immutabilité des suggestions & Fine-Tuning :** Une suggestion générée par HALex ne modifie jamais directement une séance (`workouts`). La table `ai_suggestions` conserve l'entrée exacte, la sortie générée et la correction finale du coach afin de constituer un dataset DPO/SFT prêt à l'emploi.

---

## 2. Schéma Relationnel Détaillé

### A. Identité & Planification (`athletes`, `training_phases`)

#### `athletes`
Profil de l'athlète et mémoire longitudinale maintenue par le coach.
* `id` (`TEXT`, PK, UUID)
* `display_name` (`TEXT`, NOT NULL) — Pseudonyme ou nom affiché.
* `auth_token_hash` (`TEXT`, NOT NULL) — Hash d'authentification pour l'accès PWA athlète.
* `sport_profile` (`TEXT`, NOT NULL) — JSON léger (disciplines, VMA, FC max, zones d'allure, records).
* `coach_private_notes` (`TEXT`) — **Privé Coach :** Antécédents de blessures, tolérance au volume, contraintes personnelles (injecté dans le contexte d'HALex).
* `active_injury_alert` (`INTEGER`, DEFAULT 0) — Booléen (`0`/`1`) déclenchant le mode prudence dans HALex.
* `created_at` (`INTEGER`, Unix timestamp)

#### `training_phases`
Macrocycles et mésocycles structurant la saison de l'athlète.
* `id` (`TEXT`, PK, UUID)
* `athlete_id` (`TEXT`, FK -> `athletes.id`, ON DELETE CASCADE)
* `name` (`TEXT`, NOT NULL) — Ex. *"Base Aérobie"*, *"Développement VMA"*, *"Affûtage"*, *"Réathlétisation Tendon"*.
* `phase_type` (`TEXT`, NOT NULL) — Enum : `base` | `build` | `peak` | `taper` | `recovery` | `rehab`.
* `start_date` (`TEXT`, NOT NULL) — Format ISO `YYYY-MM-DD`.
* `end_date` (`TEXT`, NOT NULL) — Format ISO `YYYY-MM-DD`.
* `objectives` (`TEXT`) — Objectifs et restrictions spécifiques à la phase.

---

### B. Séances & Retours Multi-Moments (`workouts`, `workout_feedbacks`)

#### `workouts`
Séances planifiées dans le calendrier de l'athlète.
* `id` (`TEXT`, PK, UUID)
* `athlete_id` (`TEXT`, FK -> `athletes.id`, ON DELETE CASCADE)
* `phase_id` (`TEXT`, FK -> `training_phases.id`, ON DELETE SET NULL)
* `scheduled_date` (`TEXT`, NOT NULL) — Format ISO `YYYY-MM-DD`.
* `sport_type` (`TEXT`, NOT NULL) — Enum : `run` | `trail` | `strength` | `cross_training` | `mobility` | `rest`.
* `title` (`TEXT`, NOT NULL) — Ex. *"8 x 400m VMA piste"* ou *"Renfo bas du corps & gainage"*.
* `prescription` (`TEXT`, NOT NULL) — JSON structuré (blocs d'allure, séries/répétitions, charges, consignes).
* `planned_duration_min` (`INTEGER`)
* `planned_rpe` (`REAL`) — Cible d'effort perçu (1 à 10).
* `status` (`TEXT`, NOT NULL, DEFAULT `'planned'`) — Enum : `planned` | `modified_by_coach` | `completed` | `skipped`.
* `updated_at` (`INTEGER`, Unix timestamp)

#### `workout_feedbacks`
Retours de l'athlète découpés par temporalité (`avant`, `pendant`, `après`).
* `id` (`TEXT`, PK, UUID)
* `workout_id` (`TEXT`, FK -> `workouts.id`, ON DELETE CASCADE)
* `athlete_id` (`TEXT`, FK -> `athletes.id`, ON DELETE CASCADE)
* `stage` (`TEXT`, NOT NULL) — Enum : `pre` | `during` | `post`.
* `readiness_state` (`TEXT`) — Utilisé au stage `pre` (`fresh` | `normal` | `heavy` | `fatigued`).
* `actual_duration_min` (`INTEGER`) — Utilisé au stage `post`.
* `rpe` (`REAL`) — Échelle de 1 à 10 (stage `post`).
* `session_load` (`REAL`) — Calculé déterministement : `actual_duration_min * rpe`.
* `pain_level` (`INTEGER`, DEFAULT 0) — Échelle EVA `0` à `10`.
* `pain_location` (`TEXT`) — Localisation anatomique si `pain_level > 0` (ex. *"Tendon Achille gauche"*).
* `notes` (`TEXT`) — Ressenti libre ou transcription vocale.
* `metrics_summary` (`TEXT`) — JSON optionnel (allures réalisées, FC moyenne, charges soulevées).
* `recorded_at` (`INTEGER`, Unix timestamp)

---

### C. Biométrie & Signaux Déterministes (`daily_metrics`, `physiological_signals`)

#### `daily_metrics`
Suivi matinal de récupération saisi par l'athlète.
* `id` (`TEXT`, PK, UUID)
* `athlete_id` (`TEXT`, FK -> `athletes.id`, ON DELETE CASCADE)
* `date` (`TEXT`, NOT NULL) — Format ISO `YYYY-MM-DD` (Contrainte `UNIQUE(athlete_id, date)`).
* `hrv_rmssd` (`REAL`) — Variabilité de la fréquence cardiaque (ms).
* `resting_hr` (`INTEGER`) — Fréquence cardiaque au repos (bpm).
* `sleep_quality` (`INTEGER`) — Note de `1` à `5`.
* `general_fatigue` (`INTEGER`) — Note de `1` à `5`.
* `morning_pain_level` (`INTEGER`, DEFAULT 0) — Échelle `0` à `10`.
* `morning_pain_location` (`TEXT`)
* `recorded_at` (`INTEGER`, Unix timestamp)

#### `physiological_signals`
Drapeaux objectifs calculés par le moteur TypeScript **avant** toute sollicitation du LLM.
* `id` (`TEXT`, PK, UUID)
* `athlete_id` (`TEXT`, FK -> `athletes.id`, ON DELETE CASCADE)
* `date` (`TEXT`, NOT NULL)
* `signal_type` (`TEXT`, NOT NULL) — Ex. `hrv_drop`, `acwr_spike`, `rpe_mismatch`, `pain_alert`, `subjective_objective_discordance`.
* `severity` (`TEXT`, NOT NULL) — Enum : `info` | `warning` | `critical`.
* `computed_metrics` (`TEXT`, NOT NULL) — JSON des valeurs calculées (ex. `{"hrv_7d": 51, "hrv_30d_baseline": 68, "delta_pct": -25}`).
* `summary_text` (`TEXT`, NOT NULL) — Phrase factuelle injectée dans le prompt d'HALex.
* `acknowledged_by_coach` (`INTEGER`, DEFAULT 0)
* `created_at` (`INTEGER`, Unix timestamp)

---

### D. Moteur IA, Providers & Dataset Fine-Tuning (`llm_providers`, `ai_suggestions`)

#### `llm_providers`
Configuration des moteurs d'inférence du coach (bascule Local / Serveur dédié).
* `id` (`TEXT`, PK, UUID)
* `label` (`TEXT`, NOT NULL) — Ex. *"Local PC (Qwen 14B)"* ou *"Serveur GPU Dédié (Qwen 32B)"*.
* `mode` (`TEXT`, NOT NULL) — Enum : `local` | `remote`.
* `api_format` (`TEXT`, NOT NULL) — Enum : `openai_compatible` | `ollama`.
* `base_url` (`TEXT`, NOT NULL) — Ex. `http://127.0.0.1:11434` ou `https://halex-gpu.tailnet.ts.net`.
* `model_name` (`TEXT`, NOT NULL) — Ex. `qwen2.5:14b-instruct-q5_K_M`.
* `encrypted_api_key` (`TEXT`) — Chiffré au repos si le serveur distant requiert un token.
* `timeout_ms` (`INTEGER`, DEFAULT 15000)
* `is_active` (`INTEGER`, DEFAULT 0) — Un seul provider actif à la fois (`1`).
* `is_fallback` (`INTEGER`, DEFAULT 0) — Provider local utilisé en repli si le serveur distant échoue.

#### `ai_suggestions`
File d'attente *Human-in-the-Loop* et réserve de données pour le futur fine-tuning.
* `id` (`TEXT`, PK, UUID)
* `athlete_id` (`TEXT`, FK -> `athletes.id`, ON DELETE CASCADE)
* `target_workout_id` (`TEXT`, FK -> `workouts.id`, ON DELETE SET NULL)
* `provider_label` (`TEXT`, NOT NULL) — Traçabilité du serveur/modèle ayant généré la proposition.
* `model_name` (`TEXT`, NOT NULL)
* `context_snapshot` (`TEXT`, NOT NULL) — Prompt/Contexte exact envoyé au modèle (entrée `prompt` pour le fine-tuning).
* `rationale` (`TEXT`, NOT NULL) — Explication physiologique générée par HALex.
* `proposed_prescription` (`TEXT`, NOT NULL) — JSON de la séance modifiée proposée par HALex (`rejected` en DPO si modifiée).
* `coach_final_prescription` (`TEXT`) — JSON final validé ou édité par le coach (`chosen` en SFT/DPO).
* `coach_rejection_reason` (`TEXT`) — Raison du refus si `status = 'rejected'`.
* `status` (`TEXT`, NOT NULL, DEFAULT `'pending'`) — Enum : `pending` | `approved` | `edited_approved` | `rejected`.
* `export_for_finetuning` (`INTEGER`, DEFAULT 0) — Marqué à `1` automatiquement dès que le coach valide ou corrige.
* `created_at` (`INTEGER`, Unix timestamp)
* `resolved_at` (`INTEGER`, Unix timestamp)

---

### E. Base de Connaissances RAG (`knowledge_chunks` + `sqlite-vec`)

#### `knowledge_chunks`
* `id` (`INTEGER`, PK, AUTOINCREMENT)
* `source_file` (`TEXT`, NOT NULL) — Nom de la fiche Markdown ou du document (ex. `protocole-tendinopathie-achille.md`).
* `category` (`TEXT`, NOT NULL) — Enum : `running` | `strength` | `injury` | `recovery` | `periodization`.
* `chunk_title` (`TEXT`, NOT NULL)
* `content` (`TEXT`, NOT NULL) — Texte de la règle métier injecté dans le contexte RAG.
* `updated_at` (`INTEGER`, Unix timestamp)

#### `knowledge_vectors` (Table virtuelle `sqlite-vec`)
* `rowid` (`INTEGER`, lié à `knowledge_chunks.id`)
* `embedding` (`FLOAT[768]`) — Vecteur généré localement (ex. via `nomic-embed-text`).

---

## 3. Flux Transactionnel de Validation (Coach)

Lorsqu'un coach clique sur **Valider** ou **Éditer & Valider** sur une entrée de `ai_suggestions` :
1. **Transaction SQLite atomique :**
   * Mise à jour de `ai_suggestions` (`status = 'approved' | 'edited_approved'`, `coach_final_prescription`, `resolved_at`, `export_for_finetuning = 1`).
   * Mise à jour de `workouts` (`prescription = coach_final_prescription`, `status = 'modified_by_coach'`).
2. **Notification Athlète :** L'application athlète reçoit uniquement la nouvelle `prescription` validée dans `workouts`, sans jamais voir les champs internes de `ai_suggestions`.
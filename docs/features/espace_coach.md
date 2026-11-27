# Feature Spec : Interface Coach (`coach-studio`)

## 1. Objectif & Ergonomie
Poste de pilotage centralisé (Web App locale ou Client Lourd Tauri) permettant au coach de superviser l'ensemble de ses athlètes, de gérer les alertes physiologiques, d'interagir avec son assistant IA et de choisir dynamiquement la source d'inférence (locale ou serveur dédié).

---

## 2. Fonctionnalités Clés

### A. Dashboard Multi-Athlètes (Vue Triage)
Liste des athlètes triée par **priorité d'attention** (et non par ordre alphabétique) :
* **Code couleur de statut :**
  * 🔴 **Critique :** Douleur signalée > 4/10, chute brutale de VFC (> 15% sous la moyenne 7j), ou séance interrompue.
  * 🟠 **Vigilance :** RPE nettement supérieur à la cible prévue, fatigue accumulée, ou discordance (ex. : athlète se dit "en forme" mais VFC en chute libre).
  * 🟢 **Nominal :** Séances réalisées conformément au plan, biométrie stable.
* **Cartes synthétiques :** Nom, phase actuelle, ratio charge aiguë/chronique (ACWR), dernière VFC, badge de suggestions IA en attente.

### B. Fiche Athlète Détaillée & Historique
* **Courbes croisées :** Graphique superposant la charge d'entraînement, le RPE ressenti et l'évolution de la VFC.
* **Journal de bord & Blessures :** Historique complet des douleurs signalées, protocoles de rééducation en cours et restrictions actives (ex. *"Interdiction de pliométrie et de côtes jusqu'au 15/12"*).
* **Éditeur de Programmation :** Calendrier complet permettant de créer, dupliquer ou ajuster les cycles (macro/méso/microcycles) et les séances.

### C. File d'Attente de Validation IA (Human-in-the-Loop)
Lorsque l'agent détecte un écart ou analyse un retour d'athlète, il génère une **proposition d'ajustement** :
* **Présentation Diff (Avant / Après) :**
  * *Contexte détecté :* « VFC en baisse de 18% depuis 2 jours + douleur mollet droit (3/10) signalée hier. »
  * *Séance initiale :* « 8 x 400m VMA sur piste. »
  * *Suggestion IA :* « Remplacer par 40' vélo souple (Zone 1-2) + protocole renforcement excentrique mollet léger. »
* **Traçabilité du modèle :** Chaque suggestion affiche quel profil/modèle l'a générée (ex. *Généré via Serveur Dédié — Qwen-32B* ou *Local — Gemma-9B*).
* **Actions du Coach :**
  * **Valider :** Applique directement la modification au calendrier de l'athlète.
  * **Éditer :** Ouvre la séance pré-remplie par l'IA pour que le coach affine les paramètres avant validation.
  * **Rejeter (avec raison) :** Permet d'enregistrer le refus (donnée précieuse pour affiner le comportement futur du modèle).

### D. Copilote Conversationnel Contextuel
Un panneau de chat latéral connecté au fournisseur LLM actif :
* **Contexte injecté automatiquement :** Quand le coach ouvre la fiche de "Thomas", le chat connaît déjà son profil, sa phase, ses blessures et ses 14 derniers jours d'entraînement.
* **Exemples de requêtes :**
  * *« Prépare-moi les 2 prochaines semaines d'affûtage pour Sarah en tenant compte de sa fatigue actuelle. »*
  * *« Résume l'évolution de sa tendinopathie sur le mois écoulé et propose une progression de charge. »*
  * *« Compare son ressenti (RPE) et sa VFC sur les séances de seuil du mois. »*

### E. Gestion des Connexions IA (Local & Serveur Dédié)
Permet au coach de pointer facilement vers un moteur local ou un serveur distant exposant un modèle entraîné :
* **Sélecteur rapide dans l'en-tête :** Menu déroulant permettant de basculer en un clic entre les profils configurés (ex. `Local (PC Coach)` vs `Serveur GPU Dédié`) avec un voyant d'état en temps réel (ping/healthcheck).
* **Écran de configuration des Providers :**
  * Création et gestion de multiples profils (`Nom`, `Mode: Local | Distant`, `URL de base`, `Type d'API: OpenAI-compatible | Ollama`, `Nom du modèle`, `Clé API / Bearer Token` optionnelle, `Timeout`).
  * Bouton **"Tester la connexion"** vérifiant l'accessibilité de l'endpoint, la disponibilité du modèle et mesurant la latence.
  * Option de **Fallback contrôlé** : si le serveur distant est injoignable ou dépasse le délai imparti, l'application propose de basculer automatiquement sur un profil local de secours.
* **Isolation des secrets :** Les URLs de serveurs privés et tokens d'authentification sont chiffrés et stockés uniquement dans l'espace du coach (jamais exposés côté athlète).
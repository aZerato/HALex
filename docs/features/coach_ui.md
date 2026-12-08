# Feature Spec : Espace Coach (Application Locale HALex)

## 1. Objectif
Fournir au coach une interface web locale simple, rapide et claire (`http://127.0.0.1:3400`) pour gérer ses connexions aux plateformes, associer ses athlètes sous un pseudo, contrôler la visibilité des champs exposés à l'IA et déclencher la synchronisation.

---

## 2. Écrans & Parcours V1

### Écran 1 : Connexions Plateformes (`/connections`)
- Affichage des connecteurs enregistrés dans le registre (**Nolio**, **TrainHeroic**, et toute future source ajoutée).
- Formulaire dynamique généré depuis le `authSchema` du connecteur sélectionné (saisie de clé API, token OAuth, ou identifiant/mot de passe selon la plateforme).
- Stockage chiffré immédiat (jamais réaffiché en clair dans l'UI après sauvegarde, uniquement masqué `••••••••`).
- Boutons **Tester la connexion** et **Synchroniser maintenant**, avec affichage de la date de dernière synchro et des éventuelles erreurs.

### Écran 2 : Référentiel des Athlètes & Liaison de Comptes (`/athletes`)
- Création d'une fiche athlète interne :
  - **Nom réel** (affiché uniquement dans cette UI privée)
  - **Pseudo IA** (ex. `Faucon`) + génération automatique du code opaque (`ATH-001`, `ATH-042`...)
  - **Notes privées coach** (jamais transmises au MCP)
- **Association multi-comptes :**
  - Sélection d'un compte Nolio et/ou d'un compte TrainHeroic parmi les athlètes synchronisés depuis les plateformes connectées, et rattachement à `ATH-042`.
  - Vue d'ensemble des séances récentes par source pour vérifier que la synchronisation fonctionne.

### Écran 3 : Gouvernance des Données & Confidentialité (`/privacy`)
- **Politique globale** + **surcharge par athlète** (`ATH-042`).
- Liste organisée par catégorie (Séances, Biométrie/Readiness, Commentaires & Santé) avec interrupteur **Exposer au LLM / MCP** (`ON` / `OFF`).
- Les champs sensibles sont tous à `OFF` par défaut avec un badge **Masqué par défaut**.
- **Modale d'avertissement obligatoire :** passer un champ sensible à `ON` ouvre une fenêtre expliquant le risque de confidentialité (Loi 25 / données de santé ou identifiantes) et exige un clic de confirmation avant enregistrement.
- **Prévisualisation JSON en direct (« Ce que voit l'IA ») :** panneau permettant au coach d'inspecter exactement le payload anonymisé tel qu'il sera retourné par le serveur MCP pour `ATH-042`.
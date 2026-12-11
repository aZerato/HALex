# Feature Spec : Espace Coach (Application Locale HALex)

## 1. Objectif
Fournir au coach une interface web locale simple, rapide et claire (`http://127.0.0.1:3400`) pour gérer ses connexions aux plateformes, associer ses athlètes sous un pseudo, contrôler la visibilité des champs exposés à l'IA et déclencher la synchronisation.

---

## 2. Écrans & Parcours V1

### Écran 1 : Connexions Plateformes (`/connections`)
- Une **carte par plateforme** (**Nolio**, **TrainHeroic**, et toute future
  source du registre) : tampon **BROUILLON** (clé d'activation
  `HALEX_MOCK_NOLIO` / `HALEX_MOCK_TRAINHEROIC` active pour la source) ou
  **OFFICIELLE**.
- **Mode brouillon** : aucune connexion réelle n'est possible ni requise —
  pas de saisie d'identifiants ; le bouton **Activer le brouillon** crée la
  connexion brouillon (`base_url = mock://<source>`, credentials fictifs).
- **Mode officiel** : bouton **Configurer la connexion** → formulaire
  dynamique généré depuis le `authSchema` (clé API, token OAuth,
  identifiant/mot de passe selon la plateforme) ; stockage chiffré immédiat
  (jamais réaffiché en clair — masquage `••••••••`).
- Boutons **Tester la connexion** et **Synchroniser maintenant**, avec affichage de la date de dernière synchro et des éventuelles erreurs.
- **Suppression** : bouton **Supprimer** avec modale de confirmation — la cascade SQLite vide comptes, liens, séances et métriques de la connexion (`DELETE /api/v1/connections/:id`).
- **Brouillon vs Officielle** : chaque connexion est marquée du tampon
  **BROUILLON** (fausse API en mémoire — aucune requête réseau, état éphémère
  perdu au redémarrage) ou **OFFICIELLE** (API réelle). Le brouillon s'active
  par source (clés `HALEX_MOCK_NOLIO` / `HALEX_MOCK_TRAINHEROIC`, signalées
  sur la carte plateforme) — les clés sont l'autorité UNIQUE : clé OFF ⇒
  **deux instances** : au moins une clé ON ⇒ toute la session opère sur
  l'instance brouillon dédiée (`HALEX_MOCK_DB_PATH`, bande dédiée en haut
  de l'UI) ; sinon sur l'instance réelle — les artefacts de brouillon ne
  la polluent jamais. `mock://` est refusé (400) à la création hors
  brouillon ; `npm run mock:reset` ré-initialise l'instance brouillon au
  besoin (base vide + fixtures re-semés au redémarrage).

### Écran 2 : Référentiel des Athlètes & Liaison de Comptes (`/athletes`)
- **Comptes découverts — non liés (en premier)** : le bloc « A » liste,
  par source, tous les comptes synchronisés **non rattachés** à un
  `ATH-XXX` (`GET /api/v1/links/available`) — c'est la porte d'entrée de
  la liaison. Chaque ligne ouvre la modale de rattachement (athlète
  existant **ou** création immédiate de la fiche).
- **Création d'une fiche** : uniquement **à partir d'un compte découvert** —
  dans la modale de rattachement, l'option « + Nouvel athlète » crée la fiche
  au moment de la liaison ; il n'y a plus de bloc de création autonome
  (une fiche sans compte plateforme n'a pas de raison d'être).
  - **Nom réel** : pré-rempli d'office avec le nom que la plateforme renvoie
    (les décorations d'affichage du connecteur — « (compte personnel) »,
    « (API fermée) » — en sont retirées) ; modifiable.
  - **Pseudo IA** : auto-rempli au format `initiales_motcode` (ex.
    `jpc_faucon`) — initiales TRÈS simplifiées du nom réel (1ʳᵉ lettre de
    chaque partie) + un mot-code d'une liste locale, déterministe pour un
    même nom ; modifiable. Le pseudo est **unique dans le référentiel**
    (insensible à la casse) : si la suggestion est déjà prise, un suffixe
    `_2`, `_3`, … est posé ; validation UI + refus **`409`** à l'API
    (`POST`/`PATCH /api/v1/athletes`).
- **Rattachement multi-sources à une fiche existante** : un compte découvert
  (ex. Nolio) peut être rattaché à une `ATH-XXX` déjà créée qui porte d'autres
  comptes (ex. TrainHeroic) ; la modale liste les sources déjà liées à la fiche
  cible avant confirmation.
- **Référentiel filtrable :**
  - Statut : **Tous / Liés / Non liés**.
  - Plateforme : **Toutes / Nolio / TrainHeroic** (préparation « n+ » :
    un filtre par source connue du registre).
  - **Nombre de plateformes liées** : 1, 2, 3+.
  - Chaque fiche affiche **un sous-bloc par plateforme** : le libellé de la
    source et le **prénom + nom** du compte lié (issu de
    `platform_accounts.external_name`). Il n'y a **pas de « page publique »** :
    aucune source (Nolio API v2 comprise) n'expose d'URL de compte partageable,
    et le schéma ne porte pas de colonne à cet effet.
  - Les séances récentes par source (14 j) restent affichées pour vérifier
    la synchronisation.
  - **Suppression de fiche** : bouton **Supprimer** + modale. Suppression
    **locale HALex uniquement** — la fiche `ATH-XXX` et ses liaisons sont retirées
    de la base (`DELETE /api/v1/athletes/:id`, cascade sur `athlete_links`) ;
    les données Nolio / TrainHeroic ne sont **pas** touchées.

### Écran 3 : Gouvernance des Données & Confidentialité (`/privacy`)
- **Un bloc par plateforme** : la gouvernance est groupée **par source**
  (un bloc par plateforme, en particulier un bloc par plateforme ayant
  une clé de connexion active — le libellé de la source + le compteur de
  clés actives s'affichent en en-tête ; jamais de liste plate mélangée
  nolio + trainheroic). À l'intérieur de chaque bloc, les champs du
  manifeste de la source, sous-organisés par catégorie (Séances,
  Biométrie/Readiness, Commentaires & Santé).
- **Politique globale** + **surcharge par athlète** (`ATH-042`), avec
  interrupteur **Exposer au LLM / MCP** (`ON` / `OFF`) par champ et par
  plateforme. L'onglet **surcharge** affiche l'état **effectif de tous les
  champs** (jamais une liste vide) : la surcharge athlète l'emporte s'il y en
  a une, sinon le défaut global s'affiche ; un libellé indique la provenance
  de chaque valeur (**surcharge** = ajustée pour cet athlète, **global** =
  héritée de la politique globale).
- Les champs sensibles sont tous à `OFF` par défaut avec un badge **Masqué par défaut** ; les champs structurels affichent **Bloqué structurellement** (sans interrupteur).
- **Modale d'avertissement obligatoire :** passer un champ sensible à `ON` ouvre une fenêtre expliquant le risque de confidentialité (données de santé ou identifiantes — le genre de données couvertes par des lois de protection comme la Loi 25 (Québec), le RGPD, l'HIPAA, …) et exige un clic de confirmation avant enregistrement.
- **Prévisualisation JSON en direct (« Ce que voit l'IA ») :** panneau permettant au coach d'inspecter exactement le payload anonymisé tel qu'il sera retourné par le serveur MCP pour `ATH-042`.

---

## 3. Authentification Coach & MFA (optionnelle)

L'auth de l'UI est **désactivée par défaut** (app 127.0.0.1 pure) ; elle
s'active par variables d'environnement (`.env`) :

- `HALEX_UI_PASSWORD` : mot de passe coach. Présente ⇒ **toute** l'API
  privée `/api/v1/*` exige une session — cookie `halex_session`
  (HttpOnly, SameSite=Lax, 12 h glissantes, en mémoire : un redémarrage du
  processus = tout le monde se reconnecte).
- `HALEX_UI_TOTP_SECRET` : secret MFA (base32). Présent ⇒ le login exige
  mot de passe **et** code TOTP 6 chiffres (RFC 6238, période 30 s,
  fenêtre ±1 pas). Si `HALEX_UI_PASSWORD` est posée **sans** ce secret,
  le serveur journalise un avertissement (MFA désactivée).

**Mise en route :**
1. `npm run totp:gen` → génère un secret base32 (32 caractères) ;
2. dans le `.env` : `HALEX_UI_PASSWORD=…` + `HALEX_UI_TOTP_SECRET=…` ;
3. inscrire le secret dans une appli d'authentification (Google
   Authenticator, 1Password, Aegis…) — saisie manuelle via l'URI
   `otpauth://totp/HALEX?secret=<secret>&digits=6&period=30&algorithm=SHA1` ;
4. redémarrage (`docker compose up -d`) — l'écran de login (mot de passe +
   code) apparaît en premier dans l'UI.

**Écran de login :** affiché UNIQUEMENT si le serveur a l'auth activée —
`GET /api/v1/auth/status` (public) décide : `{authEnabled, mfaEnabled,
authenticated}` ; le client n'a aucune autorité. Le bouton
**Déconnexion** (pied de page) détruit la session.

**Anti force brute :** 10 échecs par IP sur 10 minutes ⇒ 10 minutes de
pause (429) ; pas de distinction dans le message d'erreur entre « mauvais
mot de passe » et « mauvais code ».

**Zone 1 uniquement** : cette session concerne l'UI / API privée — pas le
MCP (`/mcp` a sa propre clé `HALEX_MCP_API_KEY`, cf
`docs/features/mcp.md` §5).
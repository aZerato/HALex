# Feature Spec : Espace Coach (Application Locale HALex)

## 1. Objectif
Fournir au coach une interface web locale simple, rapide et claire (`http://127.0.0.1:3400`) pour gérer ses connexions aux plateformes, associer ses athlètes sous un pseudo, contrôler la visibilité des champs exposés à l'IA et vérifier les connexions. La UI **ne lit AUCUNE donnée** de séances/métriques : les lectures se font **en direct** par le pare-feu (MCP / API).

**Multi-coach** : un déploiement héberge plusieurs coachs **entièrement
isolés** (chacun son référentiel `ATH-XXX`, ses connexions, sa clé MCP,
son OTP) + un **admin pur** qui provisionne et gère les comptes (jamais
de donnée athlète). L'UI s'adapte au rôle de la session : chaque coach ne
voit que **les siennes** données ; la navigation de l'**admin** ne montre
que **« Ma sécurité » + « Administration »** — les écrans coach
(connexions, athlètes, gouvernance) ne lui sont ni proposés ni accessibles
(routes hors `/auth` `/instance` `/admin` : **403** structurel). Le bouton
**Déconnexion** est dans l'**en-tête** (à droite).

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
- Boutons **Tester la connexion** et **Vérifier maintenant** : la vérification = la plateforme répond + les **comptes découverts** sont mémorisés (aucune donnée n'est copiée — les séances/métriques se lisent **en direct** par le pare-feu) ; le résultat s'affiche « Connexion OK — le(s) compte(s) fonctionne(nt) ». Affichage de la date de dernière vérification et des éventuelles erreurs.
- **Suppression** : bouton **Supprimer** avec modale de confirmation — la cascade SQLite vide comptes et liens de la connexion (`DELETE /api/v1/connections/:id`).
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
  par source, tous les comptes découverts **non rattachés** à un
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
    même nom ; modifiable. Le pseudo est **unique dans le référentiel de CE coach**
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
    - **Pastille de validation du compte** (à côté du libellé de la source) +
      bouton **Vérifier** : « le compte fonctionne-t-il toujours ? » — la
      vérification demande à la plateforme (Zone 1, `listAccounts`) si le
      compte lié y est **encore listé** sous les identifiants de la connexion
      (`POST /api/v1/accounts/:id/check`) : **verte** « Compte OK » /
      **rouge** « Compte absent » / **grise** « Non vérifié » (jamais
      vérifié). Le résultat est tracé (`last_check_at` / `last_check_ok`)
      avec la date de la dernière vérification (infobulle) ; une erreur de
      transport (réseau, auth, quota) s'affiche en ligne et **n'écrase pas**
      le statut stocké. Indépendante de la « vérification » de la connexion
      (écran 1).
  - Aucune donnée de séances n'est affichée : la UI ne lit PAS de données
    (les lectures se font en direct par le pare-feu, côté MCP / API).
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

## 3. Authentification Multi-Coach & MFA

L'auth de l'UI est **toujours active** : un déploiement héberge plusieurs
comptes (un **admin** pur + un ou plusieurs **coachs**), et il y a toujours
au moins un admin. Le login est **username + mot de passe + code TOTP** :
le champ TOTP est **toujours saisi** (ignoré par le serveur si le compte
n'a pas de MFA — pas de fuite « qui a MFA »). La session est un cookie
`halex_session` (HttpOnly, SameSite=Lax, 12 h glissantes, en mémoire : un
redémarrage du processus = tout le monde se reconnecte) qui porte
`{ coachId, isAdmin, username }` — c'est l'autorité du **scoping** :
toute route `/api/v1/*` ne touche que les lignes DE CE COACH.

- **Mot de passe** : scrypt natif (`saltHex:hashHex`, `node:crypto` —
  `src/auth/password.ts`).
- **MFA (TOTP)** : RFC 6238, période 30 s, fenêtre ±1 pas ; le secret
  base32 est **chiffré** (vault AES-256-GCM) dans `coaches.totp_secret`
  (NULL = pas de MFA).
- **Bootstrap (1er lancement UNIQUEMENT)** : `HALEX_ADMIN_USERNAME` +
  `HALEX_ADMIN_PASSWORD` sont **requis** (refus de démarrage sinon — pas
  de mode dev) et créent le 1er **admin** (pur : pas de MFA, pas de
  clé MCP, aucune donnée à lui). Après le 1er lancement, les comptes
  vivent dans la base : ces env ne sont PLUS lus (supprimables du
  `.env`) — cf `docs/architecture.md` §5 et `docs/data_model.md` §5.
- **Nouveaux coachs** : créés par l'admin (écran « Administration ») —
  la clé MCP Bearer + le secret TOTP sont **générés à la création** et
  affichés **UNE SEULE FOIS** (modale) — à transmettre **hors bande**
  (jamais par l'UI, jamais re-chargeables) ; pas d'auto-inscription, le
  site est public sur Internet.

**Écran de login :** le client n'a aucune autorité — `GET
/api/v1/auth/status` (public) répond `{ authenticated, username, isAdmin }`
et `GET /api/v1/auth/me` (session) donne le profil. Le bouton
**Déconnexion** (en-tête, à droite) détruit la session.

**Anti force brute :** 10 échecs par IP sur 10 minutes ⇒ 10 minutes de
pause (429) ; message d'échec **unique** (pas de distinction « mauvais mot
de passe » / « mauvais code »).

**Zone 1 uniquement** : cette session concerne l'UI / API privée — pas le
MCP (`/mcp` a sa propre **clé Bearer par coach**, cf
`docs/features/mcp.md` §5).

---

## 4. Écran « Ma sécurité » (auto-service du compte connecté)

Accessible par **tous** les comptes (admin et coach) — gère **son propre**
compte, jamais celui d'un autre :

- **Profil** : identifiant, rôle (Coach / Administration), MFA requise ou
  non, état de sa clé MCP (posée + date).
- **MFA (TOTP)** : « Activer le MFA » / « Ré-enregistrer le MFA » — un
  **nouveau** secret est généré et affiché **UNE SEULE FOIS** (+ URI
  `otpauth://`) ; le coach rescanne son appli et confirme avec son 1er
  code.
- **Clé MCP** : « Réinitialiser la clé MCP » — une **nouvelle** clé est
  générée (l'ancienne immédiatement morte) et affichée **UNE SEULE
  FOIS** ; le coach la reconfigure dans son agent IA. *Session admin :
  le bloc n'est pas affiché* (l'admin n'a AUCUNE clé MCP).
- **Mot de passe** : changement auto-service (le mdp actuel est exigé).

Les secrets (TOTP, clé) sont des **modales « affichée une seule fois »**
— jamais re-chargeables (le plaintext n'est jamais stocké).

---

## 5. Écran « Administration » (session ADMIN uniquement)

Affiché **uniquement** pour une session admin (la route `/api/v1/admin/*`
répond 403 sinon, et l'onglet n'est pas dans la nav d'un coach simple).
L'admin est **pur** : il gère les **comptes** et voit des **compteurs**
(n° d'athlètes, n° de connexions) — **jamais de donnée athlète**.

- **Créer un compte coach** : identifiant, nom d'affichage, mot de passe
  (8+), MFA requis (oui/non). À la création, la **clé MCP Bearer** et le
  **secret TOTP** sont générés et affichés **UNE SEULE FOIS** (modale) —
  à transmettre **hors bande** (jamais par l'UI, jamais
  re-chargeables).
- **Liste des comptes** : rôle, actif/désactivé, MFA, clé MCP posée,
  **charge** (`N athlète(s) · N connexion(s)`) — des compteurs, pas des
  données.
- **Par compte** :
  - **Réinitialiser la clé MCP** (nouvelle clé, affichée une seule fois) ;
  - **Réinitialiser le TOTP** (nouveau secret, affiché une seule fois) ;
  - **Réinitialiser le mdp** (nouveau mot de passe) ;
  - **Activer / Désactiver** ;
  - **Supprimer** (modale de confirmation) — **CASCADE** : ses athlètes,
    connexions et politiques sont vidés (rien ne reste, pas de fuite).
- **Garde** : pas de suppression ni de désactivation du **dernier admin
  actif** (refus `409` remonté en message).
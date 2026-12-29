# Feature Spec : Espace Coach (Application Locale HALex)

## 1. Objectif
Fournir au coach une interface web locale simple, rapide et claire (`http://127.0.0.1:3400`) pour gérer ses connexions aux plateformes, associer ses athlètes sous un pseudonyme, contrôler la visibilité des champs exposés à l'IA et vérifier l'état des connexions. L'interface **ne lit aucune donnée** de séances ni de métriques : ces lectures se font **en direct** via le pare-feu (MCP / API).

**Multi-coach :** un déploiement héberge plusieurs coachs **entièrement isolés** (chacun dispose de son référentiel `ATH-XXX`, de ses connexions, de sa clé MCP et de son OTP) ainsi qu'un **administrateur pur** qui crée et gère les comptes sans jamais voir de données athlètes.
* L'interface s'adapte au rôle de la session : chaque coach ne voit que ses propres données.
* La navigation de l'**administrateur** n'affiche que **« Ma sécurité »** et **« Administration »** (toutes les routes hors `/auth`, `/instance` et `/admin` retournent **403**).
* Le bouton **Déconnexion** est situé en haut à droite dans l'en-tête.

---

## 2. Écrans & Parcours V1

### Écran 1 : Connexions Plateformes (`/connections`)
* **Une carte par plateforme** (**Nolio**, **TrainHeroic**, **Garmin**, **QuickCoach**, et toute future source du registre), marquée du tampon **BROUILLON** (si la clé d'activation `HALEX_MOCK_NOLIO` / `HALEX_MOCK_TRAINHEROIC` / `HALEX_MOCK_GARMIN` / `HALEX_MOCK_QUICKCOACH` est active pour la source) ou **OFFICIELLE**.
* **Mode brouillon :** aucune saisie d'identifiants n'est requise. Le bouton **Activer le brouillon** crée une connexion factice pointant vers une fausse API en mémoire (l'autorité du brouillon est la **clé d'env** `HALEX_MOCK_<SOURCE>` — plus de `base_url` dans l'UI ; zéro réseau, état éphémère réinitialisé au redémarrage).
  * Dès qu'au moins une clé brouillon est active, toute la session opère sur la base dédiée (`HALEX_MOCK_DB_PATH`), signalée par une bannière en haut de l'interface, sans jamais polluer la base réelle — cf. [mock.md](mock.md).
* **Mode officiel :** le bouton **Configurer la connexion** ouvre un formulaire dynamique généré depuis le `authSchema` (clé API, token OAuth, ou identifiant/mot de passe selon la plateforme). Les secrets sont chiffrés immédiatement et ne sont jamais réaffichés en clair (`••••••••`).
* **Vérification automatique à la création :** le bouton **Enregistrer (chiffré)** crée la connexion et lance d'office la vérification (la passe unique `listAccounts` : credentials valides + comptes découverts, sans copier de séances ni de métriques). La réponse porte le résultat (« Créée — 2 comptes découverts » / « Créée — échec de vérification : … ») ; en échec, la connexion persiste et la re-vérification se fait depuis l'écran Athlètes. **Aucun bouton Tester ni Vérifier** sur cet écran : la carte affiche la date de dernière vérification et l'éventuelle erreur.
* **Suppression :** modale de confirmation puis `DELETE /api/v1/connections/:id` (la suppression en cascade vide les comptes et liens associés).
* **Garmin — rappel, pas de connexion générique :** la carte Garmin n'a ni « Configurer la connexion » ni « Activer le brouillon » : la connexion se crée **sur la fiche de l'athlète** (écran 02), en **un des trois modes exclusifs** — **clé API** (1 clé = 1 compte, lecture seule, révocable par l'athlète), **SSO** (e-mail + mot de passe de l'athlète saisis par le coach, lecture + écriture) ou **SSO sans mot de passe** (l'athlète se connecte **lui-même** via un **lien temporaire** : HALex ne tient que la `refresh_token` DI, lecture + écriture). Le bouton **Ouvrir les fiches athlètes** mène à l'écran 02. Les connexions Garmin **ne sont pas affichées** dans la liste de droite (pas de clé/identifiant à exposer ici) : leur gestion — y compris la **suppression** — se fait sur la fiche athlète ; en brouillon, la saisie sur la fiche est pré-remplie `mock`.
* **QuickCoach — carte du COACH, capture unique :** carte standard (formulaire dynamique, dans l'ordre : **e-mail** du compte coach → bouton **« Envoyer le code »** → **code à usage unique** ; il **n'y a pas de mot de passe** QuickCoach : le code EST le login ; l'URL n'est plus saisie dans l'UI — l'URL de référence QuickCoach est toujours utilisée). Le bouton **« Envoyer le code »** fait appeler `sendLogInCode` côté serveur : le code arrive dans la **boîte mail** du compte (jamais affiché par HALex) ; le coach le colle, puis **Enregistrer (chiffré)** : la vérification d'office exécute la **capture** (`twoFactor.verifyCodeAndLogin` — le code a déjà été envoyé, **pas de double e-mail** — qui **pose le cookie `autologin_token`**) : HALex le **capture**, le **chiffre** (AES-256-GCM) et le **persiste** ; l'e-mail + le code sont **JETÉS** (la ligne est **re-chiffrée** sur `autologin_token` seul — identique au mode lien Garmin : plus aucun secret de niveau compte au repos). Les **comptes découverts sont les clients du coach** — chacun se rattache à une fiche `ATH-XXX` (écran 2), comme le roster Nolio/TrainHeroic. En brouillon : « Activer le brouillon » comme les autres sources (autorité : la **clé d'env** `HALEX_MOCK_QUICKCOACH`, 3 comptes : 1 `self` + 2 clients démo). Voir [quickcoach.md](quickcoach.md) §1bis.

### Écran 2 : Référentiel des Athlètes & Liaison de Comptes (`/athletes`)
* **Comptes découverts non liés (affichés en premier) :** liste par source tous les comptes externes non rattachés à un `ATH-XXX` (`GET /api/v1/links/available`). Chaque ligne ouvre la modale de rattachement vers un athlète existant ou permet de créer une nouvelle fiche.
  * **Garmin — « Supprimer » la connexion :** pour une source `garmin` (1 compte = 1 connexion), la ligne porte aussi **Supprimer** : modale de confirmation puis `DELETE /api/v1/connections/:id` — les identifiants chiffrés (clé API ou e-mail/mot de passe SSO) et le compte sont purgés de HALex (aucune écriture plateforme). Indispensable car la connexion Garmin **est éphémère** : pour re-suivre cette personne, il faudra ressaisir la connexion sur la fiche.
* **Création d'une fiche :** soit depuis un compte découvert (option « + Nouvel athlète » dans la modale de rattachement), soit **directement** via le bouton **Nouvelle fiche vide** (barre de filtres) : modale « Nom réel + Pseudo IA » → `POST /api/v1/athletes`, la fiche naît **sans aucun compte lié** (rattachement des comptes plus tard).
  * **Nom réel :** pré-rempli avec le nom retourné par la plateforme (nettoyé des décorations du connecteur comme « (compte personnel) ») et modifiable.
  * **Pseudo IA :** suggéré au format `initiales_motcode` (ex. `jpc_faucon`, déterministe selon le nom) et modifiable. Il doit être unique dans le référentiel du coach (insensible à la casse) : un suffixe `_2`, `_3` est ajouté si la suggestion existe déjà, et l'API renvoie **`409`** en cas de doublon (`POST` / `PATCH /api/v1/athletes`).
* **Rattachement multi-sources :** un compte découvert peut être lié à une fiche `ATH-XXX` déjà existante portant d'autres plateformes. La modale affiche les sources déjà liées avant confirmation.
* **Trois rectangles Garmin (par fiche) — modes exclusifs :** « Garmin · clé API », « Garmin · SSO (e-mail + mdp) » et « Garmin SSO — lien temporaire ». Ils s'affichent sur chaque fiche **sans** liaison garmin et **disparaissent tous trois** dès qu'elle en porte une (**1 mode par athlète** : l'un étant lié, les autres sont masqués — la contrainte est aussi forcée côté serveur, `409` sur la 2ᵉ liaison). Le bouton cliqué fixe le mode de la modale (une étape) :
  * **Clé API :** saisie de la clé (chiffrée AES-256-GCM, jamais réaffichée). L'URL n'est plus saisie dans l'UI (l'URL de référence du mode est toujours utilisée) ; en brouillon : clé pré-remplie `mock`.
  * **SSO :** e-mail + mot de passe Garmin **de l'athlète** (mémoire uniquement — **jetés** après la vérification d'office : seule la `refresh_token` persiste, chiffrée, comme le mode lien). L'URL n'est plus saisie dans l'UI (l'URL de référence du mode est toujours utilisée) ; en brouillon : `mock`/`mock` pré-remplis.
  * **Lien temporaire (« sans mot de passe ») :** pas de saisie de credentials dans HALex — le bouton ouvre une modale qui génère un **code à usage unique** (`POST /api/v1/athletes/:id/garmin-invite` : TTL 30 min, 3 tentatives de credentials) et affiche l'**URL absolue** du lien (le serveur renvoie le **chemin** `/garmin-link/<code>` que l'UI **résout contre l'URL de la page** — même règle que les appels API : le préfixe `/halex` vient de l'UI, le serveur est « à la racine » derrière Caddy) avec un bouton **Copier** ; le coach l'envoie à l'athlète, qui **ouvre le lien SANS session HALex** : la page publique ne montre que le **pseudo `ATH-XXX`** (jamais le nom réel) — elle est **EN/FR** (même clé `halex-ui-lang` que l'UI coach — cf. [garmin.md](garmin.md) §1quater) — et un formulaire « E-mail Garmin / mot de passe » — l'athlète y saisit **SON** e-mail + mdp (le navigateur ne parle jamais à Garmin : TLS vers HALex). HALex exécute le **flux SSO d'office** puis **jette l'e-mail + le mot de passe** : **seule la `refresh_token` persiste** (cf. [garmin.md](garmin.md) §1quater). Le lien est **consommé** à la 1ʳᵉ connexion réussie (2ᵉ POST `404`) ; 3 échecs de credentials le **verrouillent** (`423`) ; la fiche déjà liée à un Garmin refuse le lien (`409` — exclusion mutuelle ci-dessus). Le bouton **« Vérifier la connexion »** recharge le référentiel : dès que la fiche porte un lien Garmin, la modale se ferme (la fiche passe alors au **Supprimer** comme les autres modes Garmin — voir le sous-bloc compte ci-après). Pendant la génération/le traitement, la modale affiche l'**indicateur de chargement** habituel. Après la connexion réussie, la **page publique** affiche aussi le **lien de révocation** auto-service (le coach peut l'envoyer à l'athlète qui veut couper l'accès — voir le sous-bloc compte ci-après).
  * → **Créer + lier à ATH-XXX** : création de la connexion + vérification d'office (échange de token en mode clé, login SSO abouti en mode SSO = la passe unique) + liaison du compte unique à la fiche. Pendant le traitement (le login SSO + l'échange de tokens prennent quelques secondes — flux non officiel, sans SLA), la modale affiche un **indicateur « chargement »** (anneau animé + ligne de statut, bouton « Création + liaison… » et Annuler désactivés) jusqu'à la réponse du serveur. En échec de vérification : la connexion orpheline (aucun compte à rattacher) est supprimée, l'erreur remontée, les credentials restent ressaisissables dans la modale.
* **Raccourci « Confidentialité » (par fiche) :** mène à l'écran 03 (Gouvernance & confidentialité) sur l'onglet **Surcharge par athlète** avec cette fiche pré-sélectionnée. La navigation par la barre de navigation repart du comportement par défaut de l'écran (aucune fiche imposée).
* **Référentiel filtrable :**
  * Par statut : **Tous / Liés / Non liés**.
  * Par plateforme : **Toutes / Nolio / TrainHeroic / Garmin** (et toute future source du registre).
  * Par nombre de plateformes liées : **1, 2, 3+**.
* **Cartes athlètes :** chaque fiche affiche un sous-bloc par plateforme (nom de la source et prénom + nom issus de `platform_accounts.external_name`). Aucune donnée de séance n'est affichée et aucune URL de « page publique » n'est exposée.
  * **Pastille d'état du compte :** initialisée **d'office à la liaison** (le compte vient de la liste découverte, donc présent : `last_check_ok = 1`, `last_check_at` = horodatage, zéro appel réseau) — **verte** (« Compte OK ») / **rouge** (« Compte absent ») / **grise** (« Non vérifié »). Une connexion **révoquée** passe au statut **« Révoqué »** en **priorité** (état le plus fort, même si le compte était « OK ») : la `refresh_token` est supprimée définitivement au repos, plus aucune donnée ne transite — le compte reste lié et visible. Le bouton **Vérifier maintenant** (le seul verbe de vérification, situé ici) relance la passe unique sur chaque connexion : credentials + découverte + rafraîchissement du statut de tous les comptes liés (présent dans la liste fraîche = 1, absent = 0).
   * **Délier un compte d'une fiche (sources multi-comptes) :** chaque sous-bloc de compte lié porte le bouton **Délier** : modale de confirmation puis `DELETE /api/v1/athletes/:id/links/:linkId` (la liaison est retirée). La source sort **immédiatement** de l'aperçu « Ce que voit l'IA » et des lectures MCP de cet athlète ; le compte réapparaît dans la liste « comptes non liés » (haut de l'écran) et reste rattachable. Action **purement locale** : aucune écriture plateforme, les autres sources de la fiche sont intactes, et la connexion (credentials) n'est pas touchée. Pour une source **garmin** (clé API, SSO e-mail+mdp, ou SSO sans mot de passe), le sous-bloc porte **Supprimer** (pas de « Délier ») : modale de confirmation puis `DELETE /api/v1/connections/:id` — purge les identifiants chiffrés (clé API, ou `refresh_token` DI selon le mode — les DEUX modes SSO n'en tiennent qu'une) + le compte + la liaison de la fiche (cascade SQLite), aucune écriture plateforme. (Un « Délier » Garmin laisserait une connexion orphelinée sans compte à re-rattacher ; d'où la suppression directe.)
   * **Révocation auto-service Garmin (par fiche) :** le sous-bloc Garmin porte aussi **Révoquer…** (masqué dès que le compte est révoqué) : modale → `POST /api/v1/athletes/:id/garmin-revoke` génère le **lien de révocation** (1 par connexion vivante : le régénérer **remplace** l'ancien) affiché avec **Copier le lien** ; l'athlète l'ouvre **SANS session HALex** (page publique : pseudo `ATH-XXX` seulement + bouton « Révoquer l'accès »). Effet : la connexion **persiste** (compte au statut « Révoqué », pas de suppression) mais la `refresh_token` est **supprimée définitivement au repos** et le cache « live » est purgé → plus aucune donnée ne transite (les lectures en direct filtrent `revoked_at IS NULL` : vide, pas d'erreur) ; le sync la **saute** (`revoked: true`). Mode **clé API** : refus `409` (l'athlète révoque SA clé dans SON compte Garmin). « Révoquer… » ≠ « Supprimer » : la suppression reste le **purge total**. Cf. [garmin.md](garmin.md) §1quinquies.
* **Suppression de fiche :** modale de confirmation puis `DELETE /api/v1/athletes/:id` (cascade sur `athlete_links`). La suppression est purement locale et ne touche pas aux données sur Nolio ou TrainHeroic.

### Écran 3 : Gouvernance des Données & Confidentialité (`/privacy`)
* **Organisation par plateforme :** un bloc par source (avec son libellé et le compteur de clés actives), découpé par catégorie (Séances, Biométrie/Readiness, Commentaires & Santé). Jamais de liste plate mélangeant plusieurs sources.
* **Politique globale & surcharge par athlète (`ATH-042`) :** interrupteur **Exposer au LLM / MCP** (`ON` / `OFF`) par champ. L'onglet de surcharge affiche toujours l'état effectif de **tous** les champs, avec un indicateur de provenance (**surcharge** ou **global**). Pendant l'écriture d'un réglage (la bascule correspondante est **désactivée + animée** et le libellé **exposé/masqué** passe à « … »), la politique est appliquée puis la liste et la prévisualisation « Ce que voit l'IA » se rafraîchissent.
* **Confidentialité par défaut :** les champs sensibles sont à `OFF` avec le badge **Masqué par défaut**. Les champs structurels affichent **Bloqué structurellement** (sans interrupteur).
* **Modale d'avertissement obligatoire :** activer un champ sensible ouvre une confirmation expliquant le risque de confidentialité (données de santé ou identifiantes couvertes par la Loi 25, le RGPD, HIPAA, etc.) avant d'enregistrer.
* **Prévisualisation JSON en direct (« Ce que voit l'IA ») :** permet d'inspecter la charge utile anonymisée retournée par le serveur MCP pour `ATH-042`. L'affichage est **fenêtré** : seules les `N` premières entrées sont montrées (défaut 25) ; le bouton **« Afficher plus »** double la fenêtre (25 → 50 → …, plafond 500) via une vraie requête serveur, et une **modale de chargement** (non fermable) est affichée pendant le chargement initial, le rafraîchissement (après une bascule de politique) et la demande « en récupérer plus » — n'apparaissant que si la requête dure plus de 250 ms (pas d'éclair sur les réponses instantanées du brouillon).

---

## 3. Authentification Multi-Coach & MFA

L'authentification est **toujours active** (il existe toujours au moins un administrateur). La connexion demande **nom d'utilisateur + mot de passe + code TOTP** (le champ TOTP est toujours présent et simplement ignoré côté serveur si la MFA est désactivée, afin de ne pas révéler quels comptes l'utilisent).

La session repose sur un cookie `halex_session` (`HttpOnly`, `SameSite=Lax`, 12 h glissantes, stocké en mémoire) portant `{ coachId, isAdmin, username }`. Chaque route `/api/v1/*` ne manipule que les données de ce `coachId`.

* **Mot de passe :** `scrypt` natif (`saltHex:hashHex`, `src/auth/password.ts`).
* **MFA (TOTP) :** RFC 6238 (période 30 s, fenêtre ±1 pas) ; secret base32 chiffré AES-256-GCM dans `coaches.totp_secret` (`NULL` si désactivée).
* **Bootstrap (1er lancement uniquement) :** `HALEX_ADMIN_USERNAME` et `HALEX_ADMIN_PASSWORD` sont requis sur base vide (démarrage refusé sinon) pour créer le premier administrateur pur — cf. [data_model.md](../data_model.md) §5.
* **Nouveaux coachs :** créés par l'administrateur dans **Administration** (pas d'auto-inscription). La clé MCP Bearer et le secret TOTP sont générés à la création et affichés **une seule fois** pour transmission hors bande.
* **Points d'API auth :** `GET /api/v1/auth/status` (public : `{ authenticated, username, isAdmin }`) et `GET /api/v1/auth/me` (session).
* **Anti force brute :** 10 échecs par IP sur 10 minutes entraînent un blocage de 10 minutes (`429`), avec un message d'erreur unique (sans distinguer mot de passe et code TOTP).
* **Portée :** cette session protège uniquement la Zone 1 (UI et API privée). Le serveur `/mcp` utilise sa propre **clé Bearer par coach** (voir [mcp.md](mcp.md)).

---

## 4. Écran « Ma sécurité » (auto-service)

Accessible à tous les comptes (admin et coach) pour gérer uniquement son propre profil :
* **Profil :** identifiant, rôle, statut MFA, et état de la clé MCP (présence et date).
* **MFA (TOTP) :** activer ou ré-enregistrer la MFA génère un nouveau secret affiché **une seule fois** (+ URI `otpauth://`), à confirmer avec un premier code.
* **Clé MCP :** réinitialiser la clé invalide immédiatement l'ancienne et affiche la nouvelle **une seule fois**. *(Masqué pour les comptes administrateur.)*
* **Mot de passe :** modification après saisie du mot de passe actuel.

---

## 5. Écran « Administration » (admin uniquement)

Visible et accessible uniquement aux administrateurs (`403` sur `/api/v1/admin/*` sinon). L'administrateur gère les comptes et voit des compteurs d'usage (`N athlète(s) · N connexion(s)`), jamais de données athlètes.

* **Création de coach :** identifiant, nom d'affichage, mot de passe (8+ caractères), MFA requise (`oui`/`non`). La clé MCP Bearer et le secret TOTP sont générés et affichés **une seule fois**.
* **Actions par compte :**
  * réinitialiser la clé MCP (affichée une seule fois) ;
  * réinitialiser le secret TOTP (affiché une seule fois) ;
  * réinitialiser le mot de passe ;
  * activer ou désactiver le compte ;
  * supprimer le compte (avec confirmation et suppression en cascade de ses athlètes, connexions et politiques).
* **Garde-fou :** impossible de supprimer ou de désactiver le **dernier administrateur actif** (retourne `409`).

---

## 6. Langue de l'UI (EN / FR)

L'interface Coach est **bilingue EN / FR** :

* **Chaînes dans les ressources :** toutes les chaînes affichées vivent dans les fichiers de ressources `src/web/ui/src/i18n/{fr,en}.ts` (clés plates `domaine.item` + interpolation `{param}`) — aucun texte durci dans les vues. Le français est la langue de référence ; `en.ts` est typé `Record<TKey, string>` sur le jeu de clés FR : une clé manquante (ou superflue) en EN fait **échouer le typecheck** — la parité EN/FR est garantie par construction.
* **Défaut = navigateur :** sans choix forcé, la langue suit `navigator.language` (préfixe `fr` → français, tout le reste → anglais).
* **Langue forcée (option de l'UI) :** le sélecteur **Auto (navigateur) / English / Français** se trouve dans l'en-tête de l'App (et sur l'écran de login) ; le choix est persisté dans `localStorage` (`halex-ui-lang`) et s'applique immédiatement à toute l'UI, y compris l'écran de login.
* **Document :** `<html lang>`, `<title>` et `<meta name="description">` sont mis à jour dynamiquement au démarrage et à chaque changement de langue (`index.html` garde un repli statique `lang="fr"`).
* **Hors périmètre (resté en français) :** les messages **serveur** (erreurs API/MCP) et la **page publique** `garmin-link` ne sont pas des chaînes d'UI Coach — ils restent en français.

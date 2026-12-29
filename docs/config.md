# Configuration des Plateformes (obtention des credentials)

Cette page indique **où obtenir** les credentials de chaque plateforme et **où les saisir** dans HALex. Les mécanismes de sécurité et les flux détaillés : [garmin.md](features/garmin.md) (Garmin) et [confidentiality_proxy.md](features/confidentiality_proxy.md) (contrats des connecteurs).

## Nolio

Rendez-vous dans le [portail développeur](https://www.nolio.io/developers/) de Nolio,

API > Application personnelle :

![nolio](./img/nolio-menu.png)

Validez les permissions globales des tokens :

![nolio permissions](./img/nolio-permissions.png)

Cliquez sur `Générer un token` et vous définissez les permissions héritées :

![nolio token permissions](./img/nolio-token-permissions.png)

Ensuite, copiez le token dans HALex et garder l'URL par défaut (ce qui est recommandé, car vide = valeur par défaut) :

![nolio token](./img/nolio-your-token.png)

## Garmin

Le connecteur Garmin s'authentifie par **trois modes exclusifs par athlète** (1 mode par fiche `ATH-XXX`) :

**Mode « clé API »** (Personal API, **lecture seule**) :

1. L'athlète crée **sa** clé API Garmin dans son compte développeur Garmin (programme Personal API, base `personal.connectapi.garmin.com`).
2. Il la transmet **hors bande** au coach (jamais d'identifiant ni de mot de passe Garmin).
3. Dans HALex, fiche athlète → « Garmin · clé API » : saisir la clé (`api_key`) — l'URL n'est plus saisie dans l'UI (l'URL de référence du mode est toujours utilisée).

**1 clé = 1 compte** : le compte = la clé, à rattacher à la fiche `ATH-XXX` de l'athlète. La clé est **révocable à tout moment** par l'athlète et chiffrée au repos par HALex (AES-256-GCM).

**Mode « SSO »** (e-mail + mot de passe de l'athlète, lecture + **écriture**/planification) :

1. L'athlète fournit son **e-mail** + son **mot de passe** Garmin (compte Garmin Connect) au coach, hors bande.
2. Dans HALex, fiche athlète → « Garmin · SSO (e-mail + mdp) » : saisir les deux champs — l'URL n'est plus saisie dans l'UI (l'URL de référence du mode est toujours utilisée).
3. Le login aboutit (la passe de vérification unique) : ensuite l'e-mail + le mot de passe sont **jetés** (mémoire uniquement — ni tenus, ni réaffichés) et **seul le `refresh_token` persiste** (chiffré AES-256-GCM) — la session tient du **rafraîchissement silencieux** (pas de re-login, survit aux redémarrages), identique au mode lien.

> ⚠️ Le mode SSO s'appuie sur le **SSO mobile Garmin non officiel** (fragile : Cloudflare, 2FA/MFA, captcha, `429` — aucun SLA) et fait **transiter** le mot de passe Garmin de l'athlète à la création (mémoire uniquement — **jeté** après la vérification : plus aucun secret de niveau compte tenu au repos, seule la `refresh_token` chiffrée) : à réserver aux athlètes d'accord pour le suivi + planning Garmin, et à **révoquer** (lien auto-service de la fiche, ou mot de passe Garmin changé côté plateforme) en cas de fin de relation. Voir [garmin.md](features/garmin.md) §1ter.

**Mode « SSO — sans mot de passe »** (lien temporaire, lecture + **écriture**/planification) :

1. Dans HALex, fiche athlète → « Garmin SSO — lien temporaire » : le serveur génère un **code à usage unique** (TTL 30 min, 3 tentatives) ; le coach **copie l'URL** `…/garmin-link/<code>` (l'UI la résout contre l'URL de la page : le **préfixe** `/halex` d'un déploiement derrière Caddy est **inclus**) et l'envoie à l'athlète.
2. L'athlète **ouvre le lien SANS session HALex** (la page ne montre que son pseudo `ATH-XXX` — la page est **EN/FR** : auto-détection `Accept-Language` + option sur la page persistée `halex-ui-lang`, la même clé que l'UI coach) et y saisit **SON** e-mail + mot de passe Garmin : le navigateur ne parle **jamais** à Garmin (TLS vers HALex).
3. HALex exécute le flux SSO d'office puis **jette l'e-mail + le mot de passe** : **seul le `refresh_token` persiste** (chiffré AES-256-GCM) — le rafraîchissement est **silencieux** (`grant_type=refresh_token`), sans re-login, et survit aux redémarrages. La fiche est liée automatiquement ; le lien est consommé.
4. Fin de relation : l'athlète **révoque** via le **lien auto-service** généré par le coach (bouton « Révoquer… » de la fiche — la `refresh_token` est **supprimée définitivement au repos**, le compte passe au statut « Révoqué » dans l'UI, plus aucune donnée ne transite — `POST /garmin-revoke/<code>`) ou **change son mot de passe Garmin** (la `refresh_token` n'est plus valide, le rafraîchissement silencieux est refusé) ; le coach **Supprime** la connexion (purge totale).

> ⚠️ Même **SSO mobile non officiel** que le mode SSO (fragile : Cloudflare, 2FA/MFA, captcha, `429` — aucun SLA), mais HALex **ne tient plus** le mot de passe Garmin : si le rafraîchissement est refusé (mot de passe changé/révocation), il faut un **nouveau lien temporaire**. Voir [garmin.md](features/garmin.md) §1quater.

## QuickCoach

QuickCoach (`app.quickcoach.fit`) n'a **pas d'API publique** ni de tokens d'application : la **connexion est le compte du COACH** (pas de credentials à « obtenir » chez un fournisseur — le login QuickCoach est l'e-mail + le **code à usage unique envoyé par e-mail** du compte du coach). Le connecteur est **non-officiel** (API non documentée : DDP sur SockJS + REST interne « ampt ») — fragile, aucun SLA.

1. Dans HALex, écran Connexions → carte **QuickCoach** : le formulaire (généré dynamiquement) porte l'**e-mail** du compte coach, puis le bouton **« Envoyer le code »**, puis le **code à usage unique** — dans cet ordre (l'URL n'est plus saisie dans l'UI : l'URL de référence QuickCoach est toujours utilisée). Il **n'y a pas de mot de passe** QuickCoach : le code EST le login.
2. Le bouton **« Envoyer le code »** (HALex appelle `sendLogInCode` côté serveur) → le code à usage unique arrive dans la **boîte mail** du compte QuickCoach ; le coach le colle dans le formulaire.
3. À l'**Enregistrer (chiffré)**, la vérification d'office exécute la **capture** côté serveur : `twoFactor.verifyCodeAndLogin` (le code a déjà été envoyé au point 2 — **pas de double e-mail**), qui **pose le cookie `autologin_token`** — HALex le **capture**, le **chiffre** (AES-256-GCM) et le **persiste** ; l'e-mail + le code sont **JETÉS** (la ligne est **re-chiffrée** sur `autologin_token` seul — plus aucun secret de niveau compte au repos, identique au mode lien Garmin).
4. Les **comptes découverts sont les clients du coach** — chaque client se rattache à une fiche `ATH-XXX` (écran Athlètes), comme le roster Nolio/TrainHeroic.

> ⚠️ **Plus fragile que Garmin :** l'`autologin_token` n'a **pas de rafraîchissement** (invalidé au logout / si le compte le révoque) — à l'expiration/révocation : **re-capture** (re-créer la connexion), pas de repli. Fin de relation : le coach **Supprime** la connexion (purge — le token chiffré est purgé, aucune écriture plateforme). Voir [quickcoach.md](features/quickcoach.md) §1bis.

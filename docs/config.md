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
3. Dans HALex, fiche athlète → « Garmin · clé API » : saisir la clé (`api_key`) ; l'URL de base reste vide (valeur par défaut).

**1 clé = 1 compte** : le compte = la clé, à rattacher à la fiche `ATH-XXX` de l'athlète. La clé est **révocable à tout moment** par l'athlète et chiffrée au repos par HALex (AES-256-GCM).

**Mode « SSO »** (e-mail + mot de passe de l'athlète, lecture + **écriture**/planification) :

1. L'athlète fournit son **e-mail** + son **mot de passe** Garmin (compte Garmin Connect) au coach, hors bande.
2. Dans HALex, fiche athlète → « Garmin · SSO (e-mail + mdp) » : saisir les deux champs ; l'URL de base reste vide (valeur par défaut).
3. Le login aboutit (la passe de vérification unique) : ensuite l'e-mail + le mot de passe sont **jetés** (mémoire uniquement — ni tenus, ni réaffichés) et **seule la `refresh_token` persiste** (chiffrée AES-256-GCM) — la session tient du **rafraîchissement silencieux** (pas de re-login, survit aux redémarrages), identique au mode lien.

> ⚠️ Le mode SSO s'appuie sur le **SSO mobile Garmin non officiel** (fragile : Cloudflare, 2FA/MFA, captcha, `429` — aucun SLA) et fait **transiter** le mot de passe Garmin de l'athlète à la création (mémoire uniquement — **jeté** après la vérification : plus aucun secret de niveau compte tenu au repos, seule la `refresh_token` chiffrée) : à réserver aux athlètes d'accord pour le suivi + planning Garmin, et à **révoquer** (lien auto-service de la fiche, ou mot de passe Garmin changé côté plateforme) en cas de fin de relation. Voir [garmin.md](features/garmin.md) §1ter.

**Mode « SSO — sans mot de passe »** (lien temporaire, lecture + **écriture**/planification) :

1. Dans HALex, fiche athlète → « Garmin SSO — lien temporaire » : le serveur génère un **code à usage unique** (TTL 30 min, 3 tentatives) ; le coach **copie l'URL** `…/garmin-link/<code>` (l'UI la résout contre l'URL de la page : le **préfixe** `/halex` d'un déploiement derrière Caddy est **inclus**) et l'envoie à l'athlète.
2. L'athlète **ouvre le lien SANS session HALex** (la page ne montre que son pseudo `ATH-XXX` — la page est **EN/FR** : auto-détection `Accept-Language` + option sur la page persistée `halex-ui-lang`, la même clé que l'UI coach) et y saisit **SON** e-mail + mot de passe Garmin : le navigateur ne parle **jamais** à Garmin (TLS vers HALex).
3. HALex exécute le flux SSO d'office puis **jette l'e-mail + le mot de passe** : **seule la `refresh_token` persiste** (chiffrée AES-256-GCM) — le rafraîchissement est **silencieux** (`grant_type=refresh_token`), sans re-login, et survit aux redémarrages. La fiche est liée automatiquement ; le lien est consommé.
4. Fin de relation : l'athlète **révoque** via le **lien auto-service** généré par le coach (bouton « Révoquer… » de la fiche — la `refresh_token` est **supprimée définitivement au repos**, le compte passe au statut « Révoqué » dans l'UI, plus aucune donnée ne transite — `POST /garmin-revoke/<code>`) ou **change son mot de passe Garmin** (la `refresh_token` n'est plus valide, le rafraîchissement silencieux est refusé) ; le coach **Supprime** la connexion (purge totale).

> ⚠️ Même **SSO mobile non officiel** que le mode SSO (fragile : Cloudflare, 2FA/MFA, captcha, `429` — aucun SLA), mais HALex **ne tient plus** le mot de passe Garmin : si le rafraîchissement est refusé (mot de passe changé/révocation), il faut un **nouveau lien temporaire**. Voir [garmin.md](features/garmin.md) §1quater.

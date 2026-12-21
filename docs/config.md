# Configuration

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

Le connecteur Garmin s'authentifie par **deux modes exclusifs par athlète** (1 mode par fiche `ATH-XXX`) :

**Mode « clé API »** (Personal API, **lecture seule**) :

1. L'athlète crée **sa** clé API Garmin dans son compte développeur Garmin (programme Personal API, base `personal.connectapi.garmin.com`).
2. Il la transmet **hors bande** au coach (jamais d'identifiant ni de mot de passe Garmin).
3. Dans HALex, fiche athlète → « Garmin · clé API — ajouter » : saisir la clé (`api_key`) ; l'URL de base reste vide (valeur par défaut).

**1 clé = 1 compte** : le compte = la clé, à rattacher à la fiche `ATH-XXX` de l'athlète. La clé est **révocable à tout moment** par l'athlète et chiffrée au repos par HALex (AES-256-GCM).

**Mode « SSO »** (e-mail + mot de passe de l'athlète, lecture + **écriture**/planification) :

1. L'athlète fournit son **e-mail** + son **mot de passe** Garmin (compte Garmin Connect) au coach, hors bande.
2. Dans HALex, fiche athlète → « Garmin · SSO (e-mail + mdp) — ajouter » : saisir les deux champs ; l'URL de base reste vide (valeur par défaut).
3. Les credentials sont chiffrés au repos (AES-256-GCM, jamais réaffichés) ; la session SSO (`access_token`/`refresh_token`) est **en mémoire** (aucun token persisté, re-login au redémarrage).

> ⚠️ Le mode SSO s'appuie sur le **SSO mobile Garmin non officiel** (fragile : Cloudflare, 2FA/MFA, captcha, `429` — aucun SLA) et implique de tenir le mot de passe Garmin de l'athlète : à réserver aux athlètes d'accord pour le suivi + planning Garmin, et à **révoquer** côté Garmin en cas de fin de relation. Voir `docs/features/garmin.md` §1ter.
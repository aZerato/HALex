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

Le connecteur Garmin s'authentifie par **clé API** (Personal API, **lecture seule**) :

1. L'athlète crée **sa** clé API Garmin dans son compte développeur Garmin (programme Personal API, base `personal.connectapi.garmin.com`).
2. Il la transmet **hors bande** au coach (jamais d'identifiant ni de mot de passe Garmin).
3. Dans HALex, carte « Garmin » → **Configurer la connexion** : saisir la clé (`api_key`) ; l'URL de base reste vide (valeur par défaut).

**1 clé = 1 compte** : le compte découvert est le propre de la clé (`self`), à rattacher à la fiche `ATH-XXX` de l'athlète. La clé est **révocable à tout moment** par l'athlète et chiffrée au repos par HALex (AES-256-GCM).
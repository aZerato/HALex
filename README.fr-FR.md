<div align="center">

<img src="./docs/img/halex_logo.jpg" alt="HALex Logo" width="150"/>

</div>

---

[![English](https://img.shields.io/badge/Language-English-red)](README.md)
[![Français](https://img.shields.io/badge/Language-French-blue)](README.fr-FR.md)

[![M8ven Score](https://m8ven.ai/badge/mcp/azerato-halex-t3p976?v=75cb621600408839530daab0c75b5a04)](https://m8ven.ai/mcp/azerato-halex-t3p976?s=readme)

**Pour qui ?**
- Pour vous, que vous soyez coach avec plusieurs athlètes ou simplement athlète !

**Pourquoi ?**
- Regrouper plusieurs comptes/sources sous un seul alias (pseudonyme).
- Exposer à un agent IA (Claude, Hermes, etc.) des données sportives **anonymisées** (sans nom réel ni données sensibles).
- Piloter vos séances avec votre agent : obtenir des retours et des conseils, et même soumettre de nouvelles séances.

**Plateformes compatibles**
- [Nolio](https://www.nolio.io/) — utilise une clé d'API (voir [ici](./docs/config.md#nolio)) = (lecture/écriture)
- [TrainHeroic](https://www.trainheroic.com/) — utilise vos identifiants (nom d'utilisateur / mot de passe) = (lecture/écriture)
- [Garmin](https://connect.garmin.com/) — plusieurs moyens :
    - clé d'API personnelle pour vos athlètes (voir [ici](https://developer.garmin.com/gc-developer-program/personal/personal-api)) = (lecture) 
    - un mode utilisant vos identifiants (nom d'utilisateur / mot de passe) pour votre **PROPRE** compte = (lecture/écriture) mais seulement le refresh_token est conservé
    - lien temporaire qui invite votre athlète à se connecter avec son compte (nom d'utilisateur / mot de passe) mais seulement le refresh_token est conservé = (lecture/écriture)
        - Un lien est disponible dés que l'athlète synchronise son compte pour revoquer a tout moment son refresh_token

**MCP / API** : lecture/écriture **ciblée** (planification, passthrough) — chaque réponse passe par le filtre de confidentialité.

---
---

## Démo

### Dans votre agent

Exemple d'intégration dans Claude :

![claude](./docs/img/claude.png)

L'application expose le serveur MCP à l'adresse `https://votredomaine/HALex/mcp` :

![claude](./docs/img/claude-mcp.png)

![claude](./docs/img/claude-mcp-2.png)

---

### L'interface

Page d'authentification :

![halex auth](./docs/img/halex-auth.png)

#### Admin

Page de modification des paramètres de sécurité :

![halex sec](./docs/img/halex-admin-sec.png)

Page de gestion des comptes coachs :

![halex management](./docs/img/halex-admin-management.png)

---

#### Coach

EN / FR

Page de connexion à vos plateformes :

![halex ajouter une plateforme](./docs/img/halex-plateform.png)

---

##### Nolio

![halex ajouter une plateforme](./docs/img/halex-add-plateform-nolio.png)

(Comment obtenir sa clé d'API [ici](./docs/config.md#nolio))

---

##### TrainHeroic

![halex ajouter une plateforme](./docs/img/halex-add-plateform-th.png)

Liste des athlètes récupérés par plateforme :

![halex comptes de vos athlètes par plateforme](./docs/img/halex-athlete-accounts.png)

Vous pouvez ensuite associer les comptes d'un même athlète sous un alias. Par exemple, en commençant par son compte Nolio :

On sélectionne un alias existant ou, ici, on en crée un nouveau :

![halex créer un alias pour un compte Nolio](./docs/img/halex-alias-athlete-creation.png)

![halex lier le compte à ce nouvel alias](./docs/img/halex-alias-athlete-creation.png)

---

##### Garmin

![halex lier une clé API Garmin à un alias](./docs/img/halex-add-plateform-garmin.png)

Via clé d'API (lecture seulement) :

![halex lier une clé API Garmin à un alias](./docs/img/halex-add-plateform-garmin-apikey.png)

SSO (username / password) = idéal pour votre compte (ne conserve que le refresh_token) :

![halex lier Garmin username / password à un alias](./docs/img/halex-add-plateform-garmin-sso.png)

OU generer un lien temporaire pour un athlète pour une connexion SSO (refresh_token) :

![halex lier Garmin username / password à un alias](./docs/img/halex-add-plateform-garmin-ssolink.png)

![halex lier Garmin username / password à un alias](./docs/img/halex-add-plateform-garmin-ssolink-2.png)

Lien de revocation :

![halex lier Garmin username / password à un alias](./docs/img/halex-add-plateform-garmin-ssolink-3.png.png)

Enfin, vous retrouvez la liste complète de vos athlètes / alias :

![halex liste de vos alias avec les athlètes associés](./docs/img/halex-alias-athlete-accounts.png)

## Documentation

- [Documentation technique](./docs/architecture.md)
- [Guide de développement](./docs/dev.md)
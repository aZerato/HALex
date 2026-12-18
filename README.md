# HALex

**Pour qui ?** : 
- un coach ou vous !

**Pourquoi ?** : 
- Combiner plusieurs comptes/sources sous un seul alias / pseudonyme
- Expose à un agent IA (Claude, Hermes, ...) des données sportives **anonymisées** > jamais de nom réel et de données sensibles
- Puis vous pourrez commander vos séances / vos plateformes avec votre agent !

**Plateformes compatibles (read/write)** :
- [Nolio](https://www.nolio.io/) - vous devez générer une clé d'API avec les permissions nécessaires (voir [ici](./docs/config.md#nolio))
- [TrainHeroic](https://www.trainheroic.com/) - compte username / password

**Autre** :
- Tous les authentifications sont chiffrées (AES-256-GCM, clé `HALEX_MASTER_KEY`) mais également les noms réels.

**MCP / API** : lecture/écriture **ciblée** (planification, passthrough) — chaque réponse traverse le filtre

## Démo

### Dans votre agent

Exemple de l'intégration dans claude :

![claude](./docs/img/claude.png)

L'application expose sous https://votredomaine/HALex/mcp

![claude](./docs/img/claude-mcp.png)

![claude](./docs/img/claude-mcp-2.png)

### L'interface

Page d'authentification :

![halex auth](./docs/img/halex-auth.png)

#### Admin

La page pour modifier vos paramètres de sécurité :

![halex sec](./docs/img/halex-admin-sec.png)

La page pour gérer les comptes des coachs :

![halex management](./docs/img/halex-admin-management.png)

#### Coach

La page pour lier vos comptes :

![halex plateformes](./docs/img/halex-plateform.png)

Ajouter une connexion par exemple :

![halex ajouter une plateforme](./docs/img/halex-add-plateform.png)

La page affichant la liste des athlètes trouvés par plateforme :

![halex comptes de vos athlètes par plateforme](./docs/img/halex-athlete-accounts.png)

Ensuite vous pouvez lier les comptes de vos utilisateurs avec un alias, par exemple on commence avec le compte Nolio :

On commence par trouver ou mais ici on créait un alias :

![halex créer un alias pour un compte Nolio](./docs/img/halex-alias-athlete-creation.png)

![halex lier le compte à ce nouvel alias](./docs/img/halex-alias-athlete-creation.png)

On lie le compte TrainHeroic à ce même alias :

![halex lier un compte TrainHeroic à ce même alias](./docs/img/halex-th-alias-athlete-account.png)

Puis vous voyez la liste de vos athlètes / alias :

![halex liste de vos alias avec les athlètes associés](./docs/img/halex-alias-athlete-accounts.png)

## Docs

[Doc technique](./docs/architecture.md)

[Dev](./docs/dev.md)
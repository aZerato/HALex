<div align="center">

<img src="./docs/img/halex_logo.jpg" alt="HALex Logo" width="150"/>

</div>

---

[![English](https://img.shields.io/badge/Language-English-red)](README.md)
[![Français](https://img.shields.io/badge/Language-French-blue)](README.fr-FR.md)

[![M8ven Score](https://m8ven.ai/badge/mcp/azerato-halex-t3p976?v=75cb621600408839530daab0c75b5a04)](https://m8ven.ai/mcp/azerato-halex-t3p976?s=readme)

**Who is it for?**
- For you, whether you are a coach managing multiple athletes or simply an athlete!

**Why?**
- Group multiple accounts/sources under a single alias (pseudonym).
- Expose **anonymized** sports data (no real names or sensitive data) to an AI agent (Claude, Hermes, etc.).
- Drive your training with your agent: get feedback and advice, and even submit new workouts.

**Supported platforms**
- [Nolio](https://www.nolio.io/) — uses an API key (see [here](./docs/config.md#nolio)) = (read/write)
- [TrainHeroic](https://www.trainheroic.com/) — uses your credentials (username / password) = (read/write)
- [Garmin](https://connect.garmin.com/) — multiple mode :
    - personal API key for your athletes (see [here](https://developer.garmin.com/gc-developer-program/personal/personal-api)) = (read) 
    - credential-based mode (username / password) for your **OWN** account (only the refresh_token is encrypted and saved) = (read/write) 
    - via a tempory link (username / password) (only the refresh_token is encrypted and saved) = (read/write)
        - A revoke link is given to the athlete to revoke the refresh_token

**MCP / API**: **targeted** read/write (planning, passthrough) — every response goes through the privacy filter.

---
---

## Demo

### In your agent

Example integration in Claude:

![claude](./docs/img/fr/claude.png)

The app exposes the MCP server at `https://yourdomain/HALex/mcp`:

![claude](./docs/img/fr/claude-mcp.png)

![claude](./docs/img/fr/claude-mcp-2.png)

---

### The UI

Authentication page:

![halex auth](./docs/img/fr/halex-auth.png)

#### Admin

Security settings page:

![halex sec](./docs/img/fr/halex-admin-sec.png)

Coach account management page:

![halex management](./docs/img/fr/halex-admin-management.png)

---

#### Coach

Platform connections page:

![halex add a platform](./docs/img/fr/halex-plateform.png)

---

##### Nolio

![halex add a platform](./docs/img/fr/halex-add-plateform-nolio.png)


(How to get your API key [here](./docs/config.md#nolio))

---

##### TrainHeroic

![halex add a platform](./docs/img/fr/halex-add-plateform-th.png)

List of athletes discovered per platform:

![halex athlete accounts per platform](./docs/img/fr/halex-athlete-accounts.png)

You can then link an athlete's accounts under a single alias. For example, starting with their Nolio account:

Select an existing alias or, here, create a new one:

![halex create alias for a Nolio account](./docs/img/fr/halex-alias-athlete-creation.png)

![halex link account to this new alias](./docs/img/fr/halex-alias-athlete-creation.png)

Next, link their TrainHeroic account to that same alias:

![halex link TrainHeroic account to the same alias](./docs/img/fr/halex-th-alias-athlete-account.png)

---

##### Garmin

![halex link Garmin API key to an alias](./docs/img/fr/halex-add-plateform-garmin.png)

API Key:

![halex link Garmin API key to an alias](./docs/img/fr/halex-add-plateform-garmin-apikey.png)

(How to get your API key [here](https://developer.garmin.com/gc-developer-program/personal/personal-api))

SSO (username / password) = ideal for your account (keep only the refresh_token):

![halex link Garmin username / password to an alias](./docs/img/fr/halex-add-plateform-garmin-sso.png)

OR generate a link to an athlète for an SSO connexion (refresh_token):

![halex link Garmin username / password to an alias](./docs/img/fr/halex-add-plateform-garmin-ssolink.png)

![halex link Garmin username / password to an alias](./docs/img/fr/halex-add-plateform-garmin-ssolink-2.png)

Finally, you can view the full list of your athletes / aliases:

![halex list of aliases with linked athletes](./docs/img/fr/halex-alias-athlete-accounts.png)

## Documentation

- [Technical documentation](./docs/architecture.md)
- [Development guide](./docs/dev.md)
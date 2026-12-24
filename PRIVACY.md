# Privacy Policy for HALex

**Last updated:** December 2026

HALex is an open-source, self-hosted sports data aggregator and Model Context Protocol (MCP) server designed with privacy and data minimization at its core. This Privacy Policy explains how data is handled when you deploy, use, or connect an AI agent (such as Claude or ChatGPT) to a HALex instance.

---

## 1. Self-Hosted Model & Data Controller

HALex is distributed as open-source software under the Apache-2.0 License.

* **No central server:** The HALex project maintainers do **not** operate a centralized SaaS server, collect telemetry, or receive any user, coach, or athlete data.
* **Data Controller:** The individual or organization deploying and operating a HALex instance is the sole Data Controller responsible for configuring, securing, and managing the data processed by that instance.

---

## 2. Data Processed & Minimization

HALex strictly separates private data from AI-facing interfaces using a two-zone architecture:

* **Zone 1 (Local UI, API & Private Storage):** Stores coach accounts, encrypted credentials/API keys for connected sports platforms, and the mapping between real athlete profiles and their assigned pseudonyms (`ATH-XXX`). This zone is never directly exposed to AI agents.
* **Zone 2 (MCP Server & Anonymization Proxy):** Exposes **only** pseudonymized sports and training metrics (such as workouts, training load, intervals, and planned sessions) to authorized AI agents.

### What HALex Does NOT Collect or Share

* **No PII exposed to LLMs:** Real names, email addresses, physical addresses, and external platform account IDs are hard-blocked before any response leaves the MCP server.
* **No conversation logging:** HALex does not collect, store, or analyze your AI chat history, prompts, or unrelated conversational data.
* **No profiling or model training:** Data accessed through HALex is never sold, rented, used for advertising, or used to train AI models by the software maintainers.

---

## 3. Third-Party Platform Integrations

A self-hosted HALex instance may connect directly to third-party platforms configured by the coach or athlete:

* **Nolio** (API key — read/write)
* **TrainHeroic** (username/password credentials — read/write)
* **Garmin Connect** (personal API key for read-only athlete access, or credentials for own-account read/write)

Your use of these platforms is also governed by their respective privacy policies. HALex does not proxy these connections through any external server controlled by the project maintainers.

---

## 4. Security Measures

HALex implements the following safeguards by design:

* **Pseudonymization:** Athletes are represented exclusively by opaque alias codes (`ATH-XXX`) in all MCP responses.
* **Sensitive fields hidden by default:** Privacy filters strip sensitive or identifying attributes unless explicitly permitted by the instance administrator.
* **Multi-coach isolation:** Each coach account can only access the athletes and platform connections assigned to it.
* **Read-only by default with targeted writes:** Most MCP tools are read-only. Write actions (`halex_plan_workout` and `halex_platform_call`) are explicit, targeted, and recorded in local audit logs on the self-hosted instance.
* **Authentication & Encryption:** Access to the MCP endpoint should be secured via HTTPS/TLS and authenticated tokens/OAuth configured on the host instance.

---

## 5. Health & Fitness Data Disclaimer

HALex processes sports, training, and physiological performance metrics solely to support coaching and personal training workflows. HALex is **not** a medical device and does not provide medical advice, diagnosis, or treatment.

---

## 6. Data Retention, Revocation & Deletion

Because HALex is self-hosted, retention and deletion are controlled directly by the instance operator:

* **Retention:** Cached metrics and local audit logs (including passthrough write calls) remain on the host instance only for as long as configured by the operator.
* **Revoking AI access:** You can immediately revoke an AI agent's access by disconnecting the MCP connector in your AI client (Claude, ChatGPT, etc.) or rotating/revoking the authentication token on your HALex instance.
* **Data deletion:** Coaches and administrators can delete athlete aliases, disconnect third-party platforms, and purge stored credentials or local database files at any time directly from the HALex UI or host server.

If you are an athlete whose data is managed by a coach using HALex, please contact your coach directly to exercise your rights of access, rectification, or deletion (including under GDPR or Quebec's Law 25, where applicable).

---

## 7. Contact

For questions about the HALex open-source software or its privacy architecture, please open an issue or reach out via the GitHub repository:

* **Repository / Maintainer:** `aZerato` — <https://github.com/aZerato/HALex>

*For inquiries regarding a specific deployed instance, please contact the operator of that instance directly.*
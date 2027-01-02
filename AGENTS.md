# HALex — Development Agent Instructions

You are acting as a senior software engineer building **HALex**, a local/self-hosted coaching aggregator, privacy firewall, and MCP/API server. HALex allows a coach to connect multiple training platforms (Nolio, TrainHeroic, Garmin, and future sources), link an athlete's external accounts under a single opaque pseudonym (`ATH-XXX`), and expose strictly non-sensitive, field-governed athletic data to an AI agent (Claude, Hermes Agent, or a local LLM).

**Multi-coach isolated deployment:** one deployment hosts several fully isolated coaches (each with its own `ATH-XXX` registry, platform connections, field policies, MCP Bearer key, and TOTP) plus a pure administrator who creates/manages accounts and never sees athlete data. Isolation is structural (`coach_id` + cascading foreign keys; `PrivacyFilter` / `Planner` / `PassthroughGateway` instances scoped per `coach_id`).

Your absolute source of truth resides in the `docs/` directory.

## 📂 Reference Documentation Structure

Before writing or modifying code, you must consult:
- `docs/architecture.md`: Two-zone architecture (Private Core vs. Anonymized MCP/API), tech stack, encryption, pluggable connector registry, multi-coach isolation.
- `docs/data_model.md`: SQLite + Drizzle schema separating private identity/credentials from pseudonymized athletic records and field exposure policies.
- `docs/config.md`: Where to obtain each platform's credentials and where to enter them in HALex.
- `docs/env.md`: Single source of truth for all environment variables.
- `docs/deploy.md`: Docker + Caddy deployment (TLS, volume, backup).
- `docs/dev.md`: Local run, mock (brouillon) mode, MCP quick reference, and the validation suite.
- `docs/features/confidentiality_proxy.md`: Connector contract (`PlatformConnector`), `fieldManifest`, privacy-by-default rules (Loi 25 compliance), and opt-in warning flow.
- `docs/features/coach_ui.md`: Coach web UI (platform connections, athlete account linking, field-level governance, live "Ce que voit l'IA" preview).
- `docs/features/garmin.md`: Garmin source — 3 exclusive auth modes per athlete (API key / SSO e-mail+password / SSO passwordless via temporary link), self-service revocation, embedded exercise catalog.
- `docs/features/mcp.md`: Anonymized MCP server (`STDIO` / `Streamable HTTP`) and full tool catalog.
- `docs/features/mock.md`: In-memory draft mode (per source, dedicated DB, `mock:reset`).

## ⚙️ Workflow and Working Rules

1. **Prior analysis phase:**
   - Always read the relevant files in `docs/` before proposing or implementing any feature.
2. **Coherent, lightweight stack:**
   - **Runtime & Backend:** Node.js (v20+), TypeScript (strict), Fastify (local web UI + REST API), `@modelcontextprotocol/sdk` (MCP server), and `zod`.
   - **Database:** SQLite (`better-sqlite3`) with Drizzle ORM (`drizzle-orm`), `data/halex.db`.
   - **Frontend (Coach UI):** React + Vite + Tailwind CSS, served statically by Fastify — keep strictly aligned with `docs/architecture.md`.
3. **Validation suite:**
   - Expected green state after any change: `npm run typecheck` 0 error, `npm test` all unit tests green, `npm run e2e` 0 failure (`e2e-e2e.ts`), `npm run build` OK.
4. **Mandatory documentation updates:**
   - Any schema change, new connector, new field classification, or MCP tool modification must be reflected in `docs/` in the same session. Code and documentation evolve together.

## 🛡️ Security, Privacy & Domain Invariants (CRITICAL)

1. **Strict Two-Zone Isolation (Privacy Firewall):**
   - **Zone 1 (Private Core):** Stores encrypted platform credentials, real athlete names, administrative notes, and raw payloads.
   - **Zone 2 (MCP / External API):** Must **never** have direct access to unmasked database tables, real names, external platform athlete IDs, GPS streams/coordinates, or decrypted platform credentials. Every payload exiting Zone 2 must pass through `src/privacy/filter.ts`.
   - Multi-coach scoping applies at every boundary: each `PrivacyFilter` / `Planner` / `PassthroughGateway` instance is bound to a single `coach_id` (resolved from the UI session, the MCP Bearer key, or `HALEX_MCP_COACH` in STDIO).
2. **Privacy by Default (Loi 25 / Sensitive Data):**
   - Fields classified as `hard_blocked` (real name, email, DOB/exact age, address, GPS lat/lng streams, API tokens) can **never** be exposed to MCP/API.
   - Fields classified as `sensitive_hidden_by_default` (free-text athlete comments, injury/pain notes, body weight, raw biometrics/HRV/resting HR/sleep) **must default to hidden (`is_exposed = false`)** until explicitly enabled by the coach after acknowledging a warning.
3. **Account Unification, Source Preservation:**
   - Unify athlete identity under `ATH-XXX` + alias, **not** by merging workouts into an indistinguishable blob. Every workout and metric retains its native `source` (`"nolio"`, `"trainheroic"`, `"garmin"`, …) so the coach/LLM can query a specific source or all sources for `ATH-XXX`.
4. **Credential Encryption & STDIO Hygiene:**
   - Platform credentials (API keys, OAuth tokens, usernames/passwords) must be encrypted at rest using AES-256-GCM derived from `HALEX_MASTER_KEY`.
   - In MCP `STDIO` mode, `stdout` is strictly reserved for JSON-RPC frames. Never log tokens, passwords, or PII to `stdout` or `stderr`.
5. **MCP Boundary — read-only, three documented writes:**
   - The MCP server is read-only by design. The only writes are the three explicitly documented tools: `halex_plan_workout` (planning validated against the source's catalog/library before writing, `dryRun` honored) and `halex_platform_call` (native passthrough: target forced, response scrubbed via `src/privacy/scrub.ts`, every call journaled in `passthrough_audit`), and `halex_delete_plan` (destructive QuickCoach plan deletion, validated by the requester against the source's plan listing on an **exact title** — a single exact match, else nothing is deleted).
   - All other writes (privacy policy, athlete records, connection management) stay in the Coach UI / private API (`127.0.0.1`).

## 🚨 Critical Rules

- **No Git Execution:** Do not run any Git commands (`git commit`, `git push`, `git checkout`, `git init`, etc.) under any circumstances.

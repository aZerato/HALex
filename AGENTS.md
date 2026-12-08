# HALex — Development Agent Instructions

You are acting as a senior software engineer building **HALex**, a local/self-hosted coaching aggregator, privacy firewall, and MCP/API server. HALex allows a coach to connect multiple training platforms (Nolio, TrainHeroic, and future sources), link an athlete's external accounts under a single opaque pseudonym (`ATH-XXX`), and expose strictly non-sensitive, field-governed athletic data to an AI agent (Claude, Hermes Agent, or a local LLM).

Your absolute source of truth resides in the `docs/` directory.

## 📂 Reference Documentation Structure

Before writing or modifying code, you must consult:
- `docs/architecture.md`: Two-zone architecture (Private Core vs. Anonymized MCP/API), tech stack, encryption, and pluggable connector registry.
- `docs/data_model.md`: SQLite + Drizzle schema separating private identity/credentials from pseudonymized athletic records and field exposure policies.
- `docs/features/confidentiality_proxy.md`: Connector contract (`PlatformConnector`), `fieldManifest`, privacy-by-default rules (Loi 25 compliance), and opt-in warning flow.
- `docs/features/coach_ui.md`: Coach web UI for platform connections, athlete account linking, and field-level visibility toggles.
- `docs/features/mcp`: Anonymized MCP server (`STDIO` / `Streamable HTTP`) and REST API contracts.

## ⚙️ Workflow and Working Rules

1. **Prior analysis phase:**
   - Always read the relevant files in `docs/` before proposing or implementing any feature.
2. **Coherent, lightweight stack:**
   - **Runtime & Backend:** Node.js (v20+), TypeScript (strict), Fastify (local web UI + REST API), `@modelcontextprotocol/sdk` (MCP server), and `zod`.
   - **Database:** SQLite (`better-sqlite3` or `node:sqlite`) with Drizzle ORM (`drizzle-orm`).
   - **Frontend (Coach UI):** Lightweight, clean web interface (e.g., React + Vite + Tailwind CSS or server-rendered templates — keep strictly aligned with `docs/architecture.md`).
3. **Mandatory documentation updates:**
   - Any schema change, new connector, new field classification, or MCP tool modification must be reflected in `docs/` in the same session. Code and documentation evolve together.

## 🛡️ Security, Privacy & Domain Invariants (CRITICAL)

1. **Strict Two-Zone Isolation (Privacy Firewall):**
   - **Zone 1 (Private Core):** Stores encrypted platform credentials, real athlete names, administrative notes, and raw payloads.
   - **Zone 2 (MCP / External API):** Must **never** have direct access to unmasked database tables, real names, external platform athlete IDs, GPS streams/coordinates, or decrypted platform credentials. Every payload exiting Zone 2 must pass through `src/privacy/filter.ts`.
2. **Privacy by Default (Loi 25 / Sensitive Data):**
   - Fields classified as `hard_blocked` (real name, email, DOB/exact age, address, GPS lat/lng streams, API tokens) can **never** be exposed to MCP/API.
   - Fields classified as `sensitive_hidden_by_default` (free-text athlete comments, injury/pain notes, body weight, raw biometrics/HRV/resting HR/sleep) **must default to hidden (`is_exposed = false`)** until explicitly enabled by the coach after acknowledging a warning.
3. **Account Unification, Source Preservation:**
   - Unify athlete identity under `ATH-XXX` + alias, **not** by merging workouts into an indistinguishable blob. Every workout and metric retains its native `source` (`"nolio"`, `"trainheroic"`, etc.) so the coach/LLM can query a specific source or all sources for `ATH-XXX`.
4. **Credential Encryption & STDIO Hygiene:**
   - Platform credentials (API keys, OAuth tokens, usernames/passwords) must be encrypted at rest using AES-256-GCM derived from `HALEX_MASTER_KEY`.
   - In MCP `STDIO` mode, `stdout` is strictly reserved for JSON-RPC frames. Never log tokens, passwords, or PII to `stdout` or `stderr`.
5. **Read-Only MCP Boundary:**
   - The MCP server exposes read/query tools only unless explicitly documented otherwise.

## 🚨 Critical Rules

- **No Git Execution:** Do not run any Git commands (`git commit`, `git push`, `git checkout`, `git init`, etc.) under any circumstances.
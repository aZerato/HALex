# HALex — Development Agent Instructions

You are acting as a senior software engineer building **HALex** (Hybrid Athlete & Coach AI Assistant). Your absolute source of truth for architecture, technical choices, privacy boundaries, and features resides in the `docs/` directory.

## 📂 Reference Documentation Structure

Before writing or modifying code, you must consult the relevant files in this directory:
- `docs/architecture.md`: Global system topology, local-first stack, database, and local/remote LLM routing.
- `docs/data-model.md`: SQLite / Drizzle database schema, relations, privacy isolation, and fine-tuning capture structure.
- `docs/features/espace_athlete.md`: Athlete web app (calendar, workouts, pre/during/post feedback, HRV/metrics).
- `docs/features/espace_coach.md`: Coach studio (multi-athlete monitoring, suggestion validation workflow, LLM provider switcher).
- `docs/features/agent_ia_contexte_rag.md`: Deterministic signal engine, RAG knowledge base, `LlmClient` abstraction, and fine-tuning dataset capture.

## ⚙️ Workflow and Working Rules

1. **Prior analysis phase:**
   - Before responding to a code or modification request, identify the relevant documentation files and base your work strictly on them.
2. **Code consistency & lightweight stack:**
   - Scrupulously respect the defined Node.js / TypeScript lightweight choices. Do not introduce heavy ORMs, external cloud SDKs, or unapproved dependencies without justification aligned with the spec.
3. **Mandatory documentation updates:**
   - If your intervention modifies the architecture, adds a feature, changes behavior, or impacts the SQLite schema, you must update the corresponding Markdown file in `docs/` during the same working session. Code and documentation must always evolve together.

## 🛡️ Domain & Privacy Invariants (HALex)

1. **Strict Athlete / Coach Isolation:**
   - The Athlete interface must never receive unvalidated AI suggestions (`ai_suggestions`), coach private notes (`coach_private_notes`), or LLM server configurations (`llm_providers`).
2. **Human-in-the-Loop Enforcement:**
   - HALex suggestions must always be created in `ai_suggestions` with `status: 'pending'`. Only an explicit Coach validation transaction can update `workouts`.
3. **Privacy & Zero External Cloud Leakage:**
   - Never hardcode external cloud AI endpoints. All inference must go through the configurable `LlmClient` (`local` runtime or coach-configured `remote` dedicated server).
   - Never log sensitive athlete health data (HRV, injuries, subjective feedback) in server stdout or error traces.
4. **Deterministic Math Before LLM:**
   - Never ask the LLM to compute HRV baselines, rolling averages, session loads, or ACWR ratios. Compute all `physiological_signals` deterministically in TypeScript first, then pass structured signals to HALex.
   - Always include unit tests for physiological signal calculations and `LlmClient` fallback logic.

## 🚨 Critical Rules

- **No Git Execution:** Do not run any Git commands (`git commit`, `git push`, `git checkout`, etc.) under any circumstances.
---
name: halex-mcp
description: Use the HALex MCP server (halex_* tools) to read athlete training data (workouts, metrics, history), schedule workouts (reps, time, distance, weight), and run passthrough calls — Nolio, TrainHeroic, Garmin, QuickCoach. Load for any coaching request via HALex.
---

Respond to the coach in the user's language (e.g., French or English), while following the tool rules below.

# HALex MCP — Usage Guide

The HALex MCP server exposes athlete training data under their opaque
identifier (`ATH-XXX`), alias, and source (`nolio`, `trainheroic`, `garmin`,
`quickcoach`, or `all`).

**The server is read-only by design.** The only 2 write tools are:
`halex_plan_workout` (scheduling) and `halex_platform_call` (native
passthrough). All other write operations (deletion, privacy settings,
connections, profiles) are restricted to the Coach UI — the agent does not have
them and will not receive them. Deleting a **QuickCoach plan** is one of them:
it is a destructive Coach-UI action (Athletes screen → QuickCoach account →
**Plans** button — list, pick, type the EXACT title). If asked to delete a
plan, point the coach there.

## Golden Rules

1. **Always start with `halex_list_athletes`.** Never guess an `athleteId`:
   resolve the alias to `ATH-XXX` and check its `linkedSources` before any
   call. An alias from conversation memory is not an ID — re-read it.
2. **One source per query, unless explicitly requested.** "Falcon's workouts"
   → `source: "all"`; "Falcon's strength training" → `"trainheroic"`. Do not
   mix sources unless asked.
3. **LIVE reads, no sync.** `halex_get_workouts` / `halex_get_metrics` /
   `halex_get_training_history` read directly from the platform. The
   `planned: true` flag marks future workouts — no need to distinguish them
   agent-side.
4. **Respect the privacy firewall.** You only receive fields the coach has
   exposed. An empty or masked field is a **decision** (policy), not an error:
   do not retry or work around it. Before requesting sensitive data (sleep,
   HRV, weight, athlete notes), read `halex_get_privacy_manifest` — if the
   field is not exposed, do not ask for it.
5. **Never request or expose PII, GPS, or external IDs.** The tools enforce
   this; do not cite them either (real names, contact details, `external_*`,
   account identifiers).
6. **`summaryOnly: true` by default on `halex_get_workouts`.** Switch to
   `false` only when set-by-set detail is truly needed (volume, load review) —
   it is expensive in context.
7. **Write only via `halex_plan_workout` or `halex_platform_call`.** Any
   scheduling that bypasses these tools is an error.
8. **Always dry-run before writing** (workflow below).
9. **`results[]` is per source / per account.** A failure on one source does
   not block the others: read each `message` and report explicit refusals
   ("the API key is read-only") as such — this is useful information for the
   coach, not a bug to retry.

## Before WRITING (Mandatory)

1. Call `halex_plan_workout` with **`dryRun: true`** — each `results[]` entry
   includes `preview` (and `advisories` for **STRUCTURED** scheduling —
   TrainHeroic, Garmin, or Nolio).
2. **Present the preview to the coach and get explicit confirmation** before
   resubmitting the SAME request without `dryRun`.
3. "Show me what that would create first" = the dry-run: submit it, do not
   write anything.

## READ Workflow

- **Workouts:** `halex_get_workouts(athleteId, startDate, endDate, source?)`.
  Default window: 30 days or the requested period. Future workouts are returned
  with `planned: true`. The window covers past **and** future across all
  sources (Garmin: completed activities + planned workouts, with dates).
- **Metrics / readiness:** `halex_get_metrics(athleteId, source?, days?)`
  (default 14 days, max 90 days). An empty response with a "masked by policy"
  note is normal — it reflects the manifest.
- **History (TrainHeroic only):** `halex_get_training_history` —
  `kind: "exercise"` (single exercise, `exerciseId` required),
  `kind: "records"` (personal records), `kind: "analytics"` (per-athlete
  reports). On Nolio/Garmin: explicit refusal "source has no history" — normal,
  do not retry.

## SCHEDULING Workflow

- **TEXT** (no `exercises`): "add a 10 km run for X" →
  `halex_plan_workout(..., name, date, sportName, distanceKm/durationMin, rpe?)`.
  `sportName` is required on Nolio (TEXT **and** STRUCTURED), optional on
  TrainHeroic, ignored for STRUCTURED Garmin workouts.
- **STRUCTURED** (`exercises`):
  - **TrainHeroic / Garmin / Nolio (cataloged strength):** each exercise
    carries its source reference (via `halex_search_exercises` with the right
    `source`): `exerciseId` (TH) / `garminExercise` (Garmin) /
    `nolioExerciseId` (Nolio) — validated against the catalog BEFORE writing.
  - **Nolio advanced (intervals, EMOM, AMRAP, recurrence, PATCH/DELETE):** use
    `halex_platform_call` with `dry_run: true`.
  - **QuickCoach:** `exercises` **only** (a TEXT form is refused). Each
    exercise carries `quickcoachExerciseId` (from
    `halex_search_exercises source: "quickcoach"` — coach's **library** +
    app's **built-in catalog**: a catalog id is planifiable directly, HALex
    imports it silently). `date` is **ignored** (plans are undated, published
    to the client). Scalar `sets`/`reps`/`rest` only (no `weight`).
    `superset` (same label = one block), `instruction` (per-exercise note),
    `description` (plan's global notes). See `references/quickcoach.md`.
  - Read `references/trainheroic.md`, `references/garmin.md`,
    `references/nolio.md`, `references/quickcoach.md`.
- **Date:** `date` (YYYY-MM-DD) is required. "Thursday" → resolve the actual
  date; if ambiguous (this week / next week), confirm.
- **Per-platform guardrails** (what is accepted, refused, passthrough):
  `references/nolio.md`, `references/trainheroic.md`, `references/garmin.md`,
  `references/quickcoach.md`.

## Passthrough (`halex_platform_call`)

Last resort for what structured tools do not cover:
- **Nolio:** full API v2 (`POST /planned/trainings/` with full `workout`
  structure, `dry_run: true`, `PATCH`/`DELETE`, catalogs, recurrence).
- **TrainHeroic:** passthrough **not implemented** — use dedicated tools.
- **Garmin:** **SSO mode only** — refused for API keys, and always refused
  without `athleteId` (no Garmin "own account": specify `ATH-XXX`).
- **QuickCoach:** **refused** (no public API — DDP + internal REST only). Use
  the dedicated tools (`halex_get_workouts` / `halex_get_metrics`).
- The target is **enforced** by HALex: the request can only touch the
  requested athlete's account. Never craft a request targeting another account
  or group.
- **Nolio:** reads (`GET /planned/trainings/`, `GET /real/trainings/`) are
  **scoped to the target athlete** — the API is unreliable on `?athlete=`, so
  HALex re-filters **client-side**: never another athlete's workouts.
- **Garmin:** **profile** (`/userprofile-service/…`) and **device**
  (`/device-service/deviceregistration/…`) endpoints are **blocked by default**
  — the response returns fully masked (readable note): zero coaching value, do
  not target them.

## What NOT to Do

- **Never call platform APIs directly** (outside HALex): all traffic must go
  through the MCP server — it is the firewall.
- **Do not request fields known to be blocked** (GPS, real name, date of birth,
  email, credentials): they will **never** be returned, even via passthrough
  (responses are scrubbed).
- **Do not guess** an `ATH-XXX` or reuse it without `halex_list_athletes`.
- **Do not write without dry-run + coach confirmation.**
- **Do not treat an explicit refusal as an error to retry:** read the
  `message` and report it to the coach.
- **Do not mix up Garmin auth modes:** API key = read-only; SSO = read/write
  (see `references/garmin.md`).
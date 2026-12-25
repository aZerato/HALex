# Nolio — Guardrails & Examples

Nolio is a **running / cardio** (GPS sports) source — and **strength**
(structured, via the `exf_…` library). It is the source that exposes the
**passthrough** to the full API v2.

## Reading

- `halex_get_workouts(source: "nolio")` → `summary.type: "training"`, with
  `sport`, `distance_km`, `duration_min`, `rpe`. `planned: true` on future
  workouts.
- `halex_get_metrics(source: "nolio")` → `rpe` (standard), plus `hrv_rmssd`,
  `resting_hr`, `sleep_quality`, `fatigue`, `body_weight` (**masked by
  default** — check the manifest before citing).
- `halex_get_training_history` on Nolio → **explicit refusal** "source has no
  history". Normal: structured history is specific to TrainHeroic.

## Scheduling (`halex_plan_workout`)

Use `halex_plan_workout` for **simple (TEXT)** workouts or **cataloged
strength (STRUCTURED)**. For intervals, EMOM, AMRAP, recurrence, or
updates/deletions (`PATCH`/`DELETE`), use `halex_platform_call`.

- `sportName` is **required** (TEXT **and** STRUCTURED) — resolved to the
  opaque sport ID (e.g., "Running", "Cycling"). Requests without `sportName`
  are refused.
- **TEXT** (no `exercises`): `distanceKm` / `durationMin` / `rpe` /
  `description` carry the content.
- **STRUCTURED** (strength, with `exercises`): each exercise carries
  `nolioExerciseId` (`exf_…`, resolved via `halex_search_exercises` source
  `nolio`) + `reps` (or `primary`+`primaryUnit`) + `sets`/`weight`/`rest`.
  Payload `workout: [{ kind: "exercise", exercise, sets, reps, … }]`.
  **Validated against `GET /library/exercises/`** BEFORE writing (failure =
  nothing written).
- **`dryRun: true`** = native **`dry_run: true`** — the API validates the body
  WITHOUT writing it. Returns `preview` + `advisories` (structured). Show,
  confirm, resubmit.

## Exercise Library (`halex_search_exercises`, source `nolio`)

- Account's `GET /library/exercises/` **catalog** (`exf_…` IDs).
- Search by **name only** (Nolio does NOT expose muscle groups — only
  Work/Load/Tempo/Laterality).
- Returns `{ title, nolioExerciseId }`. Pass `nolioExerciseId` into
  `halex_plan_workout` (`exercises`).

## Passthrough (`halex_platform_call`) — Full API v2

For advanced workout structures not covered by `halex_plan_workout`. Target is
enforced to the requested athlete.

- **Read:** `GET /planned/trainings/`, `GET /real/trainings/` — pages are
  **scoped to the target athlete**: the real API is **unreliable** on
  `?athlete=` (same page with or without the param), so HALex re-applies
  scoping **client-side** — never another athlete's workouts, nor the coach's
  own under an `ATH-XXX`.
- **Create:** `POST /planned/trainings/` with native Nolio `body` (`name`,
  `date_start`, `sport`, `workout: [...]`).
- **`workout` structure** (v2): `step`, `repeat`, `exercise`, `superset`,
  `emom`, `for_time`, `amrap`, targets `raw` / `pace` / `watts` / `zone` /
  `metric` / `RPE`. Supports modeling a 10'/15'/5' interval or an EMOM.
- **Native dry-run:** `dry_run: true` in the body — the API validates the body
  **without writing it**. Use **before** every real `POST` (same ritual as
  `halex_plan_workout`: show, confirm, submit).
- **Update / delete:** `PATCH` / `DELETE` (with `If-Match`).
- **Catalogs:** `GET /sports/`, `GET /library/exercises/`,
  `GET /metrics/items/` — to resolve names before writing.
- **Recurrence:** supported (workout recurrence).

## Examples

**Read:** "Falcon's runs this month" →
`halex_get_workouts(athleteId, source: "nolio", startDate, endDate)`.

**TEXT scheduling:** "add a 10 km run for Falcon Thursday at 7 AM, RPE 5" →
`halex_plan_workout(athleteId, source: "nolio", name: "10 km easy run",
date: <thursday>, time: "07:00", sportName: "Running", distanceKm: 10, rpe: 5)`.
**`dryRun: true` first**, confirm, then resubmit.

**STRUCTURED scheduling (intervals / EMOM):** "schedule a 10'/15'/5' pace
interval for Falcon" → `halex_platform_call(source: "nolio", athleteId,
method: "POST", path: "/planned/trainings/", body: { name, date_start, sport,
workout: [...] })`, **`dry_run: true`** first, confirm, then submit without
`dry_run`.

**STRUCTURED scheduling (strength):** "schedule 3×8 squat at 60 kg for Falcon"
→ first `halex_search_exercises(athleteId, source: "nolio", query: "squat")`
(→ `nolioExerciseId`), confirm, then `halex_plan_workout(athleteId,
source: "nolio", name: "Squat 3×8", date, sportName: "Strength",
exercises: [{ nolioExerciseId, sets: 3, reps: 8, weight: 60, weightUnit: "kg" }])`,
**`dryRun: true`** first (→ `preview` + `advisories`), confirm, resubmit.

**What NOT to Do:**
- Passing an **unknown `nolioExerciseId`** → refused (validated BEFORE writing —
  nothing written); resolve via `halex_search_exercises` source `nolio` first.
- Sending both `reps` **and** `primary` on the same exercise → refused
  (mutually exclusive).
- Omitting `sportName` (TEXT **or** STRUCTURED) → refused.
- Treating "source has no history" as an error → expected on Nolio.
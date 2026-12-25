# TrainHeroic — Guardrails & Examples

TrainHeroic is the **strength / lifting** source: it is the only source that
exposes both **STRUCTURED** scheduling (`exercises`: sets, reps, time,
distance, weight) **and** training history (`halex_get_training_history`).

## The Exercise Model (Key Concept)

A set = **2 positional slots**, not 3:

- **Primary slot:** `reps` (repetitions) **OR** `primary` + `primaryUnit`
  (time `"sec"`, distance `"m"`/`"mi"`/…). `reps` and `primary` are **mutually
  exclusive**.
- **Secondary slot:** `weight` (+ `weightUnit`, default `"lb"`).

So: reps + weight → `reps` + `weight`. Time only → `primary`/`primaryUnit`.
Weight + time (Farmer's Carry) → `primary`/`primaryUnit` + `weight`.
"reps **and** weight **and** time" on a single exercise is **impossible**
(2 slots max) — time replaces one of the two.

`primaryUnit` is **required** with `primary`. The expected unit comes from the
library: `halex_search_exercises` returns **positional** `units` (e.g.,
`["reps","lb"]`, `["sec",null]`) — pass them via `primaryUnit` (slot 1) and
`weightUnit` (slot 2). The SDK **throws before writing** if the unit is
unknown or ambiguous (e.g., `sec`/`in`) and does not match the exercise's
default.

## The STRUCTURED Workflow (Always)

1. **`halex_search_exercises(athleteId, query)`** → maps name → `exerciseId`.
   The library is the **coach's** (including custom exercises they added).
   Resolve **every** exercise.
2. **Build the proposal:** `exercises[]` with `exerciseId`, `sets`, `reps` (or
   `primary`/`primaryUnit`), `weight`, `rpe`, and `superset` (same label = one
   block, e.g., a core superset).
3. **`dryRun: true`**: HALex validates units against the library **without
   publishing** and returns `preview` + `advisories` (validation
   notes/warnings).
4. **Confirm** the preview with the coach.
5. **Resubmit** without `dryRun` → published to the athlete's calendar
   (visible in their app).

## Guardrails

- **`exercises` without a resolved `exerciseId`** = refused. Always call
  `halex_search_exercises` first.
- **`reps` + `primary`** together → refused (single primary slot).
- **`primary` without `primaryUnit`** → refused (primary slot unit required).
- **Passthrough `halex_platform_call` not implemented** on TrainHeroic — use
  dedicated tools (no passthrough).
- **TEXT** form (no `exercises`) is accepted (free-text block: title + note) —
  `sportName` is optional here.
- **Read:** `halex_get_workouts(source: "trainheroic")` →
  `summary.type: "strength"`, `main_lift`. `halex_get_metrics` → **RPE only**
  (no `free_text` or `body_weight` on the live path).
- **`halex_get_training_history`**: `kind: "exercise"` (`exerciseId` required),
  `kind: "records"`, `kind: "analytics"` (`metric` required). It is the
  **only** source with history. `analytics` = **per-athlete** report: identity
  columns (User Id, first/last names) from the raw report are **stripped before
  Zone 2** — no external IDs or real names to cite.

## Examples

**Squat (reps + progressive weight):** "schedule a squat session for Falcon:
5×5 at 100/102.5/105, plus a core superset" → `halex_search_exercises` for
squat and the core exercise → `halex_plan_workout(athleteId,
source: "trainheroic", name: "Structured Squat", date, exercises: [
  { exerciseId: <squat>, sets: 5, reps: 5, weight: [100, 102.5, 105], weightUnit: "lb" },
  { exerciseId: <core>, sets: 3, reps: 8, rpe: 8, superset: "Accessories" }
])`, **`dryRun: true`** first, `preview` + `advisories`, confirm, resubmit.

**Time (plank):** "add 3×45s plank" →
`{ exerciseId: <plank>, sets: 3, primary: 45, primaryUnit: "sec" }`.

**Farmer's Carry (weight + time):** `{ exerciseId: <carry>, sets: 3,
primary: 60, primaryUnit: "sec", weight: 45 }`.

**Distance:** "5-mile run" → `{ exerciseId: <run>, primary: 5,
primaryUnit: "mi" }` (unit must match the library's `units[0]`).

**What NOT to Do:**
- Submitting a STRUCTURED workout without resolving `exerciseId` via
  `halex_search_exercises`.
- Mixing `reps` and `primary` on the same exercise.
- Passing `primary` without `primaryUnit`.
- Expecting a TrainHeroic passthrough (not implemented) — stick to
  `halex_plan_workout` / `halex_get_training_history`.
- Treating dry-run `advisories` as noise: that is where the SDK flags a unit
  outside the exercise's default.
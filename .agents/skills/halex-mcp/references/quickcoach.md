# QuickCoach — Guardrails & Examples

QuickCoach is the **strength** source (the 4th platform). Plans are
**STRUCTURED only** — `exercises` from the **coach's** library (or the app's
built-in catalog). A **TEXT** form (no `exercises`) is **explicitly refused**
(no sport / distance / RPE on QuickCoach).

## The Exercise Model

- Each exercise carries `quickcoachExerciseId` — the Mongo `_id` of the
  exercise, from `halex_search_exercises(athleteId, source: "quickcoach",
  query)`.
- The search returns **two** populations, deduplicated by title, **library
  first**:
  - the coach's **library** (planifiable), and
  - the app's **built-in catalog** — a catalog id is planifiable **directly**:
    HALex **silently imports** it into the coach's library (the app's native
    flow — no "import it first" step).
- **Validation before writing**: every `quickcoachExerciseId` must resolve
  (library, or importable from the catalog). Failure = **nothing is written**
  (dry-run included).
- QuickCoach lines carry **scalar** values: `sets`, `reps`, `rest` (seconds).
  A per-set array is collapsed to its **last** value. `weight` / `primary` /
  `primaryUnit` are **not written** on QuickCoach (no weight field on a plan
  line) — do not schedule weight-only exercises there.
- **`date` is IGNORED**: QuickCoach plans are **undated** objects. The plan
  lands on the **client's plan list**, published to the athlete — not on an
  agenda by date.

## Supersets & Notes

- **`superset`**: consecutive exercises sharing the same non-empty label form
  **ONE superset block** (2+ exercises). A lone labelled exercise stays a
  plain line.
- **`instruction`**: the **per-exercise** note, visible by the athlete (tempo,
  technique, cueing).
- **`description`**: the plan's **global** notes, visible by the athlete (one
  line = one paragraph).

## The STRUCTURED Workflow (Always)

1. **`halex_search_exercises(athleteId, source: "quickcoach", query)`** → map
   **every** exercise to its `quickcoachExerciseId`.
2. Build `exercises[]`: `quickcoachExerciseId`, `sets`, `reps`, `rest`,
   `superset`, `instruction`; the plan's `description` for global notes.
3. **`dryRun: true`** → `preview` + `advisories` (validation against the
   library — nothing written).
4. **Confirm** the preview with the coach (mandatory).
5. **Resubmit** without `dryRun` → the plan is created **empty**, filled line
   by line (supersets grouped as the last step), and **published to the
   client** — the athlete sees it in their app.

## Guardrails

- **`exercises` without a resolved `quickcoachExerciseId`** = refused. Always
  call `halex_search_exercises` first.
- **TEXT** scheduling (no `exercises`) = refused (QuickCoach is structured
  only).
- **Passthrough `halex_platform_call` is REFUSED** for QuickCoach (no public
  API — DDP + internal REST only). Use the dedicated tools
  (`halex_get_workouts` / `halex_get_metrics`).
- **Deleting a plan is NOT an agent action.** It is a **destructive** write
  done in the **Coach UI** (Athletes screen → QuickCoach account → **Plans**
  button: the coach lists the client's plans, picks one, and types its
  **EXACT title**). If the coach asks the agent to delete a plan: point them
  to that UI sub-block — do not attempt it via MCP.
- **Reads:** `halex_get_workouts(source: "quickcoach")` returns **completed**
  sessions only (plans are undated — not an agenda). `halex_get_metrics` →
  `result` / `weight` (exposed by default). GPS streams/coordinates are
  **hard-blocked** (never returned, even via passthrough).

## Examples

**Leg day with a superset:** "schedule a leg day for Falcon on QuickCoach:
squat 5×5 + dip 3×8 superset (90 s rest), bench 4×5 — note 'focus on tempo'
on the squat, global note 'film the squat'" → `halex_search_exercises(source:
"quickcoach")` for squat / dip / bench → `halex_plan_workout(athleteId,
source: "quickcoach", name: "Legs", date: <any — ignored>, description: "Film
the squat.", exercises: [
  { quickcoachExerciseId: <squat>, sets: 5, reps: 5, rest: 90, superset: "Squats", instruction: "Focus on tempo" },
  { quickcoachExerciseId: <dip>, sets: 3, reps: 8, rest: 60, superset: "Squats" },
  { quickcoachExerciseId: <bench>, sets: 4, reps: 5, rest: 90 }
])`, **`dryRun: true`** first, `preview`, confirm, resubmit.

**What NOT to Do:**

- Scheduling a **TEXT** plan (no `exercises`) on QuickCoach — refused.
- Submitting a `quickcoachExerciseId` without resolving it via
  `halex_search_exercises`.
- Expecting the plan to appear on an **agenda** by `date` — the plan is
  undated; it is published to the client's plan list.
- Scheduling **weight** on QuickCoach — not written (scalar sets/reps/rest
  only).
- Attempting to **delete** a plan via MCP — Coach UI only.
- Targeting the QuickCoach **passthrough** (refused).

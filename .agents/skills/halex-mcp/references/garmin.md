# Garmin — Guardrails & Examples

Garmin is the **GPS / cardio + daily metrics** source. Key constraint:
**two auth modes, different permissions**.

| Mode | Permissions | When |
| --- | --- | --- |
| **API key** (Personal API) | **READ-ONLY** (100% GET) | the key belongs to the athlete |
| **SSO** (email+password, **or** passwordless SSO) | **READ + WRITE** (scheduling) | the athlete's Garmin account, linked to the profile |

**The API key is read-only.** `halex_plan_workout` and `halex_platform_call`
return an **explicit refusal** ("the API key is read-only") — this is not an
error to retry, it is the contract. Only **SSO mode** writes.

## Reading (Parity Across Both Modes)

- `halex_get_workouts(source: "garmin")` → **both modes read the same
  surface**: **completed activities** (past, WITH dates) **and** **planned
  workouts** (current/future, WITH dates — those created by `planWorkout`).
  `summary.type` = sport, `duration_min`. `planned: true` on future workouts.
- `halex_get_metrics(source: "garmin")` → `steps`, `calories`, `stress`
  (standard), plus `hrv_rmssd`, `resting_hr`, `sleep`, `body_battery`,
  `body_weight` (**masked by default** — check the manifest before citing).
- `halex_get_training_history` on Garmin → **explicit refusal** "source has no
  history". Normal.

## Scheduling (`halex_plan_workout`)

- **SSO mode only** — explicit refusal on API key.
- **Two forms:**
  - **TEXT** (no `exercises`): `name` + `sportName` + `durationMin`
    (± `distanceKm`/`rpe`/`description`). `sportName` resolves to the Garmin
    sport type (Run/Cycling/Swimming/Strength/Cardio/Yoga/Pilates/HIIT/Multi/
    Mobility, else `other`; without `sportName` → `cardio_training`).
  - **STRUCTURED** (strength, with `exercises`): each exercise carries
    `garminExercise: { category, exerciseName }` (resolved via
    `halex_search_exercises` source `garmin`) + `reps` (or
    `primary`+`primaryUnit`) + `sets`/`weight`/`rest`. **Validated against the
    EMBEDDED catalog** BEFORE writing (failure = nothing written); sport
    `strength_training`.
- `date` (YYYY-MM-DD) is required: it is the date the workout lands on the
  calendar.
- **`dryRun: true`**: HALex builds the preview **client-side** (Garmin's API
  has no native `dry_run`) — `preview` + `advisories` (structured), nothing
  written. Show, confirm, resubmit.

## Exercise Library (`halex_search_exercises`, source `garmin`)

- **EMBEDDED catalog** (static, zero network — same surface for API key and
  SSO): search by **name AND muscle group** ("quadriceps", "chest", …).
- Returns `{ title, garminExercise: { category, exerciseName }, muscles,
  isBodyWeight, counterpart? }`. Pass `garminExercise` into
  `halex_plan_workout` (`exercises`).

## Passthrough (`halex_platform_call`)

- **SSO mode only** — refused for API keys.
- **Always refused without `athleteId`**: no Garmin "own account", specify
  `ATH-XXX`.
- Native `Bearer <access_token>` request on `connectapi.garmin.com` — **all
  capabilities of the linked account**. Responses are **scrubbed** before Zone
  2 (GPS/PII/credentials never returned).
- **Profile/device endpoints BLOCKED BY DEFAULT:**
  `/userprofile-service/…` (socialProfile, user-settings: birth date, sex,
  weight, height, sleep) and `/device-service/deviceregistration/…` (serial
  number, `deviceId`, `registrationId`) — response returns **fully masked**
  ("Blocked by default" note): 100% PII/IDs, zero coaching value — do not
  target them.
- Other responses are scrubbed **by key**: owner full name
  (`ownerFullName`/`fullname`), profile ID (`userProfileId`, `garminGUID`),
  profile photos, sensor serial numbers, GPS — never returned.

## Examples

**Read:** "what did Falcon do this week on Garmin?" →
`halex_get_workouts(athleteId, source: "garmin", startDate, endDate)` —
returns **completed** workouts (past) **and** **planned** workouts (future),
with dates.

**Readiness metrics:** "how is recovery?" → first
`halex_get_privacy_manifest(athleteId)` (check `metrics.sleep`,
`metrics.resting_hr`, `metrics.hrv_rmssd` are exposed), then
`halex_get_metrics(athleteId, source: "garmin", days: 14)`.

**SSO Scheduling (TEXT):** "schedule a 10 km run for Falcon on <date>" →
`halex_plan_workout(athleteId, source: "garmin", name: "10 km easy run", date,
sportName: "Running", durationMin: 55)`, **`dryRun: true`** first (template +
calendar preview, nothing written), confirm, resubmit.

**SSO Scheduling (STRUCTURED / strength):** "schedule 3×8 squat at 60 kg for
Falcon" → first `halex_search_exercises(athleteId, source: "garmin",
query: "squat")` (→ `garminExercise: { category, exerciseName }`), confirm,
then `halex_plan_workout(athleteId, source: "garmin", name: "Squat 3×8", date,
exercises: [{ garminExercise, sets: 3, reps: 8, weight: 60, weightUnit: "kg" }])`,
**`dryRun: true`** first (→ `preview` + `advisories`, nothing written),
confirm, resubmit.

**SSO Passthrough:** any read/write outside the structured scope on the linked
account → `halex_platform_call(source: "garmin", athleteId: <ATH-XXX>, method,
path)`.

**What NOT to Do:**
- Scheduling on an **API key** profile → refused; SSO is required.
- Passing an **unknown `garminExercise`** → refused (validated BEFORE writing —
  nothing written); resolve via `halex_search_exercises` source `garmin` first.
- Sending both `reps` **and** `primary` on the same exercise → refused
  (mutually exclusive).
- Running passthrough **without `athleteId`** → refused (no Garmin own
  account).
- Treating "API key is read-only" as an error → it is the mode's contract, not
  a bug.
- Targeting **profile/device** endpoints (`/userprofile-service/…`,
  `/device-service/deviceregistration/…`) → blocked by default (100% PII/IDs);
  do not retry.
- Expecting GPS / coordinates in any response → **never** (scrubbed).
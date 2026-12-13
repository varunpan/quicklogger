# IndexedDB and HTTP API — reference

## Overview

Combined reference for the two stable interfaces the client and the
server expose to each other:

- The IndexedDB object store the client uses for the offline queue
  (source of truth: `src/lib/client/idb.ts`).
- Every `+server.ts` under `src/routes/api/` (HTTP endpoints the page
  and the service worker call).

For the lifecycle and state-machine view of the queue see
[`docs/technical/offline-queue.md`](./offline-queue.md). For the FX
chain that backs `/api/fx` and the FX side of `/api/fuelup` see
[`docs/technical/fx-chain.md`](./fx-chain.md). The LubeLogger
upstream calls that back these endpoints are mapped at the end of
this document under § _LubeLogger upstream calls_.

## IndexedDB

### Database

| Property      | Value                |
| ------------- | -------------------- |
| Database name | `quicklogger`        |
| Version       | `1`                  |
| Stores        | `pendingSubmissions` |

### Object store `pendingSubmissions`

| Property        | Value                  |
| --------------- | ---------------------- |
| `keyPath`       | `id`                   |
| `autoIncrement` | `true`                 |
| Indexes         | `byStatus` on `status` |

### Row fields (`QueueEntry`)

| Field        | Type                                 | Nullable | Purpose                                                                                                                                                                                                                                                                                                   |
| ------------ | ------------------------------------ | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`         | `number`                             | no       | Auto-assigned primary key.                                                                                                                                                                                                                                                                                |
| `input`      | `FuelSubmissionInput`                | no       | Verbatim user payload (see below).                                                                                                                                                                                                                                                                        |
| `status`     | `'queued' \| 'failed' \| 'synced'`   | no       | Sync state.                                                                                                                                                                                                                                                                                               |
| `attempts`   | `number`                             | no       | Replay attempt counter, capped at `5`.                                                                                                                                                                                                                                                                    |
| `enqueuedAt` | `number`                             | no       | `Date.now()` at enqueue time (ms epoch).                                                                                                                                                                                                                                                                  |
| `lastError`  | `string`                             | yes      | Response status string on failed replay (set by `markFailed`).                                                                                                                                                                                                                                            |
| `converted`  | `{ cost: number; currency: string }` | yes      | Conversion snapshot saved at sync time: the converted total cost + instance currency. Powers the cross-currency unit price on `/history`. Absent on pre-feature rows and never-synced rows.                                                                                                               |
| `syncedAt`   | `number`                             | yes      | When the row became `'synced'` (ms epoch): set by `markSynced`, or by `enqueue(…, 'synced')` at insert. Absent on queued / failed rows and rows synced before the field existed (readers fall back to `enqueuedAt`).                                                                                      |
| `deduped`    | `boolean`                            | yes      | Literal `true` when the replay response carried `deduped: true` (record already upstream, write skipped). A flag on a still-`'synced'` row, deliberately not a fourth `status` value — `pruneSynced` and the `byStatus` index both key on `'synced'`. Renders as a muted **Skipped** badge on `/history`. |

### Consumers

- `Queue.enqueue` — written only by the Log Fuel submit path (`src/routes/+page.svelte`); the service-worker replay loop in `src/lib/client/sync-queue.ts` updates existing rows but never enqueues (see [`offline-queue.md`](./offline-queue.md)).
- The offline-prefill resolver in `src/lib/client/last-fillup.ts` — reads `'queued'` and `'synced'` rows (skips only `'failed'`) to surface the most-recent fillup when `/api/vehicle/last-fuelup` is unreachable.
- `/history` (`src/routes/history/+page.svelte`) — reads the whole store for display ([`history-page.md`](./history-page.md)).

### `FuelSubmissionInput` shape

Source: `src/lib/shared/types.ts`.

| Field                | Type           | Notes                                                                                                                                                                                                                                                                                            |
| -------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `vehicleId`          | `number`       | LubeLogger vehicle id.                                                                                                                                                                                                                                                                           |
| `date`               | `string`       | ISO `YYYY-MM-DD`.                                                                                                                                                                                                                                                                                |
| `odometer`           | `number`       | Integer-ish miles (server `.toString()`s it).                                                                                                                                                                                                                                                    |
| `volume`             | `number`       | In `volumeUnit`.                                                                                                                                                                                                                                                                                 |
| `volumeUnit`         | `'gal' \| 'L'` | Form toggle.                                                                                                                                                                                                                                                                                     |
| `cost`               | `number`       | In `currency`.                                                                                                                                                                                                                                                                                   |
| `currency`           | `string`       | ISO 4217 code, uppercase (form ships USD/CAD/EUR/GBP/MXN).                                                                                                                                                                                                                                       |
| `isFillToFull`       | `boolean`      |                                                                                                                                                                                                                                                                                                  |
| `missedFuelup`       | `boolean`      |                                                                                                                                                                                                                                                                                                  |
| `notes`              | `string`       | Optional.                                                                                                                                                                                                                                                                                        |
| `tags`               | `string`       | Optional, comma-separated on the LubeLogger side.                                                                                                                                                                                                                                                |
| `manualFxRate`       | `number`       | Optional; bypasses the FX chain when set. Must be a finite number `> 0` — a zero, negative, or non-numeric value is rejected with a 400 (`invalid fields … manualFxRate`) before any upstream write.                                                                                             |
| `clientSubmissionId` | `string`       | UUID for the server's idempotency cache (60 s window).                                                                                                                                                                                                                                           |
| `queueReplay`        | `boolean`      | Optional. Set (literal `true`) by the SW replay loop on every queued-entry POST — triggers the server's replay dedupe against LubeLogger before writing. Foreground submits never set it; any non-`true` value is treated as absent. See [`offline-queue.md`](./offline-queue.md#replay-dedupe). |

### Public surface

`Queue` class methods (`src/lib/client/idb.ts`):

| Method                                 | Effect                                                                                                                                                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Queue.open(name?)`                    | Open / create the DB. Default name `quicklogger`.                                                                                                                                                         |
| `enqueue(input, status?, converted?)`  | Insert a row. Default status `'queued'`. Stores `converted` when provided; a row inserted as `'synced'` also gets `syncedAt`.                                                                             |
| `list()`                               | Return every row in the store.                                                                                                                                                                            |
| `remove(id)`                           | Delete a row. Called by `pruneSynced`; also covered directly by `idb.test.ts`.                                                                                                                            |
| `markFailed(id, error)`                | Set status `'failed'` and `lastError = error`. No-op if id missing.                                                                                                                                       |
| `markSynced(id, converted?, deduped?)` | Set status `'synced'` and `syncedAt = Date.now()`; store `converted` when provided; set `deduped: true` when the third argument is truthy (never written as `false`). No-op if id missing.                |
| `incrementAttempts(id)`                | `attempts += 1`. No-op if id missing.                                                                                                                                                                     |
| `decrementAttempts(id)`                | `attempts -= 1` (floored at 0). Reverts the pre-fetch bump after a network error. No-op if id missing.                                                                                                    |
| `pruneSynced(keepPerVehicle)`          | Delete all but the newest N `'synced'` rows per vehicle (newest by `enqueuedAt`, ties by `id`). Run at the end of every `syncQueue` drain with the `historyKeepPerVehicle` preference (default 200) as N. |

## HTTP API

All endpoints live under `src/routes/api/`, plus the top-level
`/healthz` liveness probe at `src/routes/healthz/`. No app-side
authentication — these routes assume same-origin requests from the
page or the service worker, and the server-side LubeLogger key
(`LUBELOGGER_API_KEY`, loaded via `loadEnv()`) authenticates the
upstream calls.

A global CSRF guard in `hooks.server.ts` runs before every route handler:
any `POST`/`PUT`/`PATCH`/`DELETE` whose `Origin` header is present and
differs from the app's own origin gets `403 { "error": "origin not
allowed" }` without ever reaching the handler below. This applies to
every mutating endpoint in this document (`POST /api/fuelup`,
`POST /api/ocr`, `POST /api/log`); GET endpoints are unaffected. See
[`logging.md`](./logging.md) for the guard's log line and edge cases.

### `GET /healthz`

Source: `src/routes/healthz/+server.ts`. Liveness + LubeLogger
reachability probe. The container's Dockerfile `HEALTHCHECK` and any
reverse-proxy health probe hit this.

| Field        | Value                                                                                                                                                                                                                                                                                                                                                       |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | No params.                                                                                                                                                                                                                                                                                                                                                  |
| Behaviour    | Calls `LubeLoggerClient.listVehicles()` with a 2-second timeout (override of the client's 5 s default).                                                                                                                                                                                                                                                     |
| Response 200 | `{ ok: true }` — upstream reachable within the window.                                                                                                                                                                                                                                                                                                      |
| Response 503 | `{ ok: false, error: 'upstream unreachable' }` — any thrown error (env missing, timeout, LubeLogger non-2xx, network failure). Generic message only: the endpoint is unauthenticated and a `LubeLoggerError` message embeds upstream status + body preview, so the real cause goes to the server log (`healthz upstream check failed`), never the response. |

### `GET /api/vehicles`

Source: `src/routes/api/vehicles/+server.ts`.

| Field        | Value                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | No params.                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Cache        | Server: the shared in-memory `TtlCache` in `src/lib/server/vehicleCache.ts`, keyed on `'vehicles'`, 5-minute TTL (same cache as `/api/vehicle/image` — see below). Client: the service worker caches the last good 2xx response in `quicklogger-api-cache-v1` (network-first, survives deploys) so the offline cold-start form has a vehicle list — see [`service-worker.md`](./service-worker.md#vehicle-list-api-cache). |
| Response 200 | `Vehicle[]` from LubeLogger's `/api/vehicles`.                                                                                                                                                                                                                                                                                                                                                                             |
| Response 502 | `{ error: string }` — LubeLogger returned an error (`LubeLoggerError`).                                                                                                                                                                                                                                                                                                                                                    |
| Response 500 | `{ error: string }` — anything else (env missing, network failure, etc.).                                                                                                                                                                                                                                                                                                                                                  |

Responses are normalized via `normalizeVehicleIdentifiers` (VIN hoist) before
caching/serving — the cache loader in `vehicleCache.ts` maps every upstream
vehicle through it once per fetch, so cache hits cost no extraction work.

`Vehicle` shape (`src/lib/server/lubelogger.ts`):

```ts
{ id: number; year?: number; make?: string; model?: string; licensePlate?: string; vin?: string; [k: string]: unknown }
```

### `GET /api/vehicle/image?vehicleId=<id>`

Source: `src/routes/api/vehicle/image/+server.ts`. Proxies the LubeLogger `/images/<uuid>.<ext>` path so the browser doesn't need a session cookie — the server-side `x-api-key` (added in LubeLogger v1.6.5) authenticates the upstream call.

| Field        | Value                                                                                                                                                            |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | Query: `vehicleId` (required, positive integer — shared `parseVehicleId()` in `$lib/server/lubeloggerProxy.ts`, same rule as `/api/fuelup`).                     |
| Cache        | The shared in-memory `TtlCache<Vehicle[]>` in `src/lib/server/vehicleCache.ts`, keyed on `'vehicles'`, 5-minute TTL (same cache as `/api/vehicles` — see above). |
| Response 200 | Streamed image bytes with the upstream `content-type` (`image/jpeg` or `image/png`) and `cache-control: no-store`.                                               |
| Response 400 | `{ error: 'vehicleId required' }` or `{ error: 'invalid vehicleId' }`.                                                                                           |
| Response 404 | `{ error: 'no image' }` — vehicle id not found, or `imageLocation` is empty / not a string / not under `/images/` (defensive path guard).                        |
| Response 502 | `{ error: string }` — `LubeLoggerError` from either the vehicles lookup or the image fetch.                                                                      |
| Response 500 | `{ error: string }` — anything else.                                                                                                                             |

`cache-control: no-store` is deliberate: the service worker is the authoritative client-side cache for image bytes (see [`service-worker.md`](./service-worker.md#vehicle-image-cache)). Letting the HTTP cache compete would create two staleness windows for the same bytes.

The path-guard refuses to proxy anything that doesn't start with `/images/`, even though we control the upstream. Defense-in-depth in case a future LubeLogger version stores arbitrary paths in `imageLocation` (e.g. external URLs).

Both this endpoint and `/api/vehicles` share the single `TtlCache` in `src/lib/server/vehicleCache.ts` (they previously each kept their own — review #36). `TtlCache` caches the in-flight promise, so concurrent cold misses from both routes collapse into one upstream `listVehicles()` call per 5-minute window.

### `GET /api/vehicle/last-fuelup?vehicleId=<id>`

Source: `src/routes/api/vehicle/last-fuelup/+server.ts`.

| Field        | Value                                                                                                                                                                                                                                                                  |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | Query: `vehicleId` (required, positive integer — shared `parseVehicleId()` in `$lib/server/lubeloggerProxy.ts`, same rule as `/api/fuelup`).                                                                                                                           |
| Cache        | None — every request hits LubeLogger.                                                                                                                                                                                                                                  |
| Response 200 | `GasRecord` (the latest by `parseDate(record.date)`; same-day ties broken by higher odometer — day-resolution dates can't order two fillups on one date, and the later fillup always has the larger reading — then by later array position) or `null` (if no records). |
| Response 400 | `{ error: 'vehicleId required' }` or `{ error: 'invalid vehicleId' }`.                                                                                                                                                                                                 |
| Response 502 | `{ error: string }` — `LubeLoggerError` from upstream.                                                                                                                                                                                                                 |
| Response 500 | `{ error: 'unexpected server error' }` — any other error; detail logged server-side, never echoed.                                                                                                                                                                     |

`GasRecord` shape (typed under `culture-invariant: true`): primitives are
JSON-typed (`odometer: 87432`, `cost: 42.18`, `isFillToFull: true`); dates are
ISO `YYYY-MM-DD`; `notes` may be `null`. See `src/lib/server/lubelogger.ts`
for the full type and § _LubeLogger upstream calls_ below for the header.

### `GET /api/vehicle/reminders?vehicleId=<id>`

Source: `src/routes/api/vehicle/reminders/+server.ts`.

| Field        | Value                                                                                                                                        |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | Query: `vehicleId` (required, positive integer — shared `parseVehicleId()` in `$lib/server/lubeloggerProxy.ts`, same rule as `/api/fuelup`). |
| Cache        | None — every request hits LubeLogger.                                                                                                        |
| Response 200 | `Reminder[]` from LubeLogger's `/api/vehicle/reminders`.                                                                                     |
| Response 400 | `{ error: 'vehicleId required' }` or `{ error: 'invalid vehicleId' }`.                                                                       |
| Response 502 | `{ error: string }` — any `LubeLoggerError` (matches the `last-fuelup` route's blanket-502 pattern).                                         |
| Response 500 | `{ error: string }` — anything else thrown.                                                                                                  |

`Reminder` shape (`src/lib/server/lubelogger.ts`) — typed under `culture-invariant: true`:

```ts
type ReminderUrgency = 'NotUrgent' | 'Urgent' | 'VeryUrgent' | 'PastDue';
type ReminderMetric = 'Odometer' | 'Date' | 'Both';

interface Reminder {
  id: number;
  vehicleId: number;
  description: string; // human-readable label
  urgency: ReminderUrgency;
  metric: ReminderMetric; // metric the system thinks triggered urgency now
  userMetric: ReminderMetric; // metric the user configured to track
  notes: string | null; // can be null
  dueDate: string; // ISO YYYY-MM-DD; placeholder when userMetric === 'Odometer'
  dueOdometer: number; // 0 when userMetric === 'Date'
  dueDays: number; // negative = overdue
  dueDistance: number; // miles; negative = overdue
  tags: string; // possibly ''
}
```

Primitives are JSON-typed; dates ISO. Page-side render logic uses
`userMetric` to decide which due-side fields are meaningful — see
[`maintenance-page.md`](./maintenance-page.md).

### `GET /api/vehicle/info?vehicleId=<id>`

Source: `src/routes/api/vehicle/info/+server.ts`. Backs the `/stats` page —
see [`stats-page.md`](./stats-page.md).

| Field        | Value                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | Query: `vehicleId` (required, positive integer — shared `parseVehicleId()` in `$lib/server/lubeloggerProxy.ts`, same rule as `/api/fuelup`).      |
| Cache        | None — every request hits LubeLogger (matches `reminders` / `last-fuelup`).                                                                       |
| Response 200 | `VehicleInfo` — the **unwrapped** object (LubeLogger returns a 1-element array; the client unwraps `[0]`).                                        |
| Response 400 | `{ error: 'vehicleId required' }` or `{ error: 'invalid vehicleId' }`.                                                                            |
| Response 502 | `{ error: string }` — any `LubeLoggerError`, including an empty / malformed upstream array (matches the `reminders` route's blanket-502 pattern). |
| Response 500 | `{ error: string }` — anything else thrown.                                                                                                       |

`VehicleInfo` shape (`src/lib/server/lubelogger.ts`) — typed under `culture-invariant: true`:

```ts
interface VehicleInfo {
  vehicleData: Vehicle; // reuses the loose Vehicle type
  gasRecordCount: number;
  gasRecordCost: number;
  serviceRecordCount: number;
  serviceRecordCost: number;
  repairRecordCount: number;
  repairRecordCost: number;
  upgradeRecordCount: number;
  upgradeRecordCost: number;
  taxRecordCount: number;
  taxRecordCost: number;
  lastReportedOdometer: number;
  pastDueReminderCount: number;
  veryUrgentReminderCount: number;
  urgentReminderCount: number;
  notUrgentReminderCount: number;
  nextReminder: Reminder | null; // object when reminders exist, else null
}
```

Costs are in the LubeLogger instance currency. `plan*` counts exist upstream
but are intentionally not modelled. Page-side display math (TCO sum, zero-row
drop, reminder summary) lives in `src/lib/client/stats.ts` — see
[`stats-page.md`](./stats-page.md).

### `GET /api/vehicle/odometer-records?vehicleId=<id>`

Source: `src/routes/api/vehicle/odometer-records/+server.ts`. The vehicle's
odometer records trimmed to `{ date, odometer, equipmentIds }[]`, so `/history`
can label a fill-up with the equipment LubeLogger credited it to (via the
odometer record it auto-inserts for each fill-up). Same `parseVehicleId` +
`withLubeLogger` shape as `reminders` / `info`: 400 on a bad id, 502 on an
upstream failure.

### `GET /api/vehicle/equipment?vehicleId=<id>`

Source: `src/routes/api/vehicle/equipment/+server.ts`. Backs the `/odometer`
page — see [`odometer-entry.md`](./odometer-entry.md).

| Field        | Value                                                                                                 |
| ------------ | ----------------------------------------------------------------------------------------------------- |
| Request      | Query: `vehicleId` (required, positive integer — shared `parseVehicleId()`).                          |
| Cache        | None — every request hits LubeLogger.                                                                 |
| Response 200 | `Equipment[]` — `{ id: number, description: string, isEquipped: boolean, distanceTraveled: number }`. |
| Response 400 | `{ error: 'vehicleId required' }` or `{ error: 'invalid vehicleId' }`.                                |
| Response 502 | `{ error: 'Could not fetch equipment from LubeLogger' }` — any `LubeLoggerError`.                     |
| Response 500 | `{ error: string }` — anything else thrown.                                                           |

LubeLogger returns every field as a string (`isEquipped: "True"`); the server
normalizes to the typed shape above.

### `POST /api/odometer`

Source: `src/routes/api/odometer/+server.ts`. Odometer-only record (no fuel),
optionally tagged with equipment. Queued offline in the `quicklogger-odometer` IndexedDB database and replayed by the SW — see [`odometer-entry.md`](./odometer-entry.md).

| Field         | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Request body  | `application/json` — `OdometerSubmissionInput` (`src/lib/shared/types.ts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Fields        | `vehicleId` (positive integer), `date` (`YYYY-MM-DD`), `odometer` (non-negative integer), optional `notes` (string), optional `equipmentIds` (positive integers), `clientSubmissionId` (required, non-empty string — keys the 60 s duplicate guard shared with `/api/fuelup`), optional `includeEquipped` and `queueReplay` (literal `true` only — anything else is ignored), optional `setEquipped: { equipmentId, equipped }` (Equip / Unequip: after the reading is written — or found already upstream on a replay — the item's Equipped flag is set via `setEquipmentEquipped`; a 5xx there is a 502, so a queued row retries and its replay skips the reading, while a LubeLogger 4xx is reported as `equipmentError` on the 200 because the reading is already logged). |
| Pre-check     | Every write first GETs the vehicle's odometer records (and, with `includeEquipped` or `setEquipped`, its equipment — an Equip / Unequip whose item isn't on the vehicle is refused with a 404 before anything is written). They give the trip start sent as `initialOdometer` — the record just before this one by date, then odometer, with per-item handling of a record already at the same reading — and the replay match. A 4xx from the pre-check is passed through; a 5xx / network failure returns 503 (never write on uncertainty).                                                                                                                                                                                                                                   |
| Replay dedupe | With `queueReplay: true` (SW replay loop only) the write is skipped when a record at the same date + odometer has the same notes and the records at that reading carry every ticked item.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Response 200  | `{ ok: true, recordId: number \| null }`, plus `deduped: true` when a replay matched an existing record; with `setEquipped`, `equipment` (the updated item) or `equipmentError` (string — the reading was logged but LubeLogger refused the Equipped change with a 4xx).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Response 503  | `{ error: string }` — the pre-check GET failed; a queued entry stays `'queued'`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Response 413  | Advertised `Content-Length` over 16 KiB (pre-parse guard, same pattern as `/api/fuelup`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Response 4xx  | `{ error: string }` — validation failure (400), a `setEquipped` item not on the vehicle (404, nothing written), or LubeLogger's 4xx passed through (a 2xx `success: false` "Access Denied" maps to 403).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Response 502  | `{ error: 'Could not add odometer record to LubeLogger' }` — upstream 5xx, a non-JSON 2xx, or an unexplained `success: false`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Response 500  | `{ error: string }` — anything else thrown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

### `GET /api/fx?from=<code>&to=<code>`

Source: `src/routes/api/fx/+server.ts`. Backed by `CurrencyService` —
see [`docs/technical/fx-chain.md`](./fx-chain.md) for the resolution
flow.

| Field        | Value                                                                                                                                                        |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Request      | Query: `from`, `to`. Both uppercased server-side, then validated as 3-letter ISO-4217 codes (`/^[A-Z]{3}$/`).                                                |
| Cache        | Persistent on-disk JSON at `FX_CACHE_PATH` (default `/data/fx-cache.json`).                                                                                  |
| Response 200 | `{ rate: number, source: string, fetchedAt: number, stale: boolean, ageHours: number }`                                                                      |
| Response 400 | `{ error: 'from and to required' }` if either param is empty; `{ error: 'from and to must be 3-letter currency codes' }` if either fails the ISO-4217 shape. |
| Response 503 | `{ available: false }` — `FxUnavailableError` (no provider succeeded and no usable cache). The page interprets this as "show the manual-FX field".           |
| Response 500 | `{ error: 'unexpected server error' }` — any other error; detail logged server-side, never echoed.                                                           |

### `POST /api/fuelup`

Source: `src/routes/api/fuelup/+server.ts`. The single submit endpoint.

The endpoint accepts `application/json` (the default path), `application/x-www-form-urlencoded`,
and `multipart/form-data`. The multipart variant additionally accepts two optional file parts —
`pumpImage` and `odometerImage` — carrying the resized OCR JPEG bytes (the _exact_ bytes the
client sent to `/api/ocr` this session). When ≥1 image part is present, the server uploads each
to `POST /api/documents/upload`, then creates the record via the **JSON variant** of
`gasrecords/add` with the nested `files` array. **Record-first:** a per-image upload failure or a
failed size/magic-byte gate skips that file and sets `photoWarning` in the success body — it never
fails the fuelup. When no image parts are present (JSON submit, or multipart with no images), the
server takes the unchanged flat-multipart `addGasRecord` path. Image bytes are never written to
IndexedDB or the SW cache — attach is online-only (see `docs/technical/attach-ocr-photo.md`).

| Field           | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request body    | `application/json` or `application/x-www-form-urlencoded` or `multipart/form-data`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Required fields | `vehicleId`, `date`, `odometer`, `volume`, `volumeUnit`, `cost`, `currency`, `clientSubmissionId`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Numeric guard   | `vehicleId` must coerce to a positive integer (coerced onto the body before use — the JSON path would otherwise pass a raw string into the authenticated upstream URL). `odometer`, `volume`, `cost` must be finite and `> 0`, and are coerced onto the body (JSON numeric strings are accepted). `volumeUnit` must be exactly `'gal'` or `'L'`. `currency` must be a 3-letter ISO-4217 code (normalized to uppercase). `date` must be a non-empty string. `clientSubmissionId` must be a non-empty, non-whitespace string — it keys the idempotency window, so an empty value would collide unrelated submissions onto one shared key (the second would get the first's cached 200 and never reach upstream). |
| Idempotency     | 60-second in-memory window keyed on `clientSubmissionId`. Repeat POSTs in the window return the original cached response. **Only successes are cached** — a failed submit evicts its marker on completion so a genuine retry reaches upstream (the offline-queue replay depends on this after a 502). Entries past the window are swept on the next POST — but only **settled** entries: an entry whose submission is still in flight is never evicted however old, so a late duplicate dedups against it instead of re-submitting concurrently.                                                                                                                                                               |
| Replay dedupe   | When the body carries `queueReplay: true` (SW replay loop only), the server GETs the vehicle's gas records from LubeLogger before writing and skips the write if a record with the same `date` + `odometer` + `fuelConsumed` (± 0.0005 in the instance volume unit — 0.0005 gal on a gallons instance, 0.0005 L on a liters instance) already exists — returning a normal 200 with `deduped: true` and a `submitted` snapshot mirroring the **matched record**. A failed pre-check GET returns 503 (never write on uncertainty). Covers day-later replays the 60 s window can't. Full rationale: [`offline-queue.md`](./offline-queue.md#replay-dedupe).                                                       |

#### Success response (200)

```json
{
  "ok": true,
  "submitted": {
    "volume": 11.23,
    "volumeUnit": "gal",
    "cost": 42.18,
    "currency": "USD",
    "fxRate": 1.0,
    "fxSource": "frankfurter",
    "fxStale": false
  }
}
```

`submitted.currency` — the instance currency (`LUBELOGGER_CURRENCY`) that `submitted.cost` is
denominated in. Both snapshot write sites read it from here so the cross-currency unit price on
`/history` is server-authoritative; the service-worker replay loop has no `localStorage` to read it
from otherwise (see [`fillup-unit-price.md`](./fillup-unit-price.md), issue #57).

`photoWarning?: string` — present iff attach was requested but ≥1 image did not attach (the record
was still created).

`deduped?: boolean` — present (literal `true`) iff a `queueReplay`-flagged submit matched a record
already in LubeLogger. No new write happened; `submitted.volume`/`submitted.cost` mirror the
matched record (what's actually upstream), while the `fx*` fields describe this request's unused
conversion (kept for response-shape parity).

#### Error responses

| Status | Body                                                                          | When                                                                                                                                                                                                                                                                                                                                                      |
| ------ | ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 400    | `{ error: 'unsupported content-type: ...' }`                                  | Body parse failed.                                                                                                                                                                                                                                                                                                                                        |
| 413    | `{ error: 'request body must be <= N bytes' }`                                | Advertised `Content-Length` exceeds 2 × `OCR_MAX_IMAGE_MB` + 256 KiB form slack (two photo parts max, each gated to the image policy post-parse). Early best-effort guard — with the transport's `BODY_SIZE_LIMIT=Infinity` the body would otherwise be fully buffered before any check; an absent or lying header falls through to the post-parse gates. |
| 400    | `{ error: 'missing fields: ...' }`                                            | Required field missing or null.                                                                                                                                                                                                                                                                                                                           |
| 400    | `{ error: 'invalid fields (must be > 0 / non-empty): ...' }`                  | Zero/negative/NaN on a numeric field, non-integer `vehicleId`, unknown `volumeUnit`, empty `date`, or a non-string / empty / whitespace-only `clientSubmissionId`.                                                                                                                                                                                        |
| 4xx    | `{ error: string }`                                                           | `LubeLoggerError` with upstream status < 500 — passed through with the same status (the mapping is `status >= 500 ? 502 : status`, so any sub-500 status passes through; in practice 4xx). Upstream status/body stay in server logs (`lubelogger non-ok`).                                                                                                |
| 502    | `{ error: string }`                                                           | `LubeLoggerError` with upstream 5xx — re-emitted as 502. Generic message only.                                                                                                                                                                                                                                                                            |
| 503    | `{ error: 'exchange rate unavailable — retry later or enter a manual rate' }` | `FxUnavailableError` (chain dry, no manual rate). 5xx so a queued replay stays `'queued'`.                                                                                                                                                                                                                                                                |
| 500    | `{ error: 'unexpected server error' }`                                        | Any other thrown error. The exception detail is logged server-side (`fuelup submit failed`), never echoed to the client.                                                                                                                                                                                                                                  |
| 403    | `{ error: 'origin not allowed' }`                                             | Global CSRF guard (`hooks.server.ts`) — `Origin` header present and ≠ the app's own origin on this mutating request. Runs before the handler above; see [`logging.md`](./logging.md).                                                                                                                                                                     |

The 4xx-passthrough is what the SW replay loop relies on: it marks the
queue entry `'failed'` exactly when the response is `>= 400 && < 500`.
5xx responses (including the 502 LubeLogger-upstream branch) leave the
entry `'queued'` for the next sync trigger.

### `GET /api/ocr` — status probe (v0.2.0+)

Always `200 application/json`. Body:

```json
{ "enabled": false }
```

or

```json
{ "enabled": true, "modes": ["pump", "odometer"], "chainTimeoutMs": 90000 }
```

`enabled` is `true` iff at least one of the four provider slots is
configured: `OLLAMA_VISION_URL` (ollama-local), `OLLAMA_CLOUD_API_KEY`
(ollama-cloud), `OPENROUTER_API_KEY` (openrouter), or
`OPENAI_COMPATIBLE_URL` + `_API_KEY` + `_MODEL` (openai-compatible) —
see `selectProvider` in `src/lib/server/ocr.ts`. `modes` lists modes the
dispatcher actively handles. `chainTimeoutMs` (present only when enabled;
`OcrStatus` in `src/lib/shared/types.ts`) is the sum of the effective
chain's per-slot timeouts — the `/` page loader uses it (+10 s) for its
client-side abort timeout on `POST /api/ocr`. Used by the `/` page loader
to decide whether to render the camera affordances.

### `POST /api/ocr` — read pump or odometer (v0.2.0+)

**Request:** `multipart/form-data`

- `image` — image file (JPEG / PNG / WebP / HEIC), ≤ `OCR_MAX_IMAGE_MB` (default 5 MiB).
- `mode` — `'pump'` | `'odometer'`.
- Optional fields, all defensively parsed (malformed values silently
  collapse to absent): `rotation` (`0`/`90`/`180`/`270`) and
  `cropX`/`cropY`/`cropW`/`cropH` (all four or nothing, fractions in
  [0, 1]) feed the audit row only; `lastOdometerMi` / `lastPricePerUnit`
  (finite positive numbers) feed the prompt builders as soft
  sanity-check hints.

Like the other upload routes, the endpoint has an early best-effort 413
pre-guard from the advertised `Content-Length` (`_contentLengthExceeds`,
image policy + 64 KiB multipart-envelope allowance) before the body is
buffered; an absent or lying header falls through to the authoritative
post-parse `file.size` check.

**200 response (discriminated by `mode`):**

```json
{ "mode": "pump", "volume": 11.2, "volumeUnit": "gal", "cost": 42.18, "pricePerUnit": 3.78 }
```

or

```json
{ "mode": "odometer", "odometer": 87612 }
```

**Error matrix:**

| Status | Cause                                                                                            | Headers              |
| ------ | ------------------------------------------------------------------------------------------------ | -------------------- |
| 400    | mode missing, unknown mode, multipart parse failure, missing image, empty image (0 bytes)        | —                    |
| 402    | daily $ budget exhausted                                                                         | —                    |
| 413    | image > `OCR_MAX_IMAGE_MB` (default 5 MiB)                                                       | —                    |
| 415    | magic-byte sniff failed (not JPEG/PNG/WebP/HEIC)                                                 | —                    |
| 422    | per-mode range failure OR cross-field drift > 5% (pump)                                          | —                    |
| 429    | per-IP rate limit                                                                                | `Retry-After: <sec>` |
| 502    | all providers failed, or returned malformed JSON                                                 | —                    |
| 503    | no provider configured (UI should hide camera via `GET /api/ocr`)                                | —                    |
| 403    | CSRF origin mismatch — global guard, runs before this handler (see [`logging.md`](./logging.md)) | —                    |

Failed-but-billed attempts (the provider responded, then parse / schema /
range validation failed) still debit the daily budget with their token-cost
estimate — otherwise billed failures would burn money invisibly and the 402
gate would never trip. Network/timeout failures cost 0.

The endpoint never persists image bytes. The audit log at
`/data/ocr-audit.jsonl` records, per attempt: HMAC-keyed IP hash, SHA-256
image hash, the parsed numeric fields, `rotationApplied`,
`cropApplied`/`cropRect`, the `lastOdometerMi`/`lastPricePerUnit` hints
(when supplied), `imgBytes`, `imageType`, `provider`, `model`,
`fellbackFrom`, `latencyMs`, and `costCents`. Failures write an audit row
too (`ok: false`, `parsed: null`, plus an `error` code/message).

### `POST /api/log` (v0.2.3+)

Browser + service worker forward `error` / `unhandledrejection` records here. Server tags each with a hardcoded top-level `source: client`, the `User-Agent`, and the pathname from `Referer`; client-supplied `ctx` is quarantined under `client_ctx` so it can't collide with server-owned fields — the service worker's `source: 'service-worker'` marker lives inside that `client_ctx`, not at the top level. Rate-limited 60 req/min per IP, batches capped at 20 records / 100kb total; individual records over 8kb are silently skipped (`continue`), not rejected. The 100kb batch cap is enforced twice: from the advertised `Content-Length` _before_ the body is buffered (early 413 — the transport's `BODY_SIZE_LIMIT=Infinity` means nothing below the app rejects first), then again on the buffered text for chunked/lying-header bodies. Returns `204 No Content` on success.

Request body:

```json
{ "records": [{ "level": "error", "msg": "window error", "ts": "...", "ctx": {} }] }
```

See [`logging.md`](./logging.md) for the full record shape and the client-logger contract.

### `GET /api/server-info` (v0.2.3+)

Source: `src/routes/api/server-info/+server.ts`. **Health probe** — always
`200 application/json`, even when LubeLogger is down ("I checked and it's down"
is a successful result). Merges LubeLogger's `/api/info` and `/api/version` via
`Promise.allSettled`. Consumed by the Settings page, which caches the body in
localStorage under `quicklogger-server-info` (`src/lib/client/server-info.ts`)
for instant SWR paint.

| Field        | Value                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request      | No params.                                                                                                                                                                                                                                                                                                                                                                                        |
| Cache        | None server-side. Client: the service worker caches the last good 2xx response in `quicklogger-api-cache-v1` (network-first via the shared `networkFirst` helper — same policy and cache bucket as `/api/vehicles`, see [`service-worker.md`](./service-worker.md)), so an offline reload still gets real instance settings. Also cached in `quicklogger-server-info` (localStorage) — see below. |
| Response 200 | `ServerInfo` (`src/lib/shared/types.ts`) — see below. Always 200.                                                                                                                                                                                                                                                                                                                                 |

```ts
interface ServerInfo {
  reachable: boolean; // ≥1 upstream call resolved
  status: 'ok' | 'unauthorized' | 'unreachable'; // distinguishes 401 from down
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean; // guarded numeric semver compare
  locale: string | null; // cached from /api/info
  currencySymbol: string | null; // cached from /api/info
  decimalSeparator: string | null; // cached from /api/info
  dateFormat: string | null; // cached from /api/info
  lubeloggerCurrency: string | null; // LubeLogger instance currency (ISO 4217); from server env LUBELOGGER_CURRENCY (default 'USD'), null on UNREACHABLE
  appCurrentVersion: string | null; // app's own __APP_VERSION__ (runtime); set even on the UNREACHABLE fallback — null only when the Vite define is absent (vitest)
  appLatestVersion: string | null; // latest quicklogger GitHub release tag, v-stripped
  appUpdateAvailable: boolean; // guarded compare of appCurrentVersion vs appLatestVersion
  appReleaseUrl: string | null; // GitHub release html_url
}
```

`status` is `ok` when reachable; `unauthorized` if every upstream rejection is a
`LubeLoggerError` 401; else `unreachable` (404 / 5xx / network / timeout). See
[`server-info.md`](./server-info.md) for the full merge rules.
The `app*` fields come from a third `Promise.allSettled` arm calling the GitHub `releases/latest` endpoint via `src/lib/server/github-release.ts` (3 s timeout, 1 h TTL cache); a GitHub failure cannot disturb the LubeLogger fields.

#### `quicklogger.dismissedUpdateVersion` (localStorage, v0.2.3+)

A single string — the `appLatestVersion` whose home update-banner the user
dismissed (`src/lib/client/dismissed-update.ts`). The banner is hidden while
`appLatestVersion === dismissedUpdateVersion`; a newer release brings it back.
Separate key from `quicklogger-server-info` (network-written) and
`quicklogger.prefs` (Settings-written) to keep one writer per key. Absent →
banner shows (correct default). The Settings block and drawer dot ignore it.

### Why no `/api/manifest.webmanifest`

`manifest.webmanifest` is a static file under `static/`, served by the
SvelteKit static handler — not an `+server.ts` route. It's precached
by the service worker via the `files` array.

## LubeLogger upstream calls

The server module `src/lib/server/lubelogger.ts` is the only place
quicklogger talks to LubeLogger. Every request carries
`x-api-key: ${LUBELOGGER_API_KEY}` and targets `${LUBELOGGER_URL}`.

All requests carry `culture-invariant: true` in addition to `x-api-key`,
forcing typed JSON responses (numbers, booleans) and ISO `YYYY-MM-DD` dates
regardless of LubeLogger's instance locale. Set once in
`LubeLoggerClient.request()`.

### Client surface

`LubeLoggerClient` (instantiated per request inside each route
handler) exposes the following methods mapped to LubeLogger's REST API:

| quicklogger method                                       | LubeLogger endpoint                                                                     | Returns                                                                  |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `listVehicles()`                                         | `GET /api/vehicles`                                                                     | `Vehicle[]`                                                              |
| `listGasRecords(vehicleId)`                              | `GET /api/vehicle/gasrecords?vehicleId=N`                                               | `GasRecord[]`                                                            |
| `listReminders(vehicleId)`                               | `GET /api/vehicle/reminders?vehicleId=N`                                                | `Reminder[]`                                                             |
| `getVehicleInfo(vehicleId)`                              | `GET /api/vehicle/info?vehicleId=N`                                                     | `VehicleInfo` (unwrapped from a 1-element array)                         |
| `setEquipmentEquipped(vehicleId, equipmentId, equipped)` | `GET .../equipmentrecords?vehicleId=N`, then `PUT /api/vehicle/equipmentrecords/update` | `Equipment`; full record sent back with only `isEquipped` changed        |
| `listEquipment(vehicleId)`                               | `GET /api/vehicle/equipmentrecords?vehicleId=N`                                         | `Equipment[]` (normalized from LubeLogger's all-string records)          |
| `listOdometerRecords(vehicleId)`                         | `GET /api/vehicle/odometerrecords?vehicleId=N`                                          | `OdometerRecord[]` (`id`, ISO `date`, numeric odometers) — replay dedupe |
| `addOdometerRecord(vehicleId, payload)`                  | `POST /api/vehicle/odometerrecords/add?vehicleId=N` (JSON)                              | `{ recordId? }`; throws on a `success: false` body                       |
| `uploadDocument(bytes, filename)`                        | `POST /api/documents/upload`                                                            | `UploadedFile` (`{ name, location, isPending }`)                         |
| `addGasRecord(vehicleId, payload, files?)`               | `POST .../gasrecords/add` — JSON variant when `files` non-empty, else flat multipart    | `void`                                                                   |
| `fetchImage(path)`                                       | `GET <path>` (expects `/images/<uuid>.<ext>`)                                           | raw `Response` — caller streams the body, copies `content-type`          |
| `getInfo()`                                              | `GET /api/info`                                                                         | `LubeLoggerInfo` (version + locale/format fields)                        |
| `getVersion()`                                           | `GET /api/version`                                                                      | `LubeLoggerVersion` (`currentVersion` + `latestVersion`)                 |

### Timeout

Per-request timeout defaults to **5 seconds** (`timeoutMs ?? 5_000` in
the `LubeLoggerClient` constructor). The `/healthz` route overrides
this to 2 seconds; all other routes accept the 5 s default.
Cancellation uses `AbortSignal.timeout(timeoutMs)` — the underlying
`fetch` is aborted on expiry.

### `addGasRecord` form-data fields

`POST /api/vehicle/gasrecords/add` takes `multipart/form-data`. The
client sends the payload **lowercase** because LubeLogger's POST
handler is case-insensitive on form-data field names — the
`AddGasRecordPayload` interface enforces the casing at the type level
so the wire shape stays consistent.

| Field          | Type     | Required | Notes                                                                                                            |
| -------------- | -------- | -------- | ---------------------------------------------------------------------------------------------------------------- |
| `date`         | `string` | yes      | ISO `YYYY-MM-DD`; LubeLogger parses under invariant culture and stores correctly.                                |
| `odometer`     | `string` | yes      | Integer-as-string.                                                                                               |
| `fuelconsumed` | `string` | yes      | Decimal-as-string, in LubeLogger's configured volume unit (`gallons_us` by default; written with `.toFixed(3)`). |
| `isfilltofull` | `string` | yes      | `'true'` \| `'false'`.                                                                                           |
| `missedfuelup` | `string` | yes      | `'true'` \| `'false'`.                                                                                           |
| `cost`         | `string` | no       | Decimal-as-string, in LubeLogger's configured currency (`.toFixed(2)`).                                          |
| `notes`        | `string` | no       | Optional free text.                                                                                              |
| `tags`         | `string` | no       | Optional, comma-separated on the LubeLogger side.                                                                |

### `GasRecord` (response shape from `listGasRecords`)

LubeLogger serializes gas records as JSON with **camelCase** keys. Under
`culture-invariant: true` (which the client always sends) primitives are
JSON-typed and dates are ISO.

| Field                  | Type                                      | Nullable                                   |
| ---------------------- | ----------------------------------------- | ------------------------------------------ |
| `id`                   | `number`                                  | no                                         |
| `vehicleId`            | `number`                                  | no                                         |
| `date`                 | `string` (ISO `YYYY-MM-DD`)               | no                                         |
| `odometer`             | `number`                                  | no                                         |
| `fuelConsumed`         | `number`                                  | no                                         |
| `cost`                 | `number`                                  | no (always present)                        |
| `fuelEconomy`          | `number`                                  | no (always present, `0` when not computed) |
| `isFillToFull`         | `boolean`                                 | no                                         |
| `missedFuelUp`         | `boolean`                                 | no                                         |
| `notes`                | `string \| null`                          | yes                                        |
| `tags`                 | `string` (comma-separated, possibly `''`) | no                                         |
| `extraFields`, `files` | `unknown[]`                               | no (usually empty)                         |

The casing asymmetry — camelCase reads, lowercase writes — is
LubeLogger's own quirk. `GasRecord` and `AddGasRecordPayload` mirror
both directions so the type system catches drift.

### Error handling — `LubeLoggerError`

Any non-2xx response throws `LubeLoggerError extends Error` with:

| Property  | Type                | Source                                                         |
| --------- | ------------------- | -------------------------------------------------------------- |
| `name`    | `'LubeLoggerError'` | Set in the constructor; route handlers can `instanceof`-check. |
| `status`  | `number`            | The upstream HTTP status.                                      |
| `body`    | `string`            | Raw response body text (or `''` if reading failed).            |
| `message` | `string`            | `` `LubeLogger ${status}: ${body.slice(0, 200)}` ``            |

The route handlers use this for status-class routing — `/api/vehicles`
and `/api/vehicle/last-fuelup` re-emit any `LubeLoggerError` as a
quicklogger 502; `/api/fuelup` re-emits any sub-500 status unchanged
(in practice 4xx — so the SW replay marks the entry `'failed'`) and 5xx
as a 502 (so the SW leaves the entry `'queued'`).

## Cross-references

- [`docs/technical/offline-queue.md`](./offline-queue.md) — queue
  lifecycle and replay path.
- [`docs/technical/fx-chain.md`](./fx-chain.md) — the FX side of
  `/api/fx` and `/api/fuelup`.
- [`docs/technical/service-worker.md`](./service-worker.md) — fetch
  handler routing rules.

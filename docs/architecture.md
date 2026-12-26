# Architecture

quicklogger is a mobile-first PWA that submits fillups to a self-hosted LubeLogger over HTTP. SvelteKit (adapter-node) runs on the server, Svelte 5 with runes runs on the client, and nothing is fetched at runtime that wasn't bundled at build time — the only runtime dependency beyond Node and the LubeLogger API is `rotating-file-stream` (log-file rotation).

## Overview

The system has three surfaces:

- **Browser / installed PWA** on the user's phone — Safari or any modern Chromium. The service worker precaches the app shell, so the form opens instantly even on a flaky connection. A per-vehicle `localStorage` snapshot plus an IndexedDB queue keep the form (including the last-fillup prefill) usable while LubeLogger is unreachable.
- **SvelteKit server** running in a Node 24 container. Mostly stateless — persistence is limited to a handful of on-disk stores under `/data` (an FX cache, the OCR daily budget tally, the OCR audit log + its HMAC key, and an optional rotating log file — each detailed in its own module section below) plus an in-process 60s idempotency map. All upstream calls go through `src/lib/server/lubelogger.ts`.
- **LubeLogger container** on the operator's network. quicklogger never talks to LubeLogger from the browser — the SvelteKit server is the only client.

**Deployment topology note.** When quicklogger and LubeLogger run in the same Docker compose stack, the SvelteKit server reaches LubeLogger via container DNS (e.g. `http://lubelogger:8080`) — traffic stays on the internal Docker network and LubeLogger never needs to be exposed to the public internet just for the backend's API calls. `LUBELOGGER_URL` is the only switch; point it at an internal hostname for the co-located case, or at a public URL for split deployments. Either way, the browser only ever talks to the SvelteKit origin.

```
    iPhone (Safari/PWA)
            │
            │ HTTPS (your reverse proxy / Tailscale / LAN)
            ▼
    SvelteKit server (Node container)
    ├── /api/vehicles
    ├── /api/vehicle/last-fuelup
    ├── /api/vehicle/reminders
    ├── /api/vehicle/info
    ├── /api/vehicle/image
    ├── /api/vehicle/equipment
    ├── /api/vehicle/odometer-records
    ├── /api/fuelup       ←──── form submits land here
    ├── /api/odometer     ←──── odometer-only entries (+ equipment, optional photo)
    ├── /api/fx
    ├── /api/ocr          ←──── photo OCR extraction
    ├── /api/log          ←──── client + sw error forwarding
    ├── /api/server-info
    └── /healthz
            │
            │ HTTP (Docker internal network when co-located)
            ▼
    LubeLogger container
    ├── /api/vehicle/gasrecords/add       ←──── fillups stored here
    └── /api/vehicle/odometerrecords/add  ←──── odometer entries stored here
```

## Server modules

Every server module is pure and unit-testable; I/O is centralized in `env.ts` and `lubelogger.ts`.

### Units conversion (`src/lib/shared/units.ts`)

Pure helpers between US gallons and liters. The constant `GAL_TO_L = 3.785411784` is the exact definitional ratio (US gallon, NIST). `toGallons(value, unit)` / `toLiters(value, unit)` accept `'gal' | 'L'`. Negative inputs throw `RangeError`; unknown units throw `TypeError`. No external dependencies.

### Environment configuration (`src/lib/server/env.ts`)

Single source of truth for env-var access — other server modules call `loadEnv()` rather than reading `process.env` directly. Required vars `LUBELOGGER_URL` and `LUBELOGGER_API_KEY` throw `EnvError` if missing; `FX_PROVIDERS` (CSV) is validated against a known-providers set, with unknown names also throwing `EnvError`. `LUBELOGGER_VOLUME_UNIT` (`gallons_us` | `liters`), `LUBELOGGER_DISTANCE_UNIT` (`miles` | `km`) and `LUBELOGGER_CURRENCY` (`USD`) describe the upstream LubeLogger's configured units and currency; unit values are validated at startup (`EnvError` on anything else). Full reference: [`docs/user/configuration.md`](./user/configuration.md).

**Photo OCR (optional, v0.2.0+):**
`OLLAMA_VISION_URL`, `OLLAMA_VISION_MODEL` (`qwen2.5vl:7b`),
`OLLAMA_VISION_TIMEOUT_MS` (`60000`), `OLLAMA_KEEP_ALIVE` (`30m`),
`OPENROUTER_API_KEY`, `OPENROUTER_VISION_MODEL`
(`google/gemini-2.5-flash-lite`), `OPENROUTER_VISION_TIMEOUT_MS` (`30000`),
`OLLAMA_CLOUD_API_KEY`, `OLLAMA_CLOUD_URL` (`https://ollama.com`),
`OLLAMA_CLOUD_MODEL` (`gemma4:31b`), `OLLAMA_CLOUD_TIMEOUT_MS` (`30000`),
`OPENAI_COMPATIBLE_URL`, `OPENAI_COMPATIBLE_API_KEY`,
`OPENAI_COMPATIBLE_MODEL`, `OPENAI_COMPATIBLE_TIMEOUT_MS` (`30000`),
`OCR_PROVIDER_CHAIN` (CSV; default = configured slots in order
`ollama-local, openrouter, ollama-cloud, openai-compatible`),
`OCR_DAILY_BUDGET_USD` (`1.00`), `OCR_RATE_LIMIT_PER_HOUR` (`20`),
`OCR_BUDGET_PATH` (`/data/ocr-budget.json`), `OCR_AUDIT_PATH`
(`/data/ocr-audit.jsonl`), `OCR_AUDIT_KEY_PATH`
(`/data/ocr-audit-key.txt`), `OCR_AUDIT_HMAC_KEY`,
`OCR_PUMP_VOLUME_MAX` (`200`), `OCR_PUMP_COST_MAX` (`500`),
`OCR_PUMP_PRICE_PER_UNIT_MAX` (`20`), `OCR_ODOMETER_MAX_MI` (`1000000`),
`OCR_MAX_IMAGE_MB` (`5`).

The feature is enabled iff at least one of `OLLAMA_VISION_URL`,
`OPENROUTER_API_KEY`, `OLLAMA_CLOUD_API_KEY`, or
`OPENAI_COMPATIBLE_URL`+`KEY`+`MODEL` is set. Provider selection is
resolved per-request — a transient outage on any slot doesn't
permanently disable the camera button. Full user-facing reference
lives in
[`docs/user/configuration.md`](user/configuration.md#photo-ocr-v020).

### FX provider chain (`src/lib/server/currency.ts`)

Multi-provider FX resolver with a 24-hour fresh cache, a 7-day stale fallback, and a 3-second per-provider timeout. Defaults to a three-provider chain (`frankfurter`, `erapi`, `fawazahmed`). Details: [`docs/technical/fx-chain.md`](./technical/fx-chain.md).

### LubeLogger client (`src/lib/server/lubelogger.ts`)

Single integration point with LubeLogger — every upstream call flows through `LubeLoggerClient`. The client is reachable via container DNS on the same Docker network (preferred for security) or over a public URL; `LUBELOGGER_URL` is the switch. Auth is `x-api-key` from `LUBELOGGER_API_KEY` (Editor scope on the LubeLogger side). Default request timeout is 5s via `AbortSignal.timeout()`; `/healthz` constructs its own client with a 2s override so the probe fails fast. Non-2xx responses throw `LubeLoggerError` (status + body); `/api/fuelup` maps 5xx to 502 and passes 4xx through unchanged. Per-method/per-field reference: [`docs/technical/idb-and-api.md`](./technical/idb-and-api.md) § _LubeLogger upstream calls_.

### Shared server utilities

- **`src/lib/server/lubeloggerProxy.ts`** — shared plumbing for the API proxy routes: `lubeloggerFromEnv()` is the one construction site for the env-configured `LubeLoggerClient`, plus `parseVehicleId` / `withLubeLogger` helpers used by the vehicle GET proxies.
- **`src/lib/server/cache.ts`** — generic `TtlCache` with single-flight dedup: concurrent gets for the same key share one in-flight promise.
- **`src/lib/server/vehicleCache.ts`** — one shared 5-minute `TtlCache` of the normalized vehicle list, used by both `/api/vehicles` and `/api/vehicle/image` so a cold page load makes a single upstream `listVehicles()` call (review #36).
- **`src/lib/server/atomicFile.ts`** — crash-safe, race-safe write primitives (per-path lock + atomic rename) for the on-disk JSON stores under `/data` (review #4).
- **`src/lib/server/github-release.ts`** — fetches the latest GitHub release (1-hour TTL, 3 s timeout) so `/api/server-info` can surface update availability.

### Conversion orchestrator (`src/lib/server/convert.ts`)

Combines `units.ts` and `currency.ts` into a single `convertSubmission()` call used by `POST /api/fuelup`. Behavior: if `manualFxRate` is set on the input the rate is used verbatim and `fxSource` is recorded as `'manual'` — the currency service is not consulted. Otherwise the currency service resolves the rate per its provider chain; stale rates pass through with `fxStale: true`. Volume converts to whichever unit `targetVolumeUnit` names — `toGallons` for `gallons_us`, `toLiters` for `liters` — so both LubeLogger unit configurations submit cleanly (#69). Pure module — all I/O is delegated to the injected `CurrencyService`, so the whole thing is trivially testable with a fake.

### OCR rate limiter (`src/lib/server/ocrRateLimit.ts`)

In-memory sliding-window rate limiter, keyed per IP. Default
`OCR_RATE_LIMIT_PER_HOUR=20` — a real fillup takes >5 minutes, so 20/hr
is an abuse signal, not a usage limit. Single-replica only; if quicklogger
ever scales to >1 replica or moves behind Authentik forward-auth, swap the
key to the authenticated user (or move the bucket to `/data`). Returns
`{ allowed: true }` or `{ allowed: false, retryAfterSec }`; the `/api/ocr`
handler maps the false case to a 429 with `Retry-After` header.

### OCR daily budget (`src/lib/server/ocrBudget.ts`)

Daily $ cap for cloud OCR calls. Persisted at `/data/ocr-budget.json` as a
single object `{ date: 'YYYY-MM-DD' (UTC), calls, costCents }`. Tally rolls
over at `00:00 UTC`. `check()` returns `{ ok: false }` once
`costCents > OCR_DAILY_BUDGET_USD * 100` — the route handler maps that to
`402 Payment Required`. `add(costCents)` records each successful call;
ollama records 0 (local inference), OpenRouter records the per-call
estimate (~0.006 cents for Gemini Flash Lite). At the $1/day default,
that's ~16,000 OpenRouter calls/day before the budget closes.
`add()` runs as a per-file-locked, atomic read-modify-write (see
[`technical/photo-ocr.md`](./technical/photo-ocr.md#persistence-under-data)),
so concurrent calls can't under-count the tally and a crash mid-write can't
corrupt it.

### OCR audit log (`src/lib/server/ocrAudit.ts`)

Append-only JSONL at `/data/ocr-audit.jsonl`. One row per OCR call,
including failures. Row shape: `{ ts, mode, ipHash, imgHash, imgBytes,
imageType, provider, model, fellbackFrom, latencyMs, costCents, parsed, ok,
error? }`. `parsed` is the discriminated `OcrResult` (`OcrPumpResult` or
`OcrOdometerResult`) on success, `null` on failure.

`ipHash` is HMAC-SHA-256 keyed by a 32-byte secret. Resolution order:
`OCR_AUDIT_HMAC_KEY` env override → existing file at `OCR_AUDIT_KEY_PATH`
→ generate and persist (0600 perms). The persistence ensures hash
stability across container restarts; the file lives on the same `/data`
bind mount as the rest of the OCR state.

`imgHash` is SHA-256 of the post-receive bytes — useful for spotting
re-tries of the same image without storing pixels. Rotation: when the
next append would cross 10 MiB, the live file is renamed to `.1`
(overwriting any prior `.1`) and a fresh file starts on the next append
— one prior generation is kept. It used to truncate to 0 bytes, which
let anyone who could spam OCR wipe the forensic trail (review #33).

### OCR validators + dispatcher (`src/lib/server/ocr.ts`)

`sniffImageType(bytes)` — magic-byte sniff. Recognises JPEG, PNG, WebP,
HEIC. Returns `null` for anything else; the `/api/ocr` handler maps null
to `415 Unsupported Media Type`. Per-mode JSON-schema and range
validators live in [`ocrModes.ts`](#ocr-mode-contracts-srclibserverocrmodests).
The dispatcher (`runOcrPipeline`, `selectProvider`) is documented further
down once all upstream pieces are in place.

### OCR mode contracts (`src/lib/server/ocrModes.ts`)

The `MODES` map (keyed by `OcrMode`) is the single source of truth for
mode-specific prompt, JSON schema, schema validator (hand-written, no
zod), range validator (env-bound), and optional cross-field validator.
The dispatcher switches on mode by `MODES[mode]` lookup — no `if/else`
chains.

**Pump contract** — schema-validates `{ volume, volumeUnit ∈ ['gal','L'],
cost, pricePerUnit }`. Range-validates each numeric against
`OCR_PUMP_VOLUME_MAX` / `OCR_PUMP_COST_MAX` /
`OCR_PUMP_PRICE_PER_UNIT_MAX`. Cross-field-validates that
`cost ≈ volume × pricePerUnit` within 5% drift (real-world pump rounding
sits well inside that band).

**Odometer contract** — schema-validates `{ odometer }`. Range-validates
against `OCR_ODOMETER_MAX_MI`. No cross-field check (single field). The
prompt also names the instance's configured distance unit
(`LUBELOGGER_DISTANCE_UNIT`, threaded in as `PromptContext.distanceUnit`),
so a km instance's vision model is told "kilometers" instead of the
pre-#69 hardcoded "miles". The _relative-range_ check vs the previous
fillup happens client-side
([`+page.svelte`](#--main-form)) — the server has no access to prior
fillup history, and the failure mode is user-recoverable.

### OCR providers (`src/lib/server/ocrProviders.ts`)

Provider interface: `extract(bytes, prompt, schema) → unknown`.
Providers don't know about modes — the dispatcher pulls `prompt` +
`schema` from `MODES[mode]` and passes them. Each provider has a
`name: OcrSlotName` set per-instance via the constructor's
`slotName` field.

**Two classes, four slots.** `OllamaOcrProvider` serves both
`ollama-local` (no auth) and `ollama-cloud` (Bearer auth, Ollama Cloud
endpoint). `OpenRouterOcrProvider` serves both `openrouter` (fixed
URL) and `openai-compatible` (configurable URL, key, model).

**Ollama path** — POSTs to `${url}/api/chat` with `format: <schema>`,
`temperature: 0`, `keep_alive: 30m` (default), `stream: false`, and
the base64-encoded image bytes. Response is parsed through
`parseLenientJson` (anchors on first `{` to last `}`) — Ollama Cloud
returns JSON wrapped in markdown fences and some models append
trailing prose, so a strict `JSON.parse` would error. Local Ollama
returns clean JSON; the helper is idempotent on that.

**OpenRouter path** — POSTs to the configured URL (default
`https://openrouter.ai/api/v1/chat/completions`) with
`Authorization: Bearer ${apiKey}`, the OpenAI-compatible
chat-completions shape, `max_tokens: 256` (anti-runaway), and
`response_format: { type: 'json_schema', strict: true, schema }`.
Strict `JSON.parse` on success — the `strict: true` contract is
enforced by OpenRouter and any well-behaved OAI-compatible endpoint.
Strict mode on Groq and OpenAI also demands that every schema list
all its properties as `required` and set `additionalProperties: false`
(missing it is an HTTP 400 on every call); the mode schemas follow that
rule from v0.4.0 and a test holds them to it — see
[`photo-ocr.md` § Strict structured output](./technical/photo-ocr.md#strict-structured-output-v040).

**ChainOcrProvider** — wraps an ordered list of providers, tries them
in sequence. Bounded — each slot is tried at most once per request.
On total failure the last error propagates and the route handler
maps it to `502 Bad Gateway`. `activeProvider` and `lastFellbackFrom`
getters drive audit attribution; `lastFailures` (v0.4.0) carries each
skipped slot's error for the `ocr provider fellback` warning. `name` getter returns the active
provider's name (or `chain[0].name` before any extract has run).

### OCR dispatcher (`src/lib/server/ocr.ts` — pipeline)

`selectProvider(env)` returns `{ provider, chainTimeoutMs }`. It
walks `env.ocrProviderChain ?? DEFAULT_SLOT_ORDER`, asks `buildSlot`
to construct each named slot, and drops those whose env vars aren't
set. `chainTimeoutMs` is the sum of surviving slots' per-slot
`timeoutMs` values — flows through the `GET /api/ocr` probe into the
client `postOcr` request timeout (`chainTimeoutMs + 10_000`).

### Observability — structured logger (`src/lib/server/logger.ts`)

Every server request gets a short `request_id` from `src/hooks.server.ts`, attached to a child logger on `event.locals.logger` and exposed as `X-Request-ID` on the response. Each request emits one access-log JSON record at request end; modules along the way (`LubeLoggerClient`, `runOcrPipeline`, `CurrencyService`, `OcrBudget`, `OcrAudit`) log at the level that matches the event — debug for normal flow, warn for handled degradation, error for failed requests. The client + service worker forward `window error` / `unhandledrejection` records to `/api/log`, which routes them through the same logger so phone-side failures land in the same stream as server activity. See [`docs/technical/logging.md`](./technical/logging.md) for the level taxonomy and env-var reference.

| Surviving slots | `selectProvider` returns                                         |
| --------------- | ---------------------------------------------------------------- |
| 0               | `{ provider: null, chainTimeoutMs: 0 }` → `/api/ocr` returns 503 |
| 1               | `{ provider: <bare>, chainTimeoutMs: <slot> }`                   |
| 2+              | `{ provider: ChainOcrProvider([...]), chainTimeoutMs: <sum> }`   |

`runOcrPipeline(input)` orchestrates one request: magic-byte sniff →
`MODES[mode]` lookup → provider call → `validateSchema` →
`validateRanges` → `validateCrossField` (pump only) → return tagged
outcome. Selection runs per-request — a transient outage on any slot
doesn't permanently disable the feature.

## Frontend

### State management

The frontend keeps state in three buckets, each with a clear purpose:

- **`localStorage`** (`src/lib/client/prefs.ts`) — user preferences: `lastVehicleId`, `defaultVolumeUnit`, `defaultCurrency`, `odometerPrefillEnabled`, `odometerIncrementMi`. Single storage key `quicklogger.prefs` holds a JSON blob. A second key per vehicle (`quicklogger.lastFuelup.<id>`) caches the most recent upstream `GasRecord` for the offline-prefill resolver.
- **`IndexedDB`** (`src/lib/client/idb.ts`) — submission queue (`pendingSubmissions`, db version `1`) holding `'queued'`, `'failed'`, and `'synced'` rows. Schema and state machine: [`docs/technical/offline-queue.md`](./technical/offline-queue.md). Combined IDB + HTTP API reference: [`docs/technical/idb-and-api.md`](./technical/idb-and-api.md).
- **Service worker `Cache Storage`** — app-shell precache for instant launch. Details: [`docs/technical/service-worker.md`](./technical/service-worker.md).

These are intentionally separated: prefs are sync + tiny, the queue is async + structured, the SW cache is opaque + binary. No state lives in shared in-memory stores — every page load reads from the authoritative source.

## Frontend pages

Seven pages live behind the slide-in drawer in `+layout.svelte`: **Log Fuel** (`/`), **Log Odometer** (`/odometer`), **Vehicles** (`/vehicles`), **Settings** (`/settings`), **History** (`/history`), **Maintenance** (`/maintenance`), and **Stats** (`/stats`). User-facing tour: [`docs/user/app-pages.md`](./user/app-pages.md); internals for the maintenance route in [`docs/technical/maintenance-page.md`](./technical/maintenance-page.md) the stats route in [`docs/technical/stats-page.md`](./technical/stats-page.md), and the odometer route in [`docs/technical/odometer-entry.md`](./technical/odometer-entry.md). An eighth route, `/offline`, sits outside the drawer: it's the prerendered carrier for the service worker's offline shell, only ever seen directly if someone navigates to `/offline` by hand.

### `/` — main form

The single most-used page. `+page.ts` loads the vehicle list and last-fuelup snapshot (with the offline resolver as fallback when upstream is unreachable), resolving the active vehicle via `resolveSelectedVehicle` — URL `vehicleId` param → `prefs.lastVehicleId` → `vehicles[0]` — the same precedence History, Maintenance, and Stats use. URL query params on the route drive Apple Shortcuts deep-link pre-fill (Path 1 of the Shortcuts integration). The form fields seed **once** from those params at mount (`$state(untrack(…))`); because the vehicle picker is a separate route (`/vehicles`), changing the vehicle is a navigation round-trip that unmounts the form. To stop that round-trip from wiping an in-progress entry (#50), the form hands its entered values (`volume`, `volumeUnit`, `cost`, `currency`, `fillToFull`, `date`, `notes`) to the picker on the URL and the picker forwards them onto its return URL, where the form re-seeds from the same prefill channel. The **odometer is deliberately not carried** — it re-prefills from the newly-picked vehicle's last fillup. An in-memory OCR photo _attachment_ can't ride a URL, so it does reset on a vehicle change. A `$effect` block fetches the FX rate from `/api/fx` whenever the currency selector changes; if the chain is exhausted, `needsManualFx` reveals a manual-rate field. Submit is gated client-side by a `canSubmit` derived (all four required fields present; the three numerics — odometer/volume/cost — are > 0 and the date is set); the same contract is enforced server-side in `/api/fuelup`'s `validate()`, so non-form callers (Shortcuts, direct curl) get a 400 with the failing field names.

Cross-links for the detail this section deliberately doesn't repeat:

- User view of the form + per-page tour: [`docs/user/app-pages.md`](./user/app-pages.md) § _Log Fuel_.
- Prefill / `+N mi` chip / per-tank delta UX: [`docs/user/odometer-prefill.md`](./user/odometer-prefill.md).
- Offline submit behavior + queue mechanics: [`docs/technical/offline-queue.md`](./technical/offline-queue.md).
- Offline last-fillup resolver (cache + queue): [`docs/technical/offline-odometer-prefill.md`](./technical/offline-odometer-prefill.md).

#### Photo OCR (UI integration)

**Photo OCR affordances (v0.2.0+):** when `data.ocrEnabled` is true, up
to two camera chips render together in one row above the Odometer/Date
grid — a pump chip (only when `data.ocrModes` includes `'pump'`) and an
odometer chip (only when `data.ocrModes` includes `'odometer'`). Each
opens a hidden `<input type="file" accept="image/*">` — no `capture`
attribute, so the browser's own camera/library picker decides. A pick
opens `<OcrPreview>` (v0.3.0), a modal that lets the user rotate and crop
the photo before it's sent; OCR only fires once the user submits from
that screen, via `resizeForOcr` (1024 px long edge, JPEG q=0.8, EXIF
stripped) POSTing to `/api/ocr`. On 200, a suggestion card renders
**below** the trigger row — it doesn't replace the chip — showing the
detected values; `[Use]` populates form fields, `[Discard]` dismisses it.

Odometer mode also checks the detected value against `data.lastFuelup`
before showing `[Use]`: a reading lower than last renders an amber
warning chip with `[Use anyway]` (applies the detected value despite the
warning) and `[Dismiss]` instead of the normal suggestion card. The
separate "too far above last" jump check used to live here too; it was
moved out to run once, at submit time, as smart-check E — see _Smart
checks_ below — to avoid a redundant double-warning (#20b).

Errors (429, 402, 413, 415, 422, 502, network/timeout) reuse the
existing toast surface with mode-specific messages. Preview/rotate/crop
internals: [`docs/technical/photo-ocr.md`](technical/photo-ocr.md).

#### EXIF photo-date prefill

A pump-photo pick also reads the file's EXIF `DateTimeOriginal` tag
(`src/lib/client/exif.ts` — a hand-rolled JPEG/HEIC parser, no library)
and, if the date differs from today, pre-fills the form's Date field and
shows a "set from photo" cue; a missing EXIF date (or one matching
today) leaves the field untouched with a "no date in photo" cue instead.
This runs only from the pump-photo capture path
(`prefillDateFromPhoto`, called from `handlePumpCamera`) — picking an
odometer photo never touches the date field. Details:
[`docs/technical/photo-ocr.md`](technical/photo-ocr.md#date-prefill-from-photo-v020).

#### Smart checks

Before `/api/fuelup` is called, `evaluateSmartChecks`
(`src/lib/client/smart-checks.ts`) runs six pure checks against the
entered values and the last fillup: a lower-than-last odometer, an older
date with a higher odometer, a same-day duplicate, a future date, an
implausibly large odometer jump (the "too far above last" case moved out
of the OCR flow above), and a suspiciously small volume. Any issue
disables the submit button and lists the messages in an amber chip with
a "Submit anyway" bypass. Gated by the `smartChecksEnabled` pref
(default on). Details:
[`docs/technical/smart-checks.md`](technical/smart-checks.md).

#### Photo attachment

When a capture was sent to OCR this session, the exact resized bytes
stay in memory (`attachPumpBlob` / `attachOdometerBlob`) and, by
default, are attached to the LubeLogger record on submit: the page POSTs
`multipart/form-data` with `pumpImage` / `odometerImage` parts instead
of JSON, which `/api/fuelup` parses and forwards via
`LubeLoggerClient.uploadDocument()`. A toggle button (`aria-pressed`,
default on) lets the user opt out per-submit once at least one photo has
been sent to OCR.
Attach is online-only: a submission that falls back to the offline queue
never carries photo bytes — the staged blobs are cleared once the
IndexedDB enqueue succeeds, and deliberately left in place (for a retry)
if the enqueue itself fails. Details:
[`docs/technical/attach-ocr-photo.md`](technical/attach-ocr-photo.md).

### Service worker (`src/service-worker/index.ts`)

App-shell precache + network-first routing for `/api/*` + message-driven queue replay (no BackgroundSync). `/api/vehicles` and `/api/server-info` each get a dedicated network-first branch (shared `networkFirst` helper, cached in `API_CACHE`) ahead of the generic `/api/*` branch, so a cold offline start still has a vehicle list and unit/currency settings to render instead of falling through to the generic branch's uncached 504. Details: [`docs/technical/service-worker.md`](./technical/service-worker.md).

## Data flow

End-to-end walkthrough of a fillup submission — the most useful "data flow" lens for someone new to the system.

1. **User opens the app.** The service worker serves the cached shell instantly. `+page.ts` runs in the browser and fetches the vehicle list from `/api/vehicles` and the last-fuelup snapshot from `/api/vehicle/last-fuelup`. On a successful fetch, the loader writes the raw `GasRecord` to `localStorage` keyed by vehicle id; on failure, it consults `resolveOfflineLastFillup` (cache + IDB queue) and reports `lastFuelupSource: 'offline'`.
2. **User selects vehicle, enters odometer / volume / cost.** The client-side `canSubmit` derived gates the submit button until all four required fields are satisfied (the three numerics — odometer/volume/cost — are > 0 and the date is set). The odometer opens pre-filled when `prefs.odometerPrefillEnabled` is true and a last-fuelup is available.
3. **FX preview.** A `$effect` in the page calls `/api/fx?from=<currency>&to=USD` whenever the currency selector changes; the server consults the FX chain (cache → providers → stale fallback) and returns a rate. If the chain is fully exhausted, the page reveals the manual-rate field.
4. **User taps "Log fillup".** Submit is additionally gated by smart checks (see _Smart checks_ above) — if `evaluateSmartChecks` returns any issues, the button stays disabled and an amber chip lists them until the user edits a field or taps "Submit anyway". Once clear, the page POSTs `FuelSubmissionInput` (with a fresh client-side UUID) to `/api/fuelup` — as `multipart/form-data` with `pumpImage`/`odometerImage` parts when a staged OCR photo is being attached (see _Photo attachment_ above), otherwise as JSON.
5. **Server-side processing.** `/api/fuelup` validates required fields, calls `convertSubmission()` (units + FX), then `LubeLoggerClient.addGasRecord()` which POSTs form-data to LubeLogger's `POST /api/vehicle/gasrecords/add`. The in-process idempotency map drops duplicate `clientSubmissionId` POSTs: a pending marker is registered _before_ the upstream write, so two concurrent in-flight duplicates (a double-tap, or the SW queue replay racing this submit) share one write rather than both creating a record; a completed success is then cached for 60s to absorb a later resubmit. When both containers are co-located in one compose stack, this hop stays on the internal Docker network.
6. **Response.** 200 with `{ ok: true, submitted: { volume, volumeUnit, cost, currency, fxRate, fxSource, fxStale } }`, plus a top-level `photoWarning` string if an attached photo failed to upload (the record is still written). The page shows a success toast and appends a `'synced'` row to the IndexedDB queue — a permanent local trail used by the offline resolver on future loads.
7. **If `/api/fuelup` fails.** A 4xx is a terminal rejection (the page shows a rejection toast and does _not_ queue — won't fix itself). Any other failure (network, 5xx) enqueues the submission to IndexedDB with status `'queued'` and shows "Saved locally — will sync when online". The service worker drains the queue on next app focus, visibility change, or `onMount`, marking each entry `'synced'` on success or `'failed'` on a 4xx replay response.

Cross-cutting details — per-endpoint shapes in [`docs/technical/idb-and-api.md`](./technical/idb-and-api.md); offline queue mechanics in [`docs/technical/offline-queue.md`](./technical/offline-queue.md).

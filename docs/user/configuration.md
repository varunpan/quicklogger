# Configuration

Full env-var reference for self-hosted deploys. The source of truth is
`src/lib/server/env.ts` — anything documented here matches what that
file reads at startup.

quicklogger's runtime is configured entirely through environment
variables. There is no settings file on disk for server-side
configuration. Per-user form preferences (default unit, default
currency, odometer prefill behaviour) live in browser `localStorage`
on each device — see [`app-pages.md`](app-pages.md#settings-settings).

## Supported env vars

All env vars in one table, ordered by area. Photo OCR is feature-gated
— see the activation note under the table.

| Var                            | Type                     | Required | Default                             | Purpose                                                                                                                                                                                                                        |
| ------------------------------ | ------------------------ | -------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `LUBELOGGER_URL`               | URL                      | **yes**  | —                                   | Base URL of your LubeLogger instance (no trailing slash). All upstream API calls are made against this host.                                                                                                                   |
| `LUBELOGGER_API_KEY`           | string                   | **yes**  | —                                   | API key used for the `x-api-key` header on every LubeLogger request.                                                                                                                                                           |
| `LUBELOGGER_VOLUME_UNIT`       | `gallons_us` \| `liters` | no       | `gallons_us`                        | The volume unit your LubeLogger instance stores fuel in. Imperial Calculation checked → `gallons_us`; metric/UK instances → `liters`. Any other value fails at startup with `EnvError`.                                        |
| `LUBELOGGER_DISTANCE_UNIT`     | `miles` \| `km`          | no       | `miles`                             | The distance unit your LubeLogger instance tracks odometers in. Drives every distance label in the app (history, stats, maintenance, smart-check messages, photo filenames). Any other value fails at startup with `EnvError`. |
| `LUBELOGGER_CURRENCY`          | ISO 4217 code            | no       | `USD`                               | The currency LubeLogger expects for cost. quicklogger converts every submission to this currency at submit time via the FX chain, AND renders upstream-cached fillups in this currency (via `Intl.NumberFormat`).              |
| `FX_PROVIDERS`                 | comma-separated list     | no       | `frankfurter,erapi,fawazahmed`      | Ordered list of FX providers tried in sequence when the cache is cold or stale. First success wins.                                                                                                                            |
| `FX_CACHE_PATH`                | filesystem path          | no       | `/data/fx-cache.json`               | On-disk path the server reads/writes for the persistent FX cache. The directory is created if it doesn't exist.                                                                                                                |
| `PORT`                         | int                      | no       | `3000`                              | HTTP listen port for the Node server.                                                                                                                                                                                          |
| `ORIGIN`                       | URL                      | no       | —                                   | The public origin SvelteKit's CSRF check should accept on POSTs. Set this when you run behind a reverse proxy that terminates a different hostname than the one Node sees.                                                     |
| `OLLAMA_VISION_URL`            | URL                      | no       | —                                   | URL of an ollama instance with a vision-capable model loaded. Setting this (or any other provider slot) activates the Photo OCR feature.                                                                                       |
| `OLLAMA_VISION_MODEL`          | string                   | no       | `qwen2.5vl:7b`                      | Ollama model tag for OCR. `qwen2.5vl:7b` (~6 GB) is the tested default.                                                                                                                                                        |
| `OLLAMA_VISION_TIMEOUT_MS`     | int (ms)                 | no       | `60000`                             | Per-call timeout for the ollama provider. CPU inference takes 15–30 s.                                                                                                                                                         |
| `OLLAMA_KEEP_ALIVE`            | duration                 | no       | `30m`                               | How long ollama holds the model in memory between calls.                                                                                                                                                                       |
| `OPENROUTER_API_KEY`           | string                   | no       | —                                   | If set, adds OpenRouter as a cloud fallback (or sole provider). Activates Photo OCR.                                                                                                                                           |
| `OPENROUTER_VISION_MODEL`      | string                   | no       | `google/gemini-2.5-flash-lite`      | OpenRouter model id.                                                                                                                                                                                                           |
| `OPENROUTER_VISION_TIMEOUT_MS` | int (ms)                 | no       | `30000`                             | Per-call timeout for the OpenRouter provider. Cloud is reliably <5 s.                                                                                                                                                          |
| `OCR_DAILY_BUDGET_USD`         | number (USD)             | no       | `1.00`                              | Runaway cap. Server returns 402 once exceeded.                                                                                                                                                                                 |
| `OCR_RATE_LIMIT_PER_HOUR`      | int                      | no       | `20`                                | Per-IP sliding-window rate limit. Abuse signal, not a usage limit.                                                                                                                                                             |
| `OCR_BUDGET_PATH`              | filesystem path          | no       | `/data/ocr-budget.json`             | Daily-tally persistence path.                                                                                                                                                                                                  |
| `OCR_AUDIT_PATH`               | filesystem path          | no       | `/data/ocr-audit.jsonl`             | Append-only audit log. Rotates at 10 MiB by truncation.                                                                                                                                                                        |
| `OCR_AUDIT_KEY_PATH`           | filesystem path          | no       | `/data/ocr-audit-key.txt`           | HMAC key file; auto-generated if absent. `0600` perms.                                                                                                                                                                         |
| `OCR_AUDIT_HMAC_KEY`           | hex string               | no       | —                                   | Optional explicit override. When unset, key is generated and persisted to `OCR_AUDIT_KEY_PATH`.                                                                                                                                |
| `OCR_PUMP_VOLUME_MAX`          | number                   | no       | `200`                               | Range bound on detected pump volume (raw value in gal or L).                                                                                                                                                                   |
| `OCR_PUMP_COST_MAX`            | number                   | no       | `500`                               | Range bound on detected pump cost (raw pump-display number).                                                                                                                                                                   |
| `OCR_PUMP_PRICE_PER_UNIT_MAX`  | number                   | no       | `20`                                | Range bound on detected price per unit.                                                                                                                                                                                        |
| `OCR_ODOMETER_MAX_MI`          | int                      | no       | `1000000`                           | Absolute upper bound on odometer reading, in your instance's distance unit (name is historical — see below).                                                                                                                   |
| `OCR_MAX_IMAGE_MB`             | int (1–50)               | no       | `5`                                 | Max accepted upload size, MiB. Sole size gate — oversized images get a clean 413. See note below.                                                                                                                              |
| `OLLAMA_CLOUD_API_KEY`         | string                   | no       | —                                   | If set, enables the `ollama-cloud` provider slot (Ollama Cloud; needs paid usage credits). Activates Photo OCR.                                                                                                                |
| `OLLAMA_CLOUD_URL`             | URL                      | no       | `https://ollama.com`                | Base URL of the Ollama Cloud API (override only for compatible proxies).                                                                                                                                                       |
| `OLLAMA_CLOUD_MODEL`           | string                   | no       | `gemma4:31b`                        | Cloud model tag. See [`photo-ocr.md`](photo-ocr.md#ollama-cloud-model-selection) for tested alternatives.                                                                                                                      |
| `OLLAMA_CLOUD_TIMEOUT_MS`      | int (ms)                 | no       | `30000`                             | Per-call timeout for the `ollama-cloud` slot.                                                                                                                                                                                  |
| `OPENAI_COMPATIBLE_URL`        | URL                      | no       | —                                   | Chat-completions endpoint URL (e.g. Groq, Cerebras, OpenAI direct). Required to enable the `openai-compatible` slot.                                                                                                           |
| `OPENAI_COMPATIBLE_API_KEY`    | string                   | no       | —                                   | Bearer token for the OpenAI-compatible endpoint. Required to enable the slot.                                                                                                                                                  |
| `OPENAI_COMPATIBLE_MODEL`      | string                   | no       | —                                   | Model id at the OpenAI-compatible endpoint. Required to enable the slot.                                                                                                                                                       |
| `OPENAI_COMPATIBLE_TIMEOUT_MS` | int (ms)                 | no       | `30000`                             | Per-call timeout for the `openai-compatible` slot.                                                                                                                                                                             |
| `OCR_PROVIDER_CHAIN`           | CSV                      | no       | (configured slots in default order) | Override the fallback order. CSV of `ollama-local`, `ollama-cloud`, `openrouter`, `openai-compatible`. Unknown / duplicate names fail boot.                                                                                    |

The startup loader fails fast (`EnvError`) if a required var is missing
or if `FX_PROVIDERS` contains an unknown provider name.

**Photo OCR activation.** The Photo OCR feature (v0.2.0+) is hidden
unless at least one of `OLLAMA_VISION_URL`, `OPENROUTER_API_KEY`,
`OLLAMA_CLOUD_API_KEY`, or `OPENAI_COMPATIBLE_API_KEY`+URL+MODEL is
set. With none configured, the camera affordances stay hidden and
the rest of the `OCR_*` / `OLLAMA_*` / `OPENROUTER_*` /
`OPENAI_COMPATIBLE_*` vars are inert defaults.

## Variable details

### LubeLogger upstream

#### `LUBELOGGER_URL`

Required. The base URL where your LubeLogger instance is reachable
from the quicklogger server (no trailing slash). All upstream API
calls — vehicle list, fillup submit, odometer history — are made
against this host. Example:

        LUBELOGGER_URL=https://lubelogger.example.com

#### `LUBELOGGER_API_KEY`

Required. The API key LubeLogger issues for programmatic access. Sent
on every upstream request as the `x-api-key` header. Generate one in
LubeLogger under Settings → API.

#### `LUBELOGGER_VOLUME_UNIT`

Both `gallons_us` and `liters` are supported (since v0.3.2). Set this
to **match your LubeLogger instance's own volume unit** — quicklogger
cannot auto-detect it, because LubeLogger's `/api/info` exposes no
unit fields. A mismatch doesn't error; it silently writes
wrong-magnitude numbers upstream (e.g. entering liters while
quicklogger believes the instance is `gallons_us` inserts a number
~3.8x too small).

The form's own `Gal`/`L` toggle is for input convenience only; the
server always converts the entered volume to whatever unit
`LUBELOGGER_VOLUME_UNIT` specifies before posting.

#### `LUBELOGGER_DISTANCE_UNIT`

Labels only — odometer values pass through unconverted regardless of
this setting. It controls how distances are displayed (history,
stats, maintenance, smart-check messages) and the suffix used in
saved photo filenames, e.g. `odometer-12345km.jpg`.

#### `LUBELOGGER_CURRENCY`

Set this when your LubeLogger tracks costs in a currency other than
USD (e.g. `CAD`, `EUR`). The form will continue to accept cost in any
of its supported entry currencies; the server converts to your target
before insert. Example:

        LUBELOGGER_CURRENCY=CAD

A submission entered as `42.18 USD` will be FX-converted to CAD before
landing in LubeLogger.

**Affects client-side rendering** (v0.2.3+): the home strip and history
list render upstream-cached fillups in this currency. Per-entry queue
rows render in the currency entered at log time (independent of this var).
The active locale (from LubeLogger's `/api/info`) determines symbol
placement, decimal separator, and grouping.

### FX conversion

#### `FX_PROVIDERS`

Override the default chain when:

- A provider is consistently rate-limiting you and you want to drop it.
- You want a different fallback order.
- You're testing one specific provider in isolation.

Supported provider names: `frankfurter`, `erapi`, `fawazahmed`. Any
unsupported name causes startup to fail with `Unknown FX provider`. Example:

        FX_PROVIDERS=frankfurter,fawazahmed

See [`currency-fx.md`](currency-fx.md) for what each provider does.

#### `FX_CACHE_PATH`

Default is `/data/fx-cache.json`, which assumes a Docker volume mounted
at `/data`. Change it if you're running outside of Docker or your
volume is mounted elsewhere. The file is small (one JSON object,
typically a few hundred bytes); make sure the directory is writable by
the process user.

Example for local dev outside Docker:

        FX_CACHE_PATH=./fx-cache.json

### Server runtime

#### `PORT`

Change when port 3000 conflicts with something else on the host, or
when you're running multiple quicklogger instances on the same host
behind a reverse proxy.

#### `ORIGIN`

SvelteKit validates the `Origin` header on POST requests as a CSRF
defense. When the server runs inside a container behind a reverse
proxy, Node sees the proxy's request and may reject the POST because
the `Origin` doesn't match what it expects. Set `ORIGIN` to your
**public** URL — what the browser actually sees in its address bar:

        ORIGIN=https://quicklogger.example.com

If you're running quicklogger directly on a host with no proxy, you
can leave this unset and SvelteKit will accept POSTs from any origin
that matches its own listening address.

### Photo OCR (v0.2.0+)

All vars in this section are optional. The feature is hidden unless at
least one provider slot is configured: `OLLAMA_VISION_URL`,
`OPENROUTER_API_KEY`, `OLLAMA_CLOUD_API_KEY`, or the full
`OPENAI_COMPATIBLE_URL`+`API_KEY`+`MODEL` trio. Configured slots form a
fallback chain in the default order `ollama-local`, `openrouter`,
`ollama-cloud`, `openai-compatible` (overridable via
`OCR_PROVIDER_CHAIN`) — see [`photo-ocr.md`](photo-ocr.md) for the full
provider chain behaviour.

#### `OLLAMA_VISION_URL`

URL of an ollama instance with a vision-capable model loaded. Setting
this activates the Photo OCR feature with ollama as the primary
provider. Example:

        OLLAMA_VISION_URL=http://ollama:11434

The server expects the standard ollama HTTP API at this address.

#### `OLLAMA_VISION_MODEL`

The ollama model tag used for OCR requests. The default
`qwen2.5vl:7b` (~6 GB) is tested against pump displays and dashboard
odometers. Smaller models trade accuracy for memory; larger ones
trade memory for marginal accuracy. Override only if you've validated
a different model end-to-end.

#### `OLLAMA_VISION_TIMEOUT_MS`

Per-call timeout for ollama OCR requests, in milliseconds. CPU
inference on `qwen2.5vl:7b` is typically 15–30 s; the 60 s default
gives headroom for cold starts. Lower it if you're running on a GPU
and want faster failover to OpenRouter.

#### `OLLAMA_KEEP_ALIVE`

How long ollama holds the loaded model resident in memory between
calls. The default `30m` keeps the model hot through normal fillup
cadence. Set to `0` to unload immediately after each call (saves RAM,
adds cold-start latency).

#### `OPENROUTER_API_KEY`

OpenRouter API key. If set, OpenRouter becomes either the cloud
fallback (when `OLLAMA_VISION_URL` is also set) or the sole provider
(when ollama isn't configured). Either way, setting this activates
the Photo OCR feature.

#### `OPENROUTER_VISION_MODEL`

OpenRouter model identifier. The default
`google/gemini-2.5-flash-lite` is the cheapest model that reliably
reads gas-pump displays in our testing. See OpenRouter's catalog for
alternatives.

#### `OPENROUTER_VISION_TIMEOUT_MS`

Per-call timeout for OpenRouter OCR requests, in milliseconds. Cloud
inference is reliably under 5 s; the 30 s default covers tail
latency.

#### `OCR_DAILY_BUDGET_USD`

Best-effort daily cap on OCR spend, in USD. Tracked per-day (UTC). Once
exceeded, the server returns 402 on `/api/ocr` until the next UTC
rollover. It's an advisory runaway guard, not a hard guarantee —
simultaneous requests can overshoot it slightly, and it stops counting if
`/data` becomes unwritable. (Exposure is cents-scale: ~0.006¢/call behind
the per-hour rate limit.) Default `1.00` — raise it if you're a heavy user,
lower it if you want a tighter cap.

#### `OCR_RATE_LIMIT_PER_HOUR`

Per-IP sliding-window rate limit on `/api/ocr`. Treats the request
source as an abuse signal, not as a usage limit — the 20/hr default
is far above the cadence a single user fueling a few cars produces.

#### `OCR_BUDGET_PATH`

Filesystem path the server reads/writes for the daily $-spent tally.
Same Docker volume assumption as `FX_CACHE_PATH`. For local dev, see
the OCR persistence paths note below.

#### `OCR_AUDIT_PATH`

Filesystem path for the append-only OCR audit log (JSONL format).
Records HMAC-hashed client IP, image SHA-256, parsed numeric fields,
provider used, latency, fallback flag, and applied rotation. Rotates
destructively at 10 MiB.

#### `OCR_AUDIT_KEY_PATH`

Filesystem path for the HMAC key that hashes client IPs in the audit
log. Auto-generated on first run with `0600` perms if missing.
Persisting this file across restarts is what keeps audit-log IP
hashes stable across the rotation boundary.

#### `OCR_AUDIT_HMAC_KEY`

Optional explicit HMAC key (hex string). When set, overrides the
file-based key. Use this if you want to inject the key from a secrets
manager instead of letting the server persist it to disk.

#### `OCR_PUMP_VOLUME_MAX`

Upper-bound sanity check on pump-display volume readings. The OCR
result is rejected if the detected volume exceeds this (raw value, in
whichever unit the pump displays). Default `200` covers any
consumer-vehicle fillup with margin.

#### `OCR_PUMP_COST_MAX`

Upper-bound sanity check on pump-display cost readings. The OCR
result is rejected if the detected cost exceeds this (raw display
number, no currency conversion). Default `500` covers extreme fuel
prices and large fillups.

#### `OCR_PUMP_PRICE_PER_UNIT_MAX`

Upper-bound sanity check on the per-unit price detected on the pump
display. Cross-checked against `volume × price ≈ cost` (within 5%) to
catch OCR misreads of the three numbers. Default `20` covers
high-octane / diesel pricing with margin.

#### `OCR_ODOMETER_MAX_MI`

Absolute upper bound on a detected odometer reading, in your instance's
configured distance unit — the vision model is told to read (and this bound
is applied to) miles or kilometers depending on `LUBELOGGER_DISTANCE_UNIT`.
The env var keeps its historical `_MI` name from before metric-instance
support shipped (same reasoning as the `odometerIncrementMi` preference — see
[`odometer-prefill.md`](../technical/odometer-prefill.md)); renaming it would
silently reset self-hosters who've already set it. Server-side hard reject
(separate from the client-side advisory range check against the last
fillup). Default `1000000` is a safety stop, not a typical-usage check — on
a km instance, lower it if you want a tighter bound in kilometers.

#### `OCR_MAX_IMAGE_MB`

Maximum accepted image upload size, in MiB (clamped to 1–50; out-of-range
or non-numeric values fall back to `5`). The app resizes photos client-side
to a 1024 px long edge before upload, so a normal pump photo is well under
1 MiB; the default `5` is generous headroom. This is the **only** size gate —
an oversized image returns a clean `413`, never a truncated request.

> **Self-hosters:** the Docker image runs adapter-node with `BODY_SIZE_LIMIT=Infinity`
> (no transport-layer body cap) on purpose, so `OCR_MAX_IMAGE_MB` is the single
> source of truth. If you set `BODY_SIZE_LIMIT` yourself, use `Infinity` or keep it
> **at or above** `OCR_MAX_IMAGE_MB` — a tighter cap truncates resized photos
> mid-stream and they fail as `400 multipart parse failed` (the v0.2.5 regression).
> Do **not** use `0`: in adapter-node `0` is a literal 0-byte limit that rejects every
> upload, not "unlimited". When in doubt, leave `BODY_SIZE_LIMIT` at `Infinity`.

#### `OLLAMA_CLOUD_API_KEY`

Ollama Cloud API key. Setting this enables the `ollama-cloud` chain
slot. Sign up at [ollama.com](https://ollama.com). As of December 2026
there's no free tier: an account without usage credits gets HTTP 402
and the chain falls through to the next reader. Default chain order
tacks `ollama-cloud` on after `openrouter` when unset; override with
`OCR_PROVIDER_CHAIN` to move it.

#### `OLLAMA_CLOUD_URL`

Base URL of the Ollama Cloud API. Default `https://ollama.com`.
Override only if pointing at a compatible proxy.

#### `OLLAMA_CLOUD_MODEL`

Cloud model tag for OCR. Default `gemma4:31b` based on real
pump-display probes (~1 s perfect read). See
[`photo-ocr.md`](photo-ocr.md#ollama-cloud-model-selection) for the
full comparison table.

#### `OLLAMA_CLOUD_TIMEOUT_MS`

Per-call timeout for the `ollama-cloud` slot, in milliseconds. Cloud
inference is reliably under 5 s on default models; the 30 s default
covers tail latency.

#### `OPENAI_COMPATIBLE_URL`

Chat-completions endpoint URL for the `openai-compatible` slot — the
full URL ending in `/chat/completions`. All three of
`OPENAI_COMPATIBLE_URL`, `OPENAI_COMPATIBLE_API_KEY`,
`OPENAI_COMPATIBLE_MODEL` must be set to enable the slot. The endpoint
must accept image input and strict JSON-schema output
(`response_format: { type: "json_schema", strict: true }`); Groq works
from v0.4.0 — see [Set up Groq](photo-ocr.md#option-d--groq-v040).
Examples:

        OPENAI_COMPATIBLE_URL=https://api.groq.com/openai/v1/chat/completions
        OPENAI_COMPATIBLE_URL=https://api.openai.com/v1/chat/completions

#### `OPENAI_COMPATIBLE_API_KEY`

Bearer token for the `openai-compatible` endpoint. Sent as
`Authorization: Bearer …` on each call.

#### `OPENAI_COMPATIBLE_MODEL`

Vision-capable model id at the `openai-compatible` endpoint (e.g.
`qwen/qwen3.8-27b` on Groq at the time of writing, `gpt-4o` on OpenAI
direct). Groq rotates its vision models; check its models page for
what's current.

#### `OPENAI_COMPATIBLE_TIMEOUT_MS`

Per-call timeout for the `openai-compatible` slot, in milliseconds.
Default `30000`.

#### `OCR_PROVIDER_CHAIN`

Comma-separated list of provider slot identifiers, controlling the
fallback order. Valid identifiers: `ollama-local`, `ollama-cloud`,
`openrouter`, `openai-compatible`. Unknown or duplicate identifiers
fail boot with `EnvError`. When unset, the chain is auto-derived from
the configured slots in default order
`[ollama-local, openrouter, ollama-cloud, openai-compatible]`
(back-compat preserving — adding a new provider key to an existing
deploy tacks that reader on at the END unless you set
`OCR_PROVIDER_CHAIN` explicitly). The first slot is tried first; the
next only when it fails (timeout, HTTP error, unreadable reply). When
a later slot answers, the server logs `ocr provider fellback` with the
skipped slot's own error in `reason`.

Slots explicitly named in `OCR_PROVIDER_CHAIN` whose required env
vars are missing produce an `ocr chain slot skipped` WARN line and
are dropped from the effective chain. The check runs each time the
chain is built — at boot (so it shows up in the startup logs right
away) and again on every `/api/ocr` request and status probe.
Default-chain missing-config slots are silent-skipped. Example "local first, cloud fallback":

        OCR_PROVIDER_CHAIN=ollama-local,openrouter

More examples in [Choose the reader order](photo-ocr.md#choose-the-reader-order).

#### OCR persistence paths

The three `OCR_*_PATH` defaults assume the same `/data` Docker volume as
`FX_CACHE_PATH`. The server `mkdir -p`s the parent directory on first
write, so a missing nested dir is fine — but `/data/` itself is not
writable without root on macOS. For local dev outside Docker, override
them to a writable location, e.g.:

        OCR_BUDGET_PATH=./data/ocr-budget.json
        OCR_AUDIT_PATH=./data/ocr-audit.jsonl
        OCR_AUDIT_KEY_PATH=./data/ocr-audit-key.txt

## Logging (v0.2.3+)

quicklogger emits a JSON record to stdout for every request and every notable event. By default, that's all — `docker logs quicklogger` shows the stream. Set the env vars below to tune verbosity or also persist to a rotating logfile.

| Var                    | Default | Notes                                                                                                                                              |
| ---------------------- | ------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `LOG_LEVEL`            | `info`  | One of `debug`, `info`, `warn`, `error`. Invalid values fall back to `info` and emit a single warn at boot.                                        |
| `LOG_FILE_PATH`        | unset   | If set, writes the same JSON records to this rotating file. Compose example uses `/data/logs/quicklogger.log`.                                     |
| `LOG_FILE_MAX_SIZE_MB` | `5`     | Rotation threshold. Valid range 1–100; out-of-range or non-numeric values warn at boot and fall back to `5`. Ignored if `LOG_FILE_PATH` is unset.  |
| `LOG_FILE_MAX_FILES`   | `5`     | Historical files kept on disk. Valid range 1–20; out-of-range or non-numeric values warn at boot and fall back to `5`. Oldest deleted on rotation. |
| `LOG_PRETTY`           | auto    | `1` = colorized human-readable stdout; `0` = JSON. Auto-detected from `NODE_ENV` when unset.                                                       |

When the log file hits its size limit, it's renamed to `<YYYYMMDD-HHMM>-<n>-quicklogger.log` in the same folder and a fresh `quicklogger.log` starts. A small `quicklogger.log.txt` alongside tracks which rotated files to keep. If the file can't be written at all (a full disk, a read-only folder), stdout gets one `log file disabled` warning and logging carries on there.

The browser and service worker also forward thrown errors to the server, so phone-side failures land in the same log stream — no separate client log to chase down. The full level taxonomy and grep recipes live in [`docs/technical/logging.md`](../technical/logging.md).

## Cross-reference

The repo's [`README.md`](../../README.md) §Configuration shows a
minimal 5-row version of this table for first-run setup. The
[`.env.example`](../../.env.example) file at the repo root mirrors
this reference as a copy-paste template. Note that `.env.example` also
carries a few compose-only variables (`TRAEFIK_*`, `HOST_PORT`) that
are consumed by the compose files, not read by the app itself.

For the FX provider chain details and the cache file format, see
[`currency-fx.md`](currency-fx.md) (user perspective) and
[`../technical/fx-chain.md`](../technical/fx-chain.md) (internals).

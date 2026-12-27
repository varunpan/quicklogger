# Structured logger — internals

## Overview

JSON-per-line server logger with per-request `request_id`, secret redaction, optional rotating-file sink, and a forwarding endpoint that funnels browser + service-worker errors into the same stream. User view: [`docs/user/configuration.md#logging-v023`](../user/configuration.md#logging-v023). Architecture context: [`docs/architecture.md`](../architecture.md).

## Files touched

- [`src/lib/server/logger.ts`](../../src/lib/server/logger.ts) — core logger module (`createLogger`, `bootLogger`, `getLogger`), redaction, lazy rotating-file-stream sink via `createRequire`, process crash handlers.
- [`src/lib/server/env.ts`](../../src/lib/server/env.ts) — `LOG_*` env field validation with fall-back-on-invalid + `envWarnings` accumulator flushed at boot.
- [`src/hooks.server.ts`](../../src/hooks.server.ts) — per-request `request_id`, `locals.logger.child`, `X-Request-ID` response header, access-log record at level computed from final status, the defense-in-depth CSRF origin guard (`_originBlocked`) that emits a `csrf origin mismatch` warn and short-circuits to 403 before `resolve()`, and a catch around `resolve()` that logs `handler threw` at error level and converts any unhandled exception into a plain-text 500.
- [`src/app.d.ts`](../../src/app.d.ts) — `App.Locals` augmentation: `logger`, `requestId`.
- [`src/lib/server/lubelogger.ts`](../../src/lib/server/lubelogger.ts) — `LubeLoggerClient` emits debug at request start, warn on non-OK, error on timeout / network-error.
- [`src/lib/server/ocr.ts`](../../src/lib/server/ocr.ts) — `runOcrPipeline` emits records at every branch point with `ocr_raw_full` on schema / range / cross-field failures.
- [`src/lib/server/currency.ts`](../../src/lib/server/currency.ts), [`src/lib/server/ocrBudget.ts`](../../src/lib/server/ocrBudget.ts), [`src/lib/server/ocrAudit.ts`](../../src/lib/server/ocrAudit.ts), [`src/lib/server/ocrRateLimit.ts`](../../src/lib/server/ocrRateLimit.ts) — optional `logger?: Logger`, structured records on I/O failure.
- [`src/routes/api/*/+server.ts`](../../src/routes/api/) — every route picks up `locals.logger` + passes it into the consumer module; `LubeLoggerError` catches return a generic `{ error }` (upstream status/body stay in the `lubelogger non-ok` log line), and generic catch arms log the exception (`* failed` at error level) instead of echoing `err.message` to the client.
- [`src/routes/api/log/+server.ts`](../../src/routes/api/log/+server.ts) — forwarding endpoint for client / sw records; rate limit 60/min/IP, size caps 100kb/batch, 8kb/record, 20 records/batch. The batch cap is checked against the advertised `Content-Length` before the body is buffered (early 413) and re-checked on the buffered text for chunked/lying-header bodies. Expired per-IP buckets are swept opportunistically (at most once per minute) so IPs that never return can't grow the in-memory map unboundedly.
- [`src/lib/client/logger.ts`](../../src/lib/client/logger.ts) — buffered client logger, `fetch` wrapper for X-Request-ID capture, `sendBeacon` on `beforeunload`, secret redaction, per-record 4 KiB `ctx` truncation (`MAX_RECORD_BYTES`, see below).
- [`src/service-worker/index.ts`](../../src/service-worker/index.ts) — `error` + `unhandledrejection` listeners, sw install-failure beacon.

## Data model

```ts
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(msg: string, ctx?: Record<string, unknown>): void;
  info(msg: string, ctx?: Record<string, unknown>): void;
  warn(msg: string, ctx?: Record<string, unknown>): void;
  error(msg: string, ctx?: Record<string, unknown>): void;
  child(ctx: Record<string, unknown>): Logger;
}
```

Log record shape (one JSON object per line):

| Field                                     | Type             | Source                                                                                                                        |
| ----------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `ts`                                      | ISO 8601 string  | Logger, set at emit time                                                                                                      |
| `level`                                   | `LogLevel`       | Method that fired                                                                                                             |
| `msg`                                     | string           | First arg to the method                                                                                                       |
| `request_id`                              | string           | `hooks.server.ts` child binding                                                                                               |
| `route`                                   | `string \| null` | `hooks.server.ts` child binding (`event.route?.id`)                                                                           |
| `method`, `path`, `status`, `duration_ms` | —                | Access-log record at request end                                                                                              |
| `err.message`, `err.stack`, `err.name`    | —                | Set when `ctx.err` is an `Error` (unpacked by the redactor)                                                                   |
| arbitrary                                 | unknown          | Per-call `ctx` keys merged in; sensitive keys (`api_key`, `token`, `secret`, `password`, `authorization`) replaced with `***` |

Env fields on `Env` (`src/lib/server/env.ts`):

| Field              | Default                     | Notes                                                             |
| ------------------ | --------------------------- | ----------------------------------------------------------------- |
| `logLevel`         | `'info'`                    | Invalid values fall back + emit one `envWarnings` line            |
| `logPretty`        | `NODE_ENV !== 'production'` | `LOG_PRETTY=1` / `=0` override                                    |
| `logFilePath`      | `undefined`                 | Opt-in rotating file                                              |
| `logFileMaxSizeMb` | `5`                         | Bounded `1..100`; invalid → fallback + warn                       |
| `logFileMaxFiles`  | `5`                         | Bounded `1..20`; invalid → fallback + warn                        |
| `envWarnings`      | `[]`                        | Accumulator; `bootLogger` flushes each entry as one `warn` record |

## Lifecycle / control flow

**Server boot:**

1. `loadEnv()` parses `LOG_*` vars. Invalid values are coerced to defaults and a string is pushed onto `envWarnings`. Required vars throwing here happens _before_ the logger exists — that's intentional and unchanged.
2. First request triggers `ensureBoot()` in `src/hooks.server.ts`. `bootLogger(env)` opens the optional file sink (lazy `createRequire('rotating-file-stream')`), emits one `logger ready` info record, flushes `envWarnings`, registers `uncaughtException` / `unhandledRejection` handlers, and stashes the singleton.
3. The next line emits `server start` with version, host, configured OCR / FX providers, and `log_file_enabled`.
4. `ensureBoot` then calls `selectProvider(env, getLogger())` to warm the OCR provider chain. If two or more slots survive env validation, this emits a single `ocr chain effective` line listing the effective fallback order. The same call populates the process-level chain memo so subsequent per-request `selectProvider` calls stay silent for the same composition — the chain is fixed by env at boot and never changes inside one process, so logging it per request would be constant noise.
5. Every request gets `requestId = _newRequestId()`, `locals.requestId = requestId`, `locals.logger = getLogger().child({ request_id, route })`.
6. Routes pull `locals.logger` and either log directly or pass it into a **per-request** consumer built fresh that request (`runOcrPipeline`, `LubeLoggerClient`, `selectProvider`) — those carry the request's `request_id`/`route`. **Process-level singletons** (`CurrencyService` behind `fuelup`/`fx`; `OcrBudget`/`OcrAudit`/`OcrRateLimiter` behind `ocr`) are instead constructed with the root `getLogger()`, so their log lines aren't misattributed to whichever request happened to construct them first (review #28).
7. Before `resolve(event)`, the CSRF origin guard runs (`_originBlocked`): a mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) whose `Origin` header is present and ≠ the app origin gets one `csrf origin mismatch` warn (with `method`, `path`, `origin`, `expected`) and an immediate 403 — `resolve()` is skipped. A missing `Origin` (non-browser client) and safe methods fall through untouched.
8. Otherwise `resolve(event)` runs inside a `try`/`catch`. If it throws, the hook logs `handler threw` at error level (`{ err }`) and replaces the response with a plain-text `500 Internal Error` — this is the only log line for an unhandled route exception; there is no separate `* failed` line the way route handlers log their own caught errors.
9. After `resolve(event)` settles (or the 403 / `handler threw` fallback above), the hook checks the response; if it didn't already carry an `X-Request-ID`, the hook clones the response and sets one. Then one access-log record fires: `level = error` for 5xx, `warn` for 4xx (except 404 → `info`), `info` otherwise. Silenced paths (`/healthz`, `/service-worker.js`, `/favicon.ico`, `/_app/*`) skip the access-log line — so a 403 from the guard, or a `handler threw` 500, still logs its own line plus the access-log record.

**Client:**

1. `installClientLogger()` runs inside `src/routes/+layout.svelte`'s `onMount` (not at module init — it needs `window`, which isn't available during SSR module evaluation). Guards against double-install and no-window environments.
2. It wraps `window.fetch` — every response checks for an `X-Request-ID` header and stashes the most recent value in `lastRequestId`.
3. `window.addEventListener('error', …)` and `window.addEventListener('unhandledrejection', …)` push records onto an in-memory buffer (cap 20; oldest dropped on overflow). Each push schedules a flush. Every push runs through the same `push()` helper: if the serialized record (redacted `ctx` included) exceeds `MAX_RECORD_BYTES` (4 KiB), the **entire `ctx`** is replaced with `{ _truncated: true, request_id }` before buffering — a smaller, client-side limit than the server's 8 KiB per-record skip in `POST /api/log` (below), so a record can arrive at the server with `ctx` already gone.
4. Flush triggers: 10-record threshold (`queueMicrotask`-deferred), 10s timer (backoff doubles to 60s max on 5xx / network failure), or `beforeunload` (uses `navigator.sendBeacon` for fire-and-forget).
5. `POST /api/log` rate-limits 60/min/IP, validates each record's level + msg, then re-emits via `locals.logger[r.level]` with the client's own `ctx` **nested under a single `client_ctx` key** (so it can't overwrite reserved fields — see below), plus `source: 'client'`, `user_agent`, `referer_route`, and the original `ts` as `client_ts`. The server log stream is now the single place to look for both phone-side and server-side trouble.

## Edge cases & invariants

| Scenario                                                                                 | Behaviour                                                                                                                                                                                                     | Why                                                                                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Mutating request with a present, mismatched `Origin`                                     | `csrf origin mismatch` warn + 403 before `resolve()`                                                                                                                                                          | Defense-in-depth CSRF (review #17); also makes the common "phone URL ≠ `ORIGIN`" UAT 403 visible in logs, where SvelteKit's built-in check rejects it silently                                                                                                                                                 |
| `resolve(event)` throws (unhandled exception in a route/load function)                   | `handler threw` error record (`{ err }`) + plain-text `500 Internal Error` response — no route-level `* failed` line, since the route never got a chance to catch it                                          | The hook's `try`/`catch` around `resolve()` is the last line of defense; without it an uncaught exception would crash the request with no server-side record at all                                                                                                                                            |
| 404 on a missing static asset                                                            | Access-log fires at `info`, not `warn`                                                                                                                                                                        | Carved out in `levelFromStatus` — 404s on `/foo.png` aren't actionable                                                                                                                                                                                                                                         |
| `building === true` (prerender pass of `/offline` during `vite build`)                   | `handle` returns `resolve(event)` immediately — no `ensureBoot`, no access-log line                                                                                                                           | Prerendering has no runtime env; `loadEnv()` would throw `LUBELOGGER_URL not set` and fail the Docker/CI build. `/offline` is `ssr=false` with no server load, so `resolve()` only emits the static shell                                                                                                      |
| Module imported before `bootLogger` runs (tests, top-level imports)                      | `getLogger()` returns a no-op-style stdout fallback (`level: info`, `pretty: false`)                                                                                                                          | Keeps tests that import server modules in arbitrary order working without enforcing boot order                                                                                                                                                                                                                 |
| Deeply-nested `ctx` payload                                                              | Redactor stops at depth 5 and emits `'[truncated]'`                                                                                                                                                           | Bounds work per record so a pathological prefs blob can't stall a request                                                                                                                                                                                                                                      |
| `rotating-file-stream` not installed in some bundle path                                 | `defaultOpenFileSink` lazy-requires via `createRequire` — only crashes when `LOG_FILE_PATH` is set                                                                                                            | Bare ESM `import` would pull the dep into the client bundle                                                                                                                                                                                                                                                    |
| `LOG_FILE_PATH` file reaches `LOG_FILE_MAX_SIZE_MB`                                      | rotating-file-stream renames it to `<YYYYMMDD-HHMM>-<n>-<name>` in the same directory, starts a fresh file, and keeps the newest `LOG_FILE_MAX_FILES` rotated files (tracked in `<name>.txt` next to them)    | `defaultOpenFileSink` passes rfs the bare file name plus `path: dirname(...)`. Before 0.4.1 it passed the whole path as the name, so rfs built `<ts>-<n>-/data/logs/x.log`: a directory tree under the working directory. That fails in the read-only container, so file logging stopped at the first rotation |
| File sink emits `error` (rotation or a write fails)                                      | One `log file disabled` warn on stdout with `detail: log file write failed: …`; the file sink is dropped and stdout logging carries on                                                                        | rfs destroys itself on its first error, so without the listener every later record would vanish without a trace                                                                                                                                                                                                |
| Downstream handler already set `X-Request-ID` on the response                            | Hook leaves the existing header alone                                                                                                                                                                         | Lets a future SSE / proxy handler own the header without the hook stomping it                                                                                                                                                                                                                                  |
| Client buffer exceeds 20 records                                                         | Oldest record dropped on each push                                                                                                                                                                            | `error` listeners can fire faster than the server drains; bound memory before bounding behaviour                                                                                                                                                                                                               |
| Client `ctx` (post-redaction) exceeds 4 KiB (`MAX_RECORD_BYTES`)                         | The entire `ctx` is replaced with `{ _truncated: true, request_id }` before the record is buffered — a smaller limit than the server's 8 KiB per-record skip in `POST /api/log`                               | Caps the size of any one client record before it ever leaves the browser; a debugger seeing `_truncated: true` and no other `ctx` keys knows to look here, not at the 8 KiB server-side skip                                                                                                                   |
| 10-record size flush                                                                     | Deferred via `queueMicrotask`                                                                                                                                                                                 | Avoids a sync flush from the inside of a handler (would re-enter the wrapped `fetch`)                                                                                                                                                                                                                          |
| `OcrAudit.append` write fails                                                            | Logger emits `error`; promise no longer rejects                                                                                                                                                               | Append is best-effort; the audit log going stale must not fail a real OCR request                                                                                                                                                                                                                              |
| `OcrAudit` rotation rename throws                                                        | Same — funnels into the append catch: `error`, swallow                                                                                                                                                        | Same reasoning as the append branch                                                                                                                                                                                                                                                                            |
| Cyclic / function / symbol / bigint in `ctx`                                             | Redactor handles each: cycle → `'[cycle]'`, function / symbol → dropped, bigint → stringified                                                                                                                 | `JSON.stringify` would throw otherwise                                                                                                                                                                                                                                                                         |
| Two requests in flight on the same Node process                                          | Each has its own `request_id`; child loggers are independent                                                                                                                                                  | `child({ … })` returns a fresh closure over `baseCtx`; no shared mutable state                                                                                                                                                                                                                                 |
| `selectProvider` called repeatedly with the same env (every page load, every OCR submit) | Emits `ocr chain effective` only once per distinct chain composition via a process-level memo. `ensureBoot` warms it at startup, so the line lands next to `server start` and per-request callers stay silent | The chain is fixed by env at boot; logging it on every request was constant noise (~one line per page navigation). Memoizing on the comma-joined provider names re-fires only if the composition would actually differ — defensive cover for a hypothetical hot-reload that doesn't exist today                |

## Non-obvious decisions

**Client owns the upstream log line, not the route.** When `fetch('/api/foo')` fails, the client logs `error` once via `clientLogger.error` and the server's access-log on the failed `/api/foo` request also fires. Two records for one failure is fine — they carry the same `request_id` and the symmetry helps debugging. The rejected alternative (route handlers logging the inbound client error a second time) doubled the records-per-failure count for no extra signal.

**Client logger reads `X-Request-ID` via a fetch wrapper installed on `window`, not a meta tag.** The very first response from `page.goto('/')` carries the header — there's no meta-tag emission path that fires before the first SPA navigation. Wrapping `window.fetch` catches both the page-load response and every subsequent SPA fetch, with no template work.

**Untrusted client ctx is quarantined; canonical fields are authoritative.**
Two layers stop a `POST /api/log` client from forging persisted log fields
(review #32). (1) In the logger, the canonical `ts`/`level`/`msg` are written
_after_ the spread of `ctx`, so a `ctx.ts`/`ctx.level`/`ctx.msg` can't rewrite
them. (2) At the `/api/log` boundary the client's `ctx` is nested under one
`client_ctx` key rather than spread flat, so a client-supplied
`request_id`/`route`/`source` lands under `client_ctx.*` and can't collide with
the per-request binding or the server-stamped `source: 'client'`. Secret
redaction still recurses into `client_ctx`, so a nested `token` is `***` as
before. Net effect: client-forwarded records carry their keys under
`client_ctx`, not at top level.

**Secret redaction operates on keys (regex), not values.** Matching on key name (`api_key`, `token`, `secret`, `password`, `authorization`) reliably catches the cases we care about. Matching on value shape (looking for `sk-…` / Bearer token patterns) creates false positives the first time a user types `sk-something` into the notes field. Keys are stable; values aren't.

**Process-level singletons bind the root logger, not a request child.** The
lazy singletons behind `/api/fuelup`, `/api/fx`, and `/api/ocr`
(`CurrencyService`, `OcrBudget`, `OcrAudit`, `OcrRateLimiter`) live for the life
of the process, but their factories used to capture `locals.logger` — the
per-request child carrying the _first_ request's `request_id`/`route`. Every
later `fx provider failed` / `ocr audit append failed` line was then stamped
with a long-dead request's id, undermining the structured-logging design. They
now construct with `getLogger()` (the root binding, no `request_id`), which is
honest: these are process-scoped, not request-scoped. Consumers built fresh per
request — `LubeLoggerClient`, `runOcrPipeline`, `selectProvider` — still receive
`locals.logger` so their lines stay correctly attributed (review #28).

**`bootLogger` is lazy + cached, not module-init eager.** Calling `bootLogger` from `loadEnv()` would force every test that imports `env.ts` to either mock the logger or write to stdout. `ensureBoot()` in the hook fires once on first request — by then the test harness has had its chance to call `_resetLoggerForTests()`.

**`X-Request-ID` is set by cloning the response, not mutating `response.headers`.** SvelteKit's response object exposes a `Headers` instance that, depending on the underlying source (cached static, streamed body, etc.), may or may not be mutable in place. The clone-and-set path is uniform across response types.

**Access-log level mapping.** 5xx → `error`, 404 → `info`, other 4xx → `warn`, 2xx/3xx → `info`. The 404 carve-out matters because `/_app/immutable/foo.css` 404s during a deploy mismatch shouldn't page anyone — they're transient and self-resolving on the next reload.

**Rotation by `rotating-file-stream`, not by the logger itself.** The npm package handles the size watcher, atomic rename, and `maxFiles` eviction. Reimplementing that for the sake of one less dep would be a long tail of edge cases (mid-write rotation, fs race) the package already solves.

**The sink passes rotating-file-stream a file name and a folder, not a path.** `defaultOpenFileSink` calls `createStream(basename(path), { path: dirname(path), … })`. rotating-file-stream treats its first argument as a file name and builds rotated names as `<YYYYMMDD-HHMM>-<n>-<name>` inside `options.path`, which defaults to the working directory. Before v0.4.1 the whole path went in as the name, so a rotation tried to create a folder like `./20261226-2142-1-/data/logs/` under the working directory. On a read-only container that fails, and the file went quiet. A unit test now rotates a real stream from an empty working directory and checks that everything lands in the log's own folder.

**A sink error drops the file, not the logger.** The first `error` from the file stream writes one `log file disabled` warn to stdout and stops writing to the file. rotating-file-stream destroys itself after its first error anyway, so retrying would only throw again, and stdout is the stream `docker logs` reads.

## Future considerations

- **Sampling for `info` records on hot paths.** No need yet — sub-100 req/min on the homelab. Add if any deployment outgrows it.
- **OTLP export sink.** The `Logger` interface is narrow enough to back with an OTel exporter; the JSON record shape already mirrors OTLP's log record fields. Deferred until there's a backend to ship to.
- **Per-route log level overrides.** Currently global. A `route → level` map on the env could let `/api/ocr` log at debug while everything else stays at info — useful but premature.

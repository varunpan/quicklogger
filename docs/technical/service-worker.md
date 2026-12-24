# Service worker — internals

## Overview

The service worker (`src/service-worker/index.ts`) has four responsibilities:

1. Precache the app shell — including the prerendered `/offline` SPA shell — so
   the PWA launches instantly and an offline cold-start renders the real app
   (see [`offline-app-shell.md`](./offline-app-shell.md)).
2. Route runtime requests with a network-first policy for `/api/*` and
   a cache-first policy for everything else.
3. Replay the offline submission queue on demand, triggered by a
   `sync-queue` message from the layout.
4. Ship its own crashes off-device — global `error` and `unhandledrejection`
   listeners forward the failure to `/api/log` via `sendSwLog`, so a worker
   fault is visible in the server logs instead of dying silently on the phone.

There is no built-in BackgroundSync — see
[No BackgroundSync](#no-backgroundsync).

Registration happens in `src/routes/+layout.svelte`'s `onMount`:

```ts
navigator.serviceWorker.register('/service-worker.js', { type: 'module' });
```

## Shell cache contents

The cache name follows a per-build pattern:

```ts
const CACHE = `quicklogger-shell-${version}`;
```

where `version` comes from `$app/env` (the same module the page reads it
from). A new build cuts a new version, which is how the
activate handler knows what to prune.

On install, every entry in `toRootPaths(dropHiddenFiles([...immutable, ...assets, ...prerendered]))` (from `$app/manifest`) is added to the cache. `dropHiddenFiles` removes any path with a dot-prefixed segment: kit 3 lists dotfiles from `static/` (a stray `.DS_Store`), the server never serves them, and one 404 would reject `cache.addAll` and block the install:

- `immutable` — emitted JavaScript and CSS bundles for the app.
- `assets` — anything in `static/` (manifest, icons, etc.).
- `prerendered` — the `/offline` SPA shell HTML (the navigation fallback target).

The cache is opaque to the rest of the app — it's only consumed by the
fetch handler below.

## Vehicle image cache

Separate from the shell cache, fixed name, version baked into the constant:

```ts
const IMG_CACHE = 'quicklogger-vehicle-images-v1';
```

- Written exclusively by the `staleWhileRevalidate` helper for `GET /api/vehicle/image` responses (2xx only, gated on `res.ok` — 404 "no image" never enters the cache).
- Survives shell upgrades: the activate handler whitelists `IMG_CACHE` alongside the current shell `CACHE` so a new release doesn't wipe images.
- No size budget enforcement in this version — observed bytes are ~40 KB per vehicle and the fleet size is tiny. A future eviction policy is out of scope.

The cache name version suffix (`-v1`) is the rollback escape hatch: if the storage shape ever needs to change in a way that breaks consumers, bumping the suffix forces a clean rebuild on the next activation.

## API cache

Separate from the shell cache, fixed name, shared by two fetch branches:

```ts
const API_CACHE = 'quicklogger-api-cache-v1';
```

- Written by the `/api/vehicles` **and** `/api/server-info` fetch branches
  (both call the shared `networkFirst` policy in `src/lib/client/sw-cache.ts`),
  and only on a `res.ok` response.
- The vehicle list is fed by the layout's one-shot warming fetch
  (`src/lib/client/cache-warm.ts`, fired post-`serviceWorker.ready`): SSR'd
  full navigations serialize the vehicle list into the HTML and never issue a
  browser `GET /api/vehicles`, so without the warming request the SW would
  only see one on client-side re-navigation and the cache could stay cold
  indefinitely. Server-info doesn't need an equivalent warming fetch — the
  layout's boot-refresh (`+layout.svelte` `onMount`) always issues a real
  `GET /api/server-info`, SSR or not.
- Survives deploys: the `activate` handler whitelists `API_CACHE` alongside the
  current shell `CACHE` and `IMG_CACHE`. Unlike the per-version shell cache,
  these entries must outlive a deploy so an offline cold-start right after an
  update still has a vehicle to log against and the right instance units.
- Network-first: a fresh online load always refreshes the cached entry; the
  cached copy is served when the network is unreachable **or** the server
  answers non-ok (a 502 because LubeLogger is down is strictly worse than the
  last good response). With a cold cache, a non-ok response passes through
  unchanged and an offline fetch returns 504 — for `/api/vehicles` the loader
  treats that as "no vehicles"; for `/api/server-info` the client's
  `effectiveVolumeUnit`/`effectiveDistanceUnit`/`effectiveCurrencyCode`/
  `effectiveLocale` helpers degrade to their gal/mi/USD/en-US defaults (see
  [`instance-units.md`](./instance-units.md)).

## Install / activate lifecycle

### Install

```ts
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE)
      .then((c) =>
        precacheShell(c, SHELL, (err) =>
          sendSwLog('error', 'sw install failed', { message: err.message })
        )
      )
  );
  void self.skipWaiting();
});
```

- Opens the new versioned cache and adds every shell URL via
  `precacheShell` (`src/lib/client/sw-cache.ts`).
- **Precache failure aborts the install.** `precacheShell` logs the error
  to `/api/log` and then rethrows, so the `waitUntil` promise rejects and
  the new worker never activates — the previous worker (with its intact
  versioned cache) keeps serving. Swallowing the error here would let a
  flaky mid-install network produce a worker with a partial/empty shell,
  and the activate handler would then delete the previous version's
  complete cache (whole-app review #22).
- Calls `skipWaiting()` so the new worker activates immediately
  instead of waiting for all clients to close.

### Activate

```ts
self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((k) => k !== CACHE && k !== IMG_CACHE && k !== API_CACHE)
          .map((k) => caches.delete(k))
      );
      await self.clients.claim();
    })()
  );
});
```

- Lists every cache key, deletes any that isn't the current
  `quicklogger-shell-${version}`, the fixed `quicklogger-vehicle-images-v1`, or
  the fixed `quicklogger-api-cache-v1`. Old shell caches don't accumulate; the
  image and vehicle-list caches survive the upgrade.
- `clients.claim()` lets the new worker control already-open pages
  without a reload (paired with `skipWaiting`).
- **Pages reload when claimed by a NEW BUILD — not on every claim.** Because
  activate also prunes the previous versioned cache, a page still running the
  old build's JS would 404 on its next lazy-loaded old-hash chunk (504
  offline). The layout registers `registerControllerReload`
  (`src/lib/client/sw-update.ts`), which on `controllerchange`:
  1. Asks the new controller for its build version over a dedicated
     `MessageChannel` (`SW_VERSION_REQUEST` — answered by the message handler
     below) and only proceeds when it differs from the page's own build
     version (`version` from `$app/env`; both sides read
     `version.name` from the `sveltekit()` options; default is the build timestamp). A same-version claim is ignored — the page
     already matches the worker's shell.
  2. Caps at **one reload per page build per tab session** via a
     `sessionStorage` marker (`quicklogger:reloaded-for`). Unlike module
     state, the marker survives the reload it causes, so even a timed-out or
     misbehaving version query can cost at most one extra reload — never a
     loop.
  3. Logs every decision through the client logger (flushed by `sendBeacon`
     on `beforeunload`, so the evidence survives the reload).

  The first-ever claim (controller `null` → worker) deliberately does
  **not** reload — the page and worker came from the same deploy.

  **Why the version check + marker exist (whole-app review #39):** v0.2.7
  shipped a bare `controllerchange → location.reload()` with only an
  in-memory first-claim guard. WebKit fires `controllerchange` on a
  controlled load even when no new worker was installed, and the in-memory
  guard reset on each reload — the installed iPhone PWA reload-looped
  ~1×/sec (216 cycles in prod logs, with zero `/service-worker.js`
  fetches, proving no new worker existed). A bare `controllerchange` is
  therefore **not** a reliable "new deploy" signal; the reload decision has
  to be derived from the build versions and bounded by state that survives
  the reload. Known trade-off: if a spurious claim consumes the build's
  one-shot, a genuine deploy in the same tab session won't auto-reload —
  accepted because navigations are network-first, so the tab self-heals on
  its next full navigation or cold start.

## Fetch handler decision tree

```ts
self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  ...
});
```

Two early exits short-circuit the handler:

- **Non-GET requests** (POST/PUT/etc.) — the worker doesn't respond.
  The browser handles them normally. This is why `POST /api/fuelup`
  flows straight through to the network without SW involvement.
- **Cross-origin requests** — same: the worker doesn't respond.
  Examples include the upstream FX provider URLs (when invoked
  client-side — currently they aren't, but the guard is defensive).

For same-origin GETs the handler branches by pathname:

### `/api/vehicle/image` — stale-while-revalidate

```ts
if (url.pathname === '/api/vehicle/image') {
  event.respondWith(staleWhileRevalidate(event));
  return;
}
```

Vehicle images are fetched once per vehicle per device and then near-immutable in normal use, so SWR is the right strategy: serve the cached copy synchronously, kick off a background refresh, and store the new bytes when (if) they arrive. Only 2xx responses are cached — a 404 "no image" is never persisted so a vehicle that gets a photo added in LubeLogger picks it up on the next render (after the server-side vehicles-cache 5-min TTL).

Implementation:

```ts
async function staleWhileRevalidate(event: FetchEvent): Promise<Response> {
  const req = event.request;
  const cache = await caches.open(IMG_CACHE);
  const cached = await cache.match(req);
  const networkFetch = fetch(req)
    .then(async (res) => {
      if (res.ok) await cache.put(req, res.clone());
      return res;
    })
    .catch(() => undefined);
  if (cached) {
    event.waitUntil(networkFetch); // background refresh; SW kept alive until the write lands
    return cached;
  }
  return (await networkFetch) ?? new Response(null, { status: 504 });
}
```

The background refresh is handed to `event.waitUntil` rather than left
fire-and-forget: once `respondWith`'s promise settles, the browser may
terminate the worker (iOS does so aggressively), killing a detached fetch
or an un-awaited `cache.put` mid-write (whole-app review #23). `waitUntil`
extends the worker's lifetime until the refreshed bytes have actually
landed in the cache. The same applies to the `/api/vehicles` write below.

This branch is inserted _before_ the generic `/api/` branch so the image path doesn't fall through to network-first. The `cache-control: no-store` header on the server response is what keeps the browser's HTTP cache out of the picture — `IMG_CACHE` is the only persistence layer for these bytes.

### `/api/vehicles` — network-first with a survives-deploys cache

```ts
if (url.pathname === '/api/vehicles') {
  event.respondWith(
    (async () => {
      const cache = await caches.open(API_CACHE);
      return networkFirst(
        req,
        (r) => fetch(r),
        cache,
        (p) => event.waitUntil(p)
      );
    })()
  );
  return;
}
```

Placed before the generic `/api/` branch. `networkFirst`
(`src/lib/client/sw-cache.ts`) returns the live response and refreshes
`API_CACHE` on every 2xx; on a network failure it serves the cached copy, or a
bare 504 if the cache is cold. This is one of two data dependencies the
offline cold-start form needs (see `/api/server-info` below). The cache write
goes through `event.waitUntil` (the fourth argument) so the worker isn't
terminated before the "last good response" actually persists — see the SWR
note above.

### `/api/server-info` — network-first, same policy and cache

```ts
if (url.pathname === '/api/server-info') {
  event.respondWith(
    (async () => {
      const cache = await caches.open(API_CACHE);
      return networkFirst(
        req,
        (r) => fetch(r),
        cache,
        (p) => event.waitUntil(p)
      );
    })()
  );
  return;
}
```

Also placed before the generic `/api/` branch, and also backed by `API_CACHE`
via the same `networkFirst` policy — this branch and `/api/vehicles` above
call the identical shared helper, just with different `Cache` handles opened
from the same fixed cache name. `effectiveVolumeUnit`/`effectiveDistanceUnit`/
`effectiveCurrencyCode`/`effectiveLocale` (`src/lib/client/format.ts`) read the
`quicklogger-server-info` `localStorage` cache, not this SW cache directly —
and the layout's boot refresh already left that `localStorage` value alone on
a failed fetch, so units/currency/locale already survived an offline reload
before this branch existed. What this branch fixes: without it, the boot
refresh's `/api/server-info` request fell through to the uncached generic
`/api/` branch below and failed on every offline load, so fields the layout
reads straight from the response (e.g. `appUpdateAvailable`) never refreshed
and `localStorage` was never rewarmed. See
[`instance-units.md`](./instance-units.md).

### `/api/*` — network-first

```ts
if (url.pathname.startsWith('/api/')) {
  event.respondWith(fetch(req).catch(() => new Response(null, { status: 504 })));
  return;
}
```

API calls are never served from cache (data freshness wins). On a
network error, the SW returns an empty `504` so the page can decide
how to fall back (the loader for the form page treats this as
"upstream unavailable" and consults the offline-prefill resolver).

### Navigations — network-first with the `/offline` shell fallback

```ts
if (req.mode === 'navigate') {
  event.respondWith(
    navigationFallback(
      req,
      (r) => fetch(r),
      (k) => caches.match(k)
    )
  );
  return;
}
```

Top-level navigations (`req.mode === 'navigate'`) are network-first so an online
cold-start gets the live SSR'd page. When the network is down, `navigationFallback`
(`src/lib/client/sw-cache.ts`) serves the precached `/offline` shell, which boots
the client router at the requested URL. This branch sits after the `/api/`
branches (a navigation pathname is never `/api/…`) and before the generic
cache-first branch (assets must keep being served from the shell cache). See
[`offline-app-shell.md`](./offline-app-shell.md).

### Everything else — cache-first

```ts
event.respondWith(
  (async () => {
    const cached = await caches.match(req);
    if (cached) return cached;
    try {
      return await fetch(req);
    } catch {
      return new Response('offline', { status: 504 });
    }
  })()
);
```

- `caches.match(req)` against any cache (the shell cache covers
  precached entries).
- Network fetch on miss.
- On network failure, return a `504` with body `'offline'` — control only
  reaches the catch when `cached` was `undefined` (a cache hit returned
  earlier), so the 504 is what the user gets when both cache and network
  fail.

There is no runtime caching of fetched-but-not-precached assets —
the cache is fixed by what install put in it.

## Queue replay

The replay glue is a `message` handler (which also answers the
`registerControllerReload` version query — see the activate section above):

```ts
self.addEventListener('message', (event) => {
  const data = event.data as { type?: string; historyKeepPerVehicle?: number } | undefined;
  if (data?.type === 'sync-queue')
    event.waitUntil(syncQueue(undefined, data.historyKeepPerVehicle));
  if (data?.type === SW_VERSION_REQUEST) event.ports[0]?.postMessage({ version });
});
```

`historyKeepPerVehicle` (the synced-history prune bound, default 200) rides
in on the message because this worker has no `localStorage` to read the
preference from — see
[`offline-queue.md` § Pruning](./offline-queue.md#pruning).

`syncQueue()` lives in `src/lib/client/sync-queue.ts` (extracted from the
worker so it's unit-testable); the worker just imports and invokes it. It
opens both IndexedDB queues, walks every `'queued'` row oldest first, and
POSTs each one to `/api/fuelup` or `/api/odometer` until the per-entry
attempt cap (`5`) is hit; a row left queued holds back its vehicle's later
rows until the next run
([per-vehicle hold](./offline-queue.md#per-vehicle-hold)). A module-level
in-flight guard makes a second concurrent call a no-op, so the back-to-back
`focus` + `visibilitychange` triggers below can't drain the queue twice at
once.

The trigger wiring lives in `registerSyncTriggers()`
(`src/lib/client/sync-trigger.ts`), called from `src/routes/+layout.svelte`'s
`onMount` (extracted from the layout so the wiring is unit-testable):

- A `trigger` function calls
  `navigator.serviceWorker.controller?.postMessage({ type: 'sync-queue', historyKeepPerVehicle })`,
  reading the retention preference fresh from `loadPrefs()` on every trigger
  so a Settings change applies without a reload.
- It runs once after `navigator.serviceWorker.ready` resolves — gated on
  `ready` so the initial drain isn't a no-op against a still-`null` controller.
- It re-runs on every `window` `focus` event.
- It re-runs on every `window` `online` event — connectivity returning while
  the tab stays foregrounded, with no focus/visibility transition to ride on.
- It also re-runs on `document` `visibilitychange` when the page
  becomes visible — belt-and-suspenders for desktop / Android
  multi-window where a tab can become visible without firing focus.
- The returned cleanup function removes every listener on unmount.

The same module's `requestSync()` posts the identical message on demand (a
no-op without a controller); `/odometer` calls it after queueing a reading
behind entries still waiting to sync.

For the full per-entry state machine, response-code branching, and
attempt-cap semantics, see
[`docs/technical/offline-queue.md`](./offline-queue.md#replay-path).
This doc covers only the SW-side glue.

## No BackgroundSync

The service worker does **not** register for the BackgroundSync API:

- No `self.addEventListener('sync', ...)` listener.
- No `registration.sync.register('...')` call anywhere in the codebase
  (verified in `src/service-worker/index.ts`, `src/routes/+layout.svelte`, and
  `src/lib/client/sync-trigger.ts`).

Why: iOS doesn't fire BackgroundSync events reliably. The
focus / visibility / online + `ready` trigger set is the drain path. A
reconnect flushes the queue on its own via the `online` event; otherwise the
user brings the app back to the foreground and `focus` / `visibilitychange`
flush it. That's the realistic UX on iOS Safari.

Implication: a queued entry will not sync in the background while the
tab is hidden. It syncs when the user comes back.

## `/api/ocr` pass-through (v0.2.0+)

The OCR endpoint is intentionally **not cached and not queued for replay**:

- POST requests are already excluded by the SW's `req.method !== 'GET'`
  guard — image POSTs go straight to the network with no SW involvement.
- GET probes (`getOcrStatus`) fall through the generic network-first `/api/`
  branch, which on a fetch failure resolves with a synthetic `504` `Response`
  rather than rejecting. `getOcrStatus` (`api.ts:118-122`) checks `res.ok`
  itself and returns `{ enabled: false }` directly for any non-2xx, including
  that 504 — hiding the camera affordances. The page loader's own `.catch()`
  around `getOcrStatus` never fires for this path; it's belt-and-suspenders
  for other failure modes. No retry, no cached status.
- Image blobs are deliberately **not** stored in IndexedDB for offline
  replay. Reasons: (a) ~300 KB per image bloats IDB fast; (b) by the
  time network returns, the user has typically typed values manually;
  (c) an OCR result arriving minutes later out-of-context is worse UX
  than no OCR at all.

No code change required in `src/service-worker/index.ts` — the existing
network-first `/api/` branch is already correct for OCR's needs.

## Cross-references

- [`docs/technical/offline-queue.md`](./offline-queue.md) — full
  queue replay loop, state machine, schema.
- [`docs/user/offline-queue.md`](../user/offline-queue.md) — user
  view of the offline experience.
- [`docs/technical/idb-and-api.md`](./idb-and-api.md) — combined
  IDB + HTTP API reference.

# Odometer entry page — internals

The `/odometer` route logs an **odometer-only** record (no fuel) to LubeLogger,
crediting the vehicle's **Equipped** items — e.g. an off-road trailer or a
roof tent that should accrue its own distance. Each item has an **Equip** /
**Unequip** button that logs the reading and flips the item's Equipped flag in
LubeLogger, so equipment goes on and off without LubeLogger's UI. Works offline through the same queue-and-replay flow as fill-ups. Requested in #97. User-facing tour:
[`docs/user/app-pages.md`](../user/app-pages.md) § _Log Odometer_. The HTTP
endpoints and the `Equipment` type live in [`idb-and-api.md`](./idb-and-api.md).

## How LubeLogger Equipment works

Equipment records belong to a vehicle (`GET /api/vehicle/equipmentrecords`).
Each odometer record carries a list of equipment ids; LubeLogger credits the
record's distance (`odometer − initialOdometer`) to every listed equipment item
and reports the running total as `distanceTraveled`. Fuel records carry no
equipment, which is why this needs its own odometer entry rather than a field
on the fuel form.

quicklogger leaves `initialOdometer` blank. LubeLogger then fills it from the
vehicle's latest odometer record, exactly as its own UI does, so the distance
math stays upstream.

## Files touched

- `src/lib/server/lubelogger.ts` — `EquipmentRecordRaw` / `Equipment` types, `normalizeEquipment()`, and `LubeLoggerClient.listEquipment` / `setEquipmentEquipped` / `listOdometerRecords` / `addOdometerRecord` (with optional `files` for the photo), sharing one `expectSuccess` check.
- `src/routes/api/vehicle/equipment/+server.ts` — `GET /api/vehicle/equipment?vehicleId=N` (a thin `parseVehicleId` + `withLubeLogger` delegation, same as `reminders` / `info`) (the Equipped flag is set through `POST /api/odometer`'s `setEquipped`).
- `src/routes/api/odometer/+server.ts` — `POST /api/odometer`; takes JSON, or multipart (`payload` JSON part + optional `odometerImage`) when a photo rides along; validates (`_validate`, underscore-exported for tests), uploads the photo (`uploadPhotos`, shared with `/api/fuelup` in `$lib/server/photo-upload.ts`) and forwards to `addOdometerRecord`.
- `src/lib/shared/types.ts` — `OdometerSubmissionInput`.
- `src/lib/client/api.ts` — `listEquipment` and `submitOdometer` wrappers.
- `src/lib/client/equipment-state.ts` — `applyPendingEquipment`: shows queued Equip / Unequip rows as already applied (`pending`).
- `src/lib/client/sync-trigger.ts` — `requestSync()`: asks the service worker to drain now, after a reading queued behind earlier entries.
- `src/routes/odometer/+page.ts` — loader: resolve vehicle → `listEquipment` + `getVehicleInfo` + `loadOcrAvailability` in parallel → `{ vehicle, equipment, lastOdometer, error, ocrEnabled, ocrModes, ocrChainTimeoutMs }`.
- `src/routes/odometer/+page.svelte` — the form, including the odometer photo chip (§ [Photo OCR](#photo-ocr-v040)).
- `src/lib/client/odometer-photo.ts` — `queuedText` / `loggedToast`: the queued and logged toast copy, with and without a photo.
- `src/routes/+layout.svelte` — `Log Odometer` drawer nav item (between Log Fuel and History).
- `src/routes/vehicles/+page.svelte` — `odometer` entry in the picker `RETURN_TO` allowlist.

## Data model

`Equipment` (`src/lib/server/lubelogger.ts`) is normalized server-side from
LubeLogger's all-string export model (`id: "7"`, `isEquipped: "True"`,
`distanceTraveled: "1240"`) to `{ id: number, description, isEquipped: boolean,
distanceTraveled: number }`. Notes, tags, files and extra fields aren't
modelled.

Persistence:

- **IndexedDB database `quicklogger-odometer`** (version 1, store
  `pendingOdometer`) — a separate database, not a second store in
  `quicklogger`, so the fuel database never needs a version bump. A bump
  would wait on every v1 connection already open (an old-build tab, the
  outgoing SW), and those never close, so it could hang both queues.
  `OdometerQueueEntry` has the same shape and status machine as `QueueEntry`,
  minus `converted`, plus a display-only `equipmentNames` snapshot so
  `/history` can label the row offline. Both queues share one implementation
  (`RecordQueue` in `idb.ts`). See [`offline-queue.md`](./offline-queue.md).
- **localStorage `quicklogger.odometerSnapshot.<vehicleId>`**
  (`src/lib/client/odometer-snapshot.ts`) — `{ equipment?, equipmentSavedAt?, lastOdometer?, lastOdometerSavedAt? }`,
  a mirror of LubeLogger's last answer: every successful load overwrites it,
  and nothing the user types is written to it. Read only for whatever
  couldn't be fetched. `equipment` is absent until the list has loaded once,
  which is how the page tells "never loaded" from "no equipment". The two
  `…SavedAt` stamps record when each half was saved, so offline the page can
  tell which of this device's synced rows the snapshot already reflects.
- No service-worker cache: `/api/vehicle/equipment` and `/api/odometer` fall
  through the SW's generic network-only `/api/` branch.

## Lifecycle / control flow

1. Reached from the drawer (`Log Odometer`) or via the picker round-trip (`/vehicles?from=odometer`).
2. Loader resolves the active vehicle with the shared `resolveSelectedVehicle()` (`URL ?vehicleId= → prefs.lastVehicleId → vehicles[0]`), then fetches equipment and vehicle info in parallel.
3. The odometer field prefills from `VehicleInfo.lastReportedOdometer` (LubeLogger's max mileage across all record types; the snapshot's copy when offline), raised to the highest local reading for the vehicle (odometer or fuel) — like `resolveOfflineLastFillup` does for fuel. `'queued'` rows always count; `'synced'` rows count only when LubeLogger couldn't be reached (online, LubeLogger's figure is authoritative, so a correction made there wins), and then only if they synced (`syncedAt`, else `enqueuedAt`) after the snapshot's `lastOdometerSavedAt` — older ones are already in that figure, or were corrected in LubeLogger since, so a typo fixed there doesn't come back offline (a snapshot without the stamp counts every synced row); `'failed'` rows never count, so a mistyped reading LubeLogger refused can't steer the prefill. Greyed with a `prefilled` badge, as on Log Fuel ([`odometer-prefill.md`](./odometer-prefill.md)); the `+N mi since last reading` line appears once edited.
4. **Log odometer** credits every item LubeLogger marks Equipped (`equipmentIds` = the equipped ids) — the same rule LubeLogger applies to the odometer records it auto-inserts for fill-ups, so readings and fill-ups agree. There are no per-reading ticks. If the list has never loaded on this device (offline, fresh install), the page says so and the reading carries `includeEquipped: true`: the server attaches whatever is Equipped when it writes the record.
   **Equip / Unequip** (one button per item): logs the odometer entered above, crediting what is Equipped _before_ the change (Equip: the item isn't on yet, so the miles it didn't travel are closed out; Unequip: it is, so it gets the miles up to now), with a default note "Equipped …" / "Unequipped …", and carries `setEquipped` so the server flips the flag after writing the reading — **one request, and one queued row offline**, so the pair always lands together and in the order tapped. Lands like a plain reading: `/maintenance` on success, `/history` when queued. Queued Equip / Unequip rows are shown as already applied with a "waiting to sync" tag (`applyPendingEquipment` in the loader), so later offline readings count toward the item, matching what LubeLogger will hold after the in-order replay. When the list comes from the offline snapshot, this device's Equip / Unequip that _synced_ after the snapshot's `equipmentSavedAt` are applied too — otherwise an offline Equip that synced before any online reload would show as not Equipped and offer Equip instead of Unequip (found in phone testing). The test is the row's `syncedAt` (stamped by `markSynced`; rows from before that field fall back to `enqueuedAt`), not when it was tapped: a tap still queued when the snapshot was saved isn't in that list either, however early it was made. The server checks the item is on the vehicle (the pre-check's equipment list) and refuses with a 404 before writing anything if it isn't. If the flag fails after the reading landed, a 5xx is a 502: the row stays queued and its replay's dedupe skips the reading and retries just the flag. A LubeLogger 4xx there is a 200 carrying `equipmentError` instead — the reading _is_ logged, so it must not read as rejected: the page shows an amber "Logged …, but Equipped wasn't changed: …" toast instead of the green one and records the reading as synced, and a replayed row is marked synced. The same rule applies to the flag a deduped replay finishes.
5. When SvelteKit reuses the page for a different vehicle (e.g. `/odometer?vehicleId=2` → drawer → `/odometer` for vehicle 1), an `$effect.pre` keyed on the vehicle id re-seeds the odometer, equipment ticks and notes; same-vehicle reloads never clobber typing.
6. A reading below the last known one shows the smart-check chip ("1 issue found … Submit anyway"), same as Log Fuel; submit is blocked until acknowledged.
7. **Earlier entries still waiting go first.** Before posting, `send()` checks both queues for this vehicle's `'queued'` rows (readings or fill-ups). If there are any, the reading (or Equip / Unequip) is not POSTed, even online: it is enqueued as `'queued'` behind them, the amber toast reads "Queued behind earlier entries — will sync in order", the page lands on `/history` as on any queued submit, and `requestSync()` asks the SW to drain straight away. A POST would land it ahead of them — and a waiting Equip / Unequip replaying afterwards would undo the Equipped change just made. `'failed'` rows and other vehicles' rows don't hold a reading back.
8. Submit → `POST /api/odometer` (with a `clientSubmissionId`) → the server reads the vehicle's odometer records, works out the trip start, and calls `addOdometerRecord` (JSON variant of `odometerrecords/add`). A submit carrying a photo is multipart (a `payload` JSON part + `odometerImage`); the server uploads the photo after the replay dedupe and the Equip / Unequip 404 check, right before the write, and passes it as `files` — a photo that won't attach never fails the reading, it just adds `photoWarning` to the 200 ([`attach-ocr-photo.md` § Odometer records](./attach-ocr-photo.md#odometer-records-log-odometer-v040)). On success: green toast naming the equipment, a `'synced'` row in `pendingOdometer` (History trail), `savePrefs({ lastVehicleId })`, then `/maintenance` — the same landing as a logged fill-up, so a reminder the new distance tipped into due shows straight away.
9. On a network error or 5xx: enqueue as `'queued'`, amber toast, land on `/history` (renders from IndexedDB, so the Queued badge is visible offline). A 4xx is a red "Submission rejected" toast and is not queued. The SW drains both queues in one `syncQueue` run, in the order entries were made (`enqueuedAt`), through one shared `replayEntry`. An entry left `'queued'` (5xx, network error, storage error) holds back its vehicle's later entries — fill-ups too — until the next run, so a stuck Equip / Unequip can't land after, and undo, the taps made after it; other vehicles keep draining ([`offline-queue.md` § Per-vehicle hold](./offline-queue.md#per-vehicle-hold)).

### Photo OCR (v0.4.0)

The same **Odometer photo** chip as Log Fuel, wired into this page. It's a
copy of the fuel form's odometer half, not a shared component (sharing one
would mean pulling it out of Log Fuel's form, where pump and odometer state
are interleaved), so the classes and copy match Log Fuel's; the one wording
change is "last fillup" → "last reading". OCR internals:
[`photo-ocr.md`](./photo-ocr.md); the server side of the attach:
[`attach-ocr-photo.md` § Odometer records](./attach-ocr-photo.md#odometer-records-log-odometer-v040).

**State** (all page state, nothing persisted):

| State                               | What it holds                                                                                           |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `odoModeEnabled` (derived)          | `data.ocrEnabled && data.ocrModes.includes('odometer')` — the chip and its file input render only then  |
| `pendingCapture`                    | The buffered pick shown in `OcrPreview` (crop / rotate / retake)                                        |
| `odoOcrPending`                     | A read is in flight: the chip shows a spinner and "Reading photo…" and is disabled                      |
| `odoSuggestion` / `odoWarning`      | The blue **Use / Discard** card, or the amber **Use anyway / Dismiss** card for a lower reading         |
| `attachOdometerBlob`                | The exact resized bytes sent to `/api/ocr`, kept for the attach                                         |
| `attachPhoto`                       | The **Attach photo to this record** toggle; defaults on, shown only while `attachOdometerBlob` is set   |
| `photoDateCue` / `photoDatePickSeq` | The `set from photo` / `no date in photo` cue under Date, and the last-pick-wins counter for EXIF reads |
| `photoReadSeq`                      | Bumped whenever the photo state is cleared, so a read still in flight then lands nowhere                |

**Lifecycle:**

1. The loader probes `/api/ocr` with `loadOcrAvailability(fetch)`, in parallel with the equipment and vehicle-info reads. The no-vehicle branch returns OCR off.
2. Tap the chip → the hidden `<input type="file" accept="image/*">` opens (any shown card is cleared first). A real pick drops the retained blob, buffers the file (`bufferPickedPhoto`; a degenerate pick or read error toasts "Couldn't read photo — try again"), opens `OcrPreview`, and reads the EXIF date from an independent copy (`exifFile`) — same rule and cue as Log Fuel's pump photo.
3. **Send for OCR** → `resizeForOcr` → the blob is retained _before_ `postOcr(blob, 'odometer', …, data.lastOdometer ?? undefined, undefined, data.ocrChainTimeoutMs)`, so a misread photo is still attachable. The hint is the page's own last odometer (LubeLogger's figure, raised to any newer local reading), not a last fill-up.
4. A reading below `data.lastOdometer` shows the amber card; anything else the blue one. A failed read shows `ocrErrorToast(err)`, the same toasts as Log Fuel.
5. **Use** fills the field with the rounded reading as an edit (`odometerEdited = true`), which unlocks **Log odometer** and **Equip / Unequip**. **Use anyway** does the same and also sets `lowerAcknowledged = true`.
6. `send()` takes the photo when `attachPhoto` is on and a blob is retained. With one, it posts `submitOdometerWithPhoto` (multipart); without, `submitOdometer` (JSON). Equip / Unequip go through `send()` too, so they carry the photo. `loggedToast` picks the toast: an Equipped refusal outranks a photo that wouldn't attach ("Logged — but the photo couldn't be attached.").

**Clearing rules.** `clearPhotoState()` closes any open preview, frees the
chip (`odoOcrPending = false`), drops the suggestion, the warning, the
retained blob and the date cue, sets the toggle back on, and bumps both
counters. It runs after a logged reading, after a successful queue (offline,
5xx, or queued behind earlier entries), and in the vehicle re-seed
`$effect.pre`, so one reading's photo can't attach to the next, or to another
vehicle. A read that is still in flight then (e.g. the drawer reuses the page
for another vehicle mid-read) is dropped when it returns, and its `finally`
leaves `odoOcrPending` alone, so the new vehicle's chip is usable straight
away and a read started there keeps its spinner. On a vehicle switch the
re-seed also puts a date the photo set (`photoDateCue === 'set'`) back to
today; a date the user typed stays, as before. A 4xx rejection keeps
everything, so a retry still attaches.

**Offline.** The chip stays enabled offline, as on Log Fuel; a read then fails
with the usual OCR error toast. The service worker leaves POSTs alone, so the
`/api/ocr` fetch just rejects and `ocrErrorToast` shows "OCR failed
(network)" (or "OCR took too long" if a flaky connection runs out the clock).
A reading that queues goes **text-only** — queued rows never carry image
bytes, and nothing in IndexedDB or the service worker changed. With a photo
staged, the toast says so: "Saved locally — photo not attached." or "Queued
behind earlier entries — photo not attached." (`queuedText`); without one, the
old texts are unchanged.

## Edge cases & invariants

| Scenario                                                                                          | Behaviour                                                                                                                                                                | Why                                                                                                                    |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| Prefilled value left untouched                                                                    | Submit disabled                                                                                                                                                          | It would log a 0-distance record                                                                                       |
| Vehicle has no equipment                                                                          | Hint pointing at LubeLogger's Equipment tab; odometer-only submit allowed                                                                                                | The page is still useful for a plain odometer reading                                                                  |
| Upstream 2xx with `success: false`                                                                | `"Access Denied"` → 403 (permanent); anything else → 502 (retried); reason logged                                                                                        | LubeLogger's permission filters answer 200 + `success: false`; validation / storage errors use real 400 / 500 statuses |
| Upstream 2xx with a non-JSON body                                                                 | 502 (retried), logged                                                                                                                                                    | e.g. an auth proxy's HTML page — never reported as logged                                                              |
| Upstream 4xx (e.g. unknown equipment id)                                                          | Passed through; red toast                                                                                                                                                | Same 4xx passthrough / 5xx → 502 mapping as `/api/fuelup`                                                              |
| Equip / Unequip on an item no longer on the vehicle                                               | 404 from the pre-check, before anything is written; red toast                                                                                                            | The pair never lands half done                                                                                         |
| LubeLogger refuses the Equipped change (4xx) after the reading was written                        | 200 with `equipmentError`; amber "…but Equipped wasn't changed" toast; a queued row is marked synced                                                                     | The reading is logged — reporting it rejected (or failing the row) would be wrong, and a retry can't succeed           |
| `vehicleInfo` / equipment fetch fails                                                             | Falls back to the localStorage snapshot; amber banner says readings will sync later; Equip / Unequip disabled                                                            | Readings still credit the cached Equipped items and the prefill still works in the field                               |
| Offline submit (network error / 5xx)                                                              | Queued, amber toast, lands on `/history`                                                                                                                                 | Same as Log Fuel                                                                                                       |
| Online submit while this vehicle has entries still queued                                         | Not POSTed: queued behind them ("Queued behind earlier entries"), lands on `/history`, SW asked to drain now                                                             | Keeps the vehicle's entries in tap order — a waiting Equip / Unequip can't undo a later one                            |
| Replay of a POST that already landed                                                              | A record at the same date + odometer has the same notes, and the records there carry every item it credits → `deduped: true`; History shows **Skipped**                  | Same replay dedupe contract as `/api/fuelup`; also matches when the write plan split the equipment                     |
| `includeEquipped` replay after the equipped set changed                                           | Matched on the explicitly sent items only                                                                                                                                | The equipped extras were resolved when the original was written                                                        |
| A record already at the same date + odometer (re-logged reading, fill-up auto-insert)             | Counts as before: the new record is a zero-length trip                                                                                                                   | Nothing credited twice; matches LubeLogger's recalculate order                                                         |
| Records / equipment pre-check returns 401 / 403 (revoked key, no access)                          | Passed through — "Submission rejected", a queued entry fails at once                                                                                                     | A retry can't succeed                                                                                                  |
| Pre-check fails any other way (5xx, network, a proxy's 404 / 408 / 429 while LubeLogger restarts) | 503 "retry later"; a queued entry stays queued                                                                                                                           | Temporary — passing it through failed queued readings for good; same as `/api/fuelup`'s replay pre-check               |
| Replay arrives while the original write is still in flight                                        | Shares the first request's result (60 s `clientSubmissionId` window)                                                                                                     | The record isn't upstream yet, so the dedupe alone can't see it                                                        |
| Equipment list never loaded (offline, fresh install)                                              | Amber note; reading carries `includeEquipped: true`                                                                                                                      | So a trailer marked equipped still gets the distance                                                                   |
| Reading lower than the last one                                                                   | Smart-check chip with **Submit anyway**                                                                                                                                  | Usually a typo; same as Log Fuel                                                                                       |
| Duplicate ids in `equipmentIds`                                                                   | De-duplicated server-side                                                                                                                                                | LubeLogger de-dupes too; keeps the payload clean                                                                       |
| Photo over `OCR_MAX_IMAGE_MB`, not an image, or its upload fails                                  | Reading written without it; 200 with `photoWarning`                                                                                                                      | Same record-first rule as Log Fuel — a photo never costs the reading                                                   |
| Photo on a deduped replay or a refused Equip / Unequip (404)                                      | Nothing uploaded                                                                                                                                                         | The upload runs after those checks, so no orphan document is left in LubeLogger                                        |
| Multipart with a missing / non-JSON / over-16 KiB `payload`                                       | 400, nothing uploaded or written                                                                                                                                         | Malformed input — rejected before anything reaches LubeLogger                                                          |
| Photo read below the last reading                                                                 | Amber OCR card; **Use anyway** fills it with no smart-check prompt                                                                                                       | Use anyway is the acknowledgement (see Non-obvious decisions)                                                          |
| Reading queues with a photo staged (offline, 5xx, queued behind)                                  | Queued text-only; "… — photo not attached." toast; photo state cleared                                                                                                   | Queued rows never carry image bytes, same as Log Fuel                                                                  |
| Vehicle changes on the reused page (or mid-read)                                                  | Preview, card, retained photo and date cue dropped (a photo-set date goes back to today); the chip is free at once and a read still in flight is ignored when it returns | One vehicle's photo must never attach to another's reading                                                             |
| 4xx rejection with a photo staged                                                                 | Photo state kept                                                                                                                                                         | A retry still attaches it                                                                                              |

## Non-obvious decisions

- **Equipped is the single source of truth; Equip / Unequip write it.** LubeLogger credits equipment on the odometer records it auto-inserts for fill-ups only via the Equipped flag, so per-reading ticks could disagree with fill-ups mid-trip (the trailer silently missing every leg before the last fuel stop). Making the page's readings follow the same flag, and letting the page set it, keeps both in step and means the user never needs LubeLogger's UI. Wording stays LubeLogger's ("Equip" / "Equipped") because the item may be a trailer, a roof tent, a rack or tires.
- **Reading and flag in one request.** Two calls (reading, then flag) couldn't be queued as a unit, so Equip / Unequip were online-only — useless at a trailhead. Carrying `setEquipped` on the reading makes the pair one idempotent, replayable row: the replay dedupe recognises a landed reading and just finishes the flag. Known limit: an Equipped change made in LubeLogger's own UI while the phone still has an unsynced Equip / Unequip is overwritten when the phone syncs (last write wins, in tap order).
- **Setting Equipped preserves the rest of the record.** LubeLogger's `equipmentrecords/update` replaces notes, tags, extra fields and files with whatever is sent, so `setEquipmentEquipped` reads the current record and sends it back with only `isEquipped` changed (and checks the item belongs to the vehicle).

- **Separate database, shared queue code.** `RecordQueue` holds list / attempts / dead-lettering / retention once for both queues, and `replayEntry` is the one replay state machine, so a fix to either reaches fuel and odometer alike.
- **Trip start sent explicitly.** Left blank, LubeLogger starts the trip at the vehicle's _highest_ odometer record regardless of date, so a trailer reading entered after a higher record (the auto-inserted record of a later fill-up, an out-of-order replay) gets a zero or negative distance. The server sends the odometer of the record just before ours in LubeLogger's own `recalculate` order (date, then odometer), capped at the reading itself.
- **A same-reading record counts as before.** A record already at the same date + odometer is either the same reading logged twice (e.g. once before Equip and again after) or a fill-up's auto-insert. Either way that leg is already covered, so the new record is zero-length — where LubeLogger's recalculate puts it. An earlier per-item rule credited the trip to items the existing record lacked; live testing showed it charging the trailer the truck's solo miles on a re-logged reading, so it was dropped. Trade-off: if the trailer was hitched but not marked Equipped when a fill-up auto-inserted a record, that leg isn't credited to the trailer — the same as in LubeLogger itself.
- **Replay dedupe asks "is everything this reading adds already there?"** — a same-reading record with our notes, and the same-reading records together carrying every item it credits. Date + odometer alone matched auto-inserted fill-up records and dropped real readings.
- **Same 60 s duplicate guard as fuel.** `IdempotencyWindow` (`$lib/server/idempotency.ts`) is shared with `/api/fuelup`.
- **"Log Odometer", not "Log Miles".** The label stays unit-neutral for km instances (#69); figures use `effectiveDistanceUnit()`.
- **"Use anyway" counts as the acknowledgement.** The amber OCR card already asks "lower than last reading — use it anyway?", so tapping **Use anyway** sets `lowerAcknowledged = true` and the smart-check chip doesn't ask a second time. On Log Fuel the two checks are separate (the OCR card, then smart-check A at submit); here they'd be the same question twice in a row. Typing in the field afterwards clears the acknowledgement as usual.
- **JSON variant of `odometerrecords/add`.** It binds `equipmentRecordId` (space-separated ids) the same as multipart, and it's the variant LubeLogger documents for nested fields. It binds `Files` too, so a photo rides in the same body (only sent when there is one).

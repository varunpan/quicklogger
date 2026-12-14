# Attach OCR photo to the record — internals

## Overview

When a user sends a pump and/or odometer photo to OCR during a session, quicklogger retains the
exact resized JPEG bytes it sent to `/api/ocr` and, by default, attaches them to the LubeLogger gas
record created on submit. A single checkbox-styled toggle (default on) appears once ≥1 OCR send has
happened this session and offers a one-tap, per-submit opt-out. Attach is **online-only** — an offline submit
queues the text-only fuelup and drops the bytes, telling the user. Introduced in v0.2.6 as an
adjacent feature on the existing OCR capture trigger (see `docs/technical/photo-ocr.md`). Since
v0.4.0 Log Odometer attaches its odometer photo to the odometer record the same way — see
[§ Odometer records](#odometer-records-log-odometer-v040).

## Files touched

- `src/routes/+page.svelte` — retained-blob slots (`attachPumpBlob`, `attachOdometerBlob`), the
  `attachPhotos` toggle, the conditional checkbox-styled toggle, the submit branch, and the
  warning/offline toasts.
- `src/lib/client/api.ts` — `submitFuelupWithPhotos()` builds the multipart body (scalars + image parts).
- `src/routes/api/fuelup/+server.ts` — parses `pumpImage`/`odometerImage` parts, builds the
  filenames, orchestrates upload→add, returns `photoWarning`.
- `src/lib/server/photo-upload.ts` — `uploadPhotos()`: the part gate (size + `sniffImageType`), the
  upload, and the record-first skip-and-warn, plus `PHOTO_WARNING`. Shared by `/api/fuelup` and
  `/api/odometer`, so a gate change lands in both.
- `src/lib/server/lubelogger.ts` — `uploadDocument()`, the `addGasRecord(files?)` JSON variant,
  `addOdometerRecord(files?)`, and the `UploadedFile` type.
- `src/routes/api/odometer/+server.ts` — Log Odometer's side (v0.4.0): the multipart `payload` +
  `odometerImage` parse, the upload via `uploadPhotos`, `photoWarning`. See
  [§ Odometer records](#odometer-records-log-odometer-v040).
- `src/lib/shared/types.ts` — `photoWarning?` on `FuelSubmissionResult`.

## Data model

- **Client (memory only):** two `Blob | null` slots and one `boolean`. Nothing is persisted — no new
  IndexedDB store/index/version, no `localStorage` key, no service-worker cache entry. The slots hold
  the same `Blob` returned by `resizeForOcr` that was POSTed to `/api/ocr`.
- **Wire (client → `/api/fuelup`):** `multipart/form-data` — the existing scalar fields plus optional
  `pumpImage` / `odometerImage` file parts. JSON / urlencoded submits carry no images.
- **Upstream:** `POST /api/documents/upload` (multipart field `documents`) → `UploadedFile`
  (`{ name, location, isPending }`); `POST /api/vehicle/gasrecords/add` JSON variant with a nested
  `files: UploadedFile[]` array. `location` is a server-assigned GUID path; `name` is display-only.
- **Filenames:** `pump-<odometer><unit>.jpg` / `odometer-<odometer><unit>.jpg`, where `<unit>` is
  the instance distance unit (`mi` or `km` — `distSuffix` in `fuelup/+server.ts`, from
  `env.lubeloggerDistanceUnit`), so a km instance uploads `pump-12345km.jpg`, not `…mi.jpg`.
  Odometer is taken from the validated form value (always finite `> 0`) and passes through
  unconverted. Before upload, `dedupeFilenames` (`fuelup/+server.ts`) walks the name list and
  rewrites any collision to `<base>-2<ext>`; the `pump-` / `odometer-` prefixes already differ, so
  per its own doc comment this never actually fires for the two photos in this feature — it's a
  belt-and-suspenders invariant guard, not an active dedup path.

## Lifecycle / control flow

1. User taps a capture pill → `openPumpCamera` / `openOdoCamera` opens the picker. The mode's
   retained blob is cleared in the onchange handler only once a file is actually picked — cancelling
   the picker leaves the retained photo (and the attach row) intact.
2. User picks a photo → `OcrPreview` → "Send for OCR" → `runOcr` resizes to a `Blob` and **retains it
   in the mode's slot before the OCR call** (so a misread still attaches).
3. The checkbox-styled toggle renders iff `attachPumpBlob || attachOdometerBlob`; label/sublabel reflect which
   photos are present. `attachPhotos` defaults to `true`.
4. On submit, `wantsAttach = attachPhotos && (≥1 blob)`:
   - `wantsAttach` → `submitFuelupWithPhotos` (multipart).
   - else → `submitFuelup` (JSON) — unchanged path.
5. Server (multipart, ≥1 image): an early Content-Length pre-guard first rejects (413) bodies over
   2 × `OCR_MAX_IMAGE_MB` + fixed form slack, before parsing buffers anything (mirrors `/api/ocr`;
   post-parse gates stay authoritative). Then `uploadPhotos` (`$lib/server/photo-upload.ts`) takes
   each present part: gate (size ≤ `OCR_MAX_IMAGE_MB`, `sniffImageType` ≠ null) → `uploadDocument`
   → collect `UploadedFile`. Then `addGasRecord(vehicleId, payload, files)` uses the JSON variant. A
   gate/upload/read failure skips that file and sets `photoWarning`; `addGasRecord` failing throws and
   surfaces as a normal 4xx/5xx.
6. Success: green toast, or amber "couldn't attach" toast when `photoWarning` is set.
7. Success reset clears both blobs and sets `attachPhotos = true`; the checkbox-styled toggle hides
   until the next OCR send.
8. Offline (network/5xx in submit `catch`): the text-only `input` is enqueued (no bytes in IDB); the
   toast reads "Saved locally — photo not attached." when attach was requested. A queued entry can
   never carry photos, so a successful enqueue runs the same blob reset as step 7 (both blobs clear,
   `attachPhotos` returns to `true`) — the attach row does not survive into the next entry. If the
   enqueue itself fails (IDB unavailable — private mode, quota), the fill-up was not saved at all and
   the blobs are left staged, since there is no queued entry for the online-only invariant to apply to.

## Edge cases & invariants

- **Set on send, not success** — a misread photo is still retained and attachable.
- **Latest send of a mode wins** — re-OCR/retake replaces that slot (cleared in
  `handlePumpCamera` / `handleOdoCamera` on a real pick — not when the picker merely opens —
  re-set in `runOcr`).
- **Record-first** — no photo failure (gate, upload, reading the part, partial) ever fails the fuelup; the record is
  created and `photoWarning` flags the shortfall. Both-fail → record via the flat-multipart path with
  no `files` key at all (`lubelogger.ts:278` gates the JSON `files` variant on a non-empty array), the
  same outcome as the no-photo case — see the "JSON add variant only when files exist" decision below.
- **`addGasRecord` failure after a successful upload** — the record genuinely isn't created → normal
  error surfaced; the uploaded temp file orphans (harmless ~22 KB GUID temp; `/api/cleanup?deepClean=true`
  is the operator sweep). Accepted.
- **No image bytes in IDB** — preserves the deliberate rule in `docs/technical/photo-ocr.md`
  (§ _No image queue-for-replay_). Online-only by design.
- **Visibility is derived from blob presence** — when no blobs remain (e.g. picking a fresh photo
  clears the slot until the next send), the checkbox-styled toggle hides and `attachPhotos` is
  irrelevant (no blobs to send). Reopening the picker and cancelling does _not_ clear the slot.
- **Wire-additive both directions** — an old JSON client hits the no-files branch (unchanged); a new
  multipart client hitting an old server has its image parts ignored (graceful degradation).
- **OCR disabled** — no capture affordance → no blobs → checkbox-styled toggle never shows → feature
  inert.

## Non-obvious decisions

- **Exact OCR bytes, not the original capture** — we attach the ~200 KB resized JPEG the server
  already saw, not the multi-MB original. Smaller, and it matches what OCR read.
- **JSON add variant only when files exist** — the proven flat-multipart `addGasRecord` path is left
  completely untouched for the common no-photo case; the JSON variant (which binds nested `files`) is
  used only when there's something to attach.
- **Single toggle, all-or-nothing** — one boolean attaches every retained blob; no per-photo control
  (YAGNI). Copy switches singular/plural from blob presence.
- **`photoWarning` is a string, not a code** — the page maps any truthy value to one fixed amber
  toast; the server string is for logs/diagnostics, not parsed by the client.
- **Part-level size/sniff gate on the server** — defensive only (these are OCR-resized JPEGs); guards
  against pushing garbage upstream while still honouring record-first by skipping rather than failing.
  One helper (`uploadPhotos`) for both routes, so the gate can't drift between fuel and odometer;
  each route passes a `label` so its log lines keep their own prefix (`fuelup photo …` /
  `odometer photo …`).

## Odometer records (Log Odometer, v0.4.0)

Log Odometer's OCR chip keeps its photo the same way, and `/api/odometer` attaches it to the
odometer record. This section is the server side; the page side lives in
[`odometer-entry.md`](./odometer-entry.md).

- **Wire.** Plain JSON (`OdometerSubmissionInput`) still works and carries no photo. A submit with a
  photo is `multipart/form-data` with two parts:
  - `payload` — a string holding that same JSON, at most 16 KiB. One JSON part instead of fuel's
    flat scalar fields, so the nested bits (`equipmentIds`, `setEquipped`) go through untouched
    and `_validate` sees exactly what the JSON path sees.
  - `odometerImage` — optional file part. A zero-byte part counts as no photo.

  A missing / non-JSON / oversized `payload` is a 400 (`missing payload` / `invalid payload JSON` /
  `payload too large`), and a body that won't parse as multipart is `invalid multipart body`.
  Nothing is uploaded in any of those cases.

- **Upstream.** The same `uploadPhotos` gate + upload as fuel, filename
  `odometer-<odometer><mi|km>.jpg` from `env.lubeloggerDistanceUnit`. Then
  `addOdometerRecord(vehicleId, payload, files)` puts `files` into the JSON body it already sends to
  `odometerrecords/add` — only when there's at least one. No flat/JSON split like `addGasRecord`:
  the odometer add was always the JSON variant, and it binds `Files` natively
  (`OdometerController.cs` in `hargata/lubelog` takes `[FromBody] OdometerRecordExportModel`, which
  has `Files`, same as gasrecords/add).
- **Upload runs late.** After the records / equipment pre-check, the replay dedupe and the
  Equip / Unequip "item not on this vehicle" 404 — right before the write. So a deduped replay or a
  refused Equip uploads nothing and leaves no orphan document in LubeLogger. An add that fails
  _after_ a successful upload still orphans the file, same accepted trade-off as fuel.
- **Never fatal.** Same record-first rule as fuel. Over `OCR_MAX_IMAGE_MB`, not sniffable as an
  image, the part can't be read, or the upload fails → logged at `warn` (`odometer photo skipped (failed part gate)` /
  `odometer photo upload failed`), the reading is written without `files`, and the 200 carries
  `photoWarning` (same `'one or more photos could not be attached'` string as fuel). The dedupe 200
  never has one, since it never uploads.
- **Content-Length cap.** Multipart: `OCR_MAX_IMAGE_MB` (one photo) + 16 KiB (the `payload` part) +
  64 KiB form slack; over that → 413 before parsing. If the env won't load, the multipart guard is
  skipped and the submit reports its own 500, as on fuel. JSON bodies keep their 16 KiB cap.

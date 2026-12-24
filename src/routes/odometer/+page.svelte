<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { browser } from '$app/env';
  import { goto } from '$app/navigation';
  import { submitOdometer, submitOdometerWithPhoto, postOcr, ApiError } from '#lib/client/api.ts';
  import { OdometerQueue, Queue } from '#lib/client/idb.ts';
  import { requestSync } from '#lib/client/sync-trigger.ts';
  import { genUuid } from '#lib/client/uuid.ts';
  import { savePrefs } from '#lib/client/prefs.ts';
  import Icon from '#lib/client/Icon.svelte';
  import type { OdometerSubmissionInput, OcrOdometerResult } from '#lib/shared/types.ts';
  import { formatOdometer, effectiveDistanceUnit } from '#lib/client/format.ts';
  import { localIsoDate } from '#lib/client/smart-checks.ts';
  import VehicleCard from '#lib/client/VehicleCard.svelte';
  import OcrPreview from '#lib/client/OcrPreview.svelte';
  import { ocrErrorToast } from '#lib/client/ocr-toast.ts';
  import { queuedText, loggedToast } from '#lib/client/odometer-photo.ts';
  import { resizeForOcr, type Rotation, type NormalizedRect } from '#lib/client/image.ts';
  import { bufferPickedPhoto, type BufferedPhoto } from '#lib/client/photo-buffer.ts';
  import { readPhotoDate, interpretPhotoDate, formatLocalDate } from '#lib/client/exif.ts';

  let { data } = $props();

  const DIST_UNIT = effectiveDistanceUnit();

  // Form state seeds from the loaded vehicle (same one-time `untrack` idiom as
  // Log Fuel) and is re-seeded whenever SvelteKit reuses this page for a
  // different vehicle — see the $effect.pre below. The odometer prefills with
  // LubeLogger's current mileage (or a higher reading still waiting to sync),
  // greyed with a "prefilled" badge until edited.
  let odometer = $state<number | ''>(untrack(() => data.lastOdometer ?? ''));
  let odometerEdited = $state(false);
  let isoDate = $state(localIsoDate());
  let notes = $state('');
  let submitting = $state(false);
  // Item whose Equip / Unequip is in flight (one at a time).
  let equipping = $state<number | null>(null);

  // A reading credits whatever is Equipped — the same rule LubeLogger applies
  // to the odometer records it auto-inserts for fill-ups. Putting an item on
  // or taking it off is the Equip / Unequip button, never a per-reading tick.
  const equipped = $derived(data.equipment.filter((e) => e.isEquipped));

  // Navigating /odometer?vehicleId=2 → /odometer (vehicle 1) reuses this
  // component with new `data`; without a re-seed the form would keep vehicle
  // 2's prefill and equipment ids and submit them for vehicle 1. Keyed on the
  // vehicle id only, so a same-vehicle reload never clobbers typing.
  let seededVehicleId: number | null = untrack(() => data.vehicle?.id ?? null);
  $effect.pre(() => {
    const vid = data.vehicle?.id ?? null;
    if (vid === seededVehicleId) return;
    seededVehicleId = vid;
    untrack(() => {
      odometer = data.lastOdometer ?? '';
      odometerEdited = false;
      lowerAcknowledged = false;
      notes = '';
      toast = null;
      // A date the photo set belongs to that photo; a typed one stays.
      if (photoDateCue === 'set') isoDate = localIsoDate();
      clearPhotoState();
    });
  });
  let toast = $state<{ kind: 'success' | 'queued' | 'warning' | 'error'; text: string } | null>(
    null
  );

  // --- Photo OCR (v0.4.0) — Log Fuel's odometer chip: same flow and copy ---
  const odoModeEnabled = $derived(data.ocrEnabled && data.ocrModes.includes('odometer'));
  let odoOcrPending = $state(false);
  let odoSuggestion = $state<OcrOdometerResult | null>(null);
  // Only a backwards reading warns before Use — almost always a misread digit.
  let odoWarning = $state<{ detected: number } | null>(null);
  let cameraInput: HTMLInputElement | undefined = $state();
  // The buffered pick, shown in the crop / rotate preview until sent.
  let pendingCapture = $state<File | null>(null);
  // The exact bytes sent to /api/ocr, kept in memory only, for the next Log /
  // Equip / Unequip to attach. Never queued: a reading that queues goes
  // text-only, as on Log Fuel.
  let attachOdometerBlob = $state<Blob | null>(null);
  let attachPhoto = $state(true);
  // Photo-date cue under Date; last pick wins between racing EXIF reads.
  let photoDateCue = $state<'set' | 'missing' | null>(null);
  let photoDatePickSeq = 0;
  // Bumped by clearPhotoState, so a read still in flight then lands nowhere.
  let photoReadSeq = 0;

  // Live connectivity for the offline banner + button label — same wiring as
  // the Log Fuel form.
  let online = $state(browser ? navigator.onLine : true);
  onMount(() => {
    const goOnline = () => (online = true);
    const goOffline = () => (online = false);
    window.addEventListener('online', goOnline);
    window.addEventListener('offline', goOffline);
    return () => {
      window.removeEventListener('online', goOnline);
      window.removeEventListener('offline', goOffline);
    };
  });

  const delta = $derived(
    odometerEdited && typeof odometer === 'number' && data.lastOdometer
      ? odometer - data.lastOdometer
      : null
  );
  // Smart-check parity with Log Fuel: a reading below the last known one is
  // usually a typo, so it needs an explicit "Submit anyway". Cleared on edit.
  let lowerAcknowledged = $state(false);
  const lowerThanLast = $derived(delta !== null && delta < 0 && !lowerAcknowledged);

  // An untouched prefill would log 0 miles, so the user must enter a reading.
  const readingReady = $derived(
    odometerEdited &&
      !lowerThanLast &&
      typeof odometer === 'number' &&
      Number.isInteger(odometer) &&
      odometer >= 0 &&
      isoDate !== ''
  );

  const canSubmit = $derived(
    !submitting &&
      equipping === null &&
      odometerEdited &&
      !lowerThanLast &&
      data.vehicle !== null &&
      typeof odometer === 'number' &&
      Number.isInteger(odometer) &&
      odometer >= 0 &&
      isoDate !== ''
  );
  const canChangeEquipment = $derived(!submitting && equipping === null);
  // Disabled Equip / Unequip render grey (like a disabled Log odometer), not
  // faded blue, so it's obvious they need a reading first.
  const canEquip = $derived(canChangeEquipment && readingReady);

  /**
   * Drop the photo, its preview, its card and its date cue, and free the chip:
   * after a reading is logged or queued, and on a vehicle switch, so it can't
   * attach to the next reading or another vehicle. Not after a 4xx — a retry
   * should still attach it.
   */
  function clearPhotoState() {
    pendingCapture = null;
    odoOcrPending = false;
    odoSuggestion = null;
    odoWarning = null;
    attachOdometerBlob = null;
    attachPhoto = true;
    photoDateCue = null;
    photoDatePickSeq++; // invalidate any in-flight readPhotoDate
    photoReadSeq++; // and any in-flight OCR read
  }

  // The retained blob is NOT cleared here: cancelling the picker fires no
  // change event (or one with no file), and a reopen → cancel must keep a
  // good photo. handleCamera clears it once a file is actually picked.
  function openCamera() {
    odoSuggestion = null;
    odoWarning = null;
    cameraInput?.click();
  }

  async function handleCamera(ev: Event) {
    const input = ev.target as HTMLInputElement;
    const picked = input.files?.[0];
    input.value = '';
    if (!picked) return;
    attachOdometerBlob = null; // a fresh pick supersedes the retained bytes
    let buf: BufferedPhoto | null;
    try {
      buf = await bufferPickedPhoto(picked);
    } catch {
      buf = null;
    }
    if (!buf) {
      toast = { kind: 'error', text: "Couldn't read photo — try again" };
      return;
    }
    pendingCapture = buf.ocrFile;
    // EXIF runs on its own copy so it never touches the OCR File's bytes
    // (sharing one broke the OCR upload in Safari — see photo-buffer.ts).
    void prefillDateFromPhoto(buf.exifFile);
  }

  // Same rule and cue as Log Fuel's pump photo. Any error reads as 'missing'
  // and never affects the OCR read running alongside.
  async function prefillDateFromPhoto(file: File) {
    const seq = ++photoDatePickSeq;
    try {
      const photoDate = await readPhotoDate(file);
      if (seq !== photoDatePickSeq) return; // a newer pick won
      const result = interpretPhotoDate(photoDate, formatLocalDate(new Date()));
      if (result.newIsoDate !== undefined) isoDate = result.newIsoDate;
      photoDateCue = result.cue;
    } catch {
      if (seq !== photoDatePickSeq) return;
      photoDateCue = 'missing';
    }
  }

  async function runOcr(file: File, rotation: Rotation, crop: NormalizedRect | null) {
    const seq = photoReadSeq;
    odoOcrPending = true;
    toast = null;
    try {
      const blob = await resizeForOcr(file, { rotation, crop });
      if (seq !== photoReadSeq) return;
      // Kept on send, not on success: a misread photo is still worth
      // attaching. The latest send replaces it.
      attachOdometerBlob = blob;
      // The last reading anchors small vision models that drop a leading
      // digit (see photo-ocr.md).
      const result = await postOcr(
        blob,
        'odometer',
        rotation,
        crop,
        data.lastOdometer ?? undefined,
        undefined,
        data.ocrChainTimeoutMs
      );
      if (seq !== photoReadSeq || result.mode !== 'odometer') return;
      if (data.lastOdometer !== null && result.odometer < data.lastOdometer) {
        odoSuggestion = null;
        odoWarning = { detected: result.odometer };
      } else {
        odoSuggestion = result;
        odoWarning = null;
      }
    } catch (err) {
      if (seq === photoReadSeq) toast = ocrErrorToast(err);
    } finally {
      // An abandoned read leaves the chip alone — it may be a newer read's.
      if (seq === photoReadSeq) odoOcrPending = false;
    }
  }

  function previewSubmit({ rotation, crop }: { rotation: Rotation; crop: NormalizedRect | null }) {
    if (!pendingCapture) return;
    const file = pendingCapture;
    pendingCapture = null;
    void runOcr(file, rotation, crop);
  }

  function previewCancel() {
    pendingCapture = null;
  }

  function previewRetake() {
    pendingCapture = null;
    // A synchronous .click() from inside the modal-unmount frame is dropped
    // silently on iOS Safari; defer it until the modal is gone.
    queueMicrotask(() => cameraInput?.click());
  }

  function applyOcr() {
    if (!odoSuggestion) return;
    odometer = Math.round(odoSuggestion.odometer);
    odometerEdited = true;
    lowerAcknowledged = false;
    odoSuggestion = null;
  }

  function discardOcr() {
    odoSuggestion = null;
  }

  // "Use anyway" is the acknowledgement: the card already asked about the
  // lower reading, so the smart-check chip doesn't ask a second time.
  function useWarning() {
    if (!odoWarning) return;
    odometer = Math.round(odoWarning.detected);
    odometerEdited = true;
    lowerAcknowledged = true;
    odoWarning = null;
  }

  function dismissWarning() {
    odoWarning = null;
  }

  /** Remember a logged reading on this device (History), like Log Fuel. */
  async function recordSynced(input: OdometerSubmissionInput, names: string[]) {
    try {
      const oq = await OdometerQueue.open();
      try {
        await oq.enqueue(input, 'synced', names);
      } finally {
        oq.close();
      }
    } catch {
      // IDB unavailable (private mode, quota); ignore.
    }
  }

  /** Does this vehicle have entries (readings or fill-ups) still waiting to
   *  sync? False when IndexedDB is unavailable — nothing can be queued then. */
  async function hasQueuedEntries(vehicleId: number): Promise<boolean> {
    const waiting = (rows: { input: { vehicleId: number }; status: string }[]) =>
      rows.some((e) => e.status === 'queued' && e.input.vehicleId === vehicleId);
    try {
      const oq = await OdometerQueue.open();
      try {
        if (waiting(await oq.list())) return true;
      } finally {
        oq.close();
      }
      const q = await Queue.open();
      try {
        return waiting(await q.list());
      } finally {
        q.close();
      }
    } catch {
      return false;
    }
  }

  /**
   * Queue the reading for the service worker to replay, then reset and land
   * on /history (renders from IndexedDB, so the Queued badge is visible
   * offline) — same flow as the fuel form. An Equip / Unequip queues as ONE
   * row (reading + Equipped change), so both land together and in the order
   * tapped; the page shows it as pending.
   */
  async function queueLocally(input: OdometerSubmissionInput, names: string[], text: string) {
    try {
      const oq = await OdometerQueue.open();
      try {
        await oq.enqueue(input, 'queued', names);
      } finally {
        oq.close();
      }
      toast = { kind: 'queued', text };
      notes = '';
      odometerEdited = false;
      // The queued row is text-only; don't let the photo carry over.
      clearPhotoState();
      // eslint-disable-next-line svelte/no-navigation-without-resolve
      void goto(`/history?vehicleId=${input.vehicleId}`).catch(() => {});
    } catch {
      toast = {
        kind: 'error',
        text: "Couldn't save — device storage unavailable. This reading was NOT saved."
      };
    }
  }

  /**
   * Send one reading — a plain Log, or an Equip / Unequip — and land like a
   * logged fill-up: /maintenance when it reached LubeLogger; queued for the SW
   * to replay and /history (Queued badge, works offline) on a network error
   * or 5xx — or straight away, with no POST, while earlier entries for the
   * vehicle are still waiting; a "Submission rejected" toast on a 4xx.
   * Carries the OCR photo (multipart) when one is retained and Attach is on;
   * a queued reading goes without it, and its toast says so.
   */
  async function send(input: OdometerSubmissionInput, names: string[], okText: string) {
    const vehicleId = input.vehicleId;
    const photo = attachPhoto ? attachOdometerBlob : null;
    toast = null;
    // Earlier entries for this vehicle still waiting to sync go first. A POST
    // now would land this reading ahead of them — and a waiting Equip /
    // Unequip replaying afterwards would undo the Equipped change made here.
    // Queue behind them instead (the SW replays a vehicle's entries in
    // order) and ask the SW to drain straight away.
    if (await hasQueuedEntries(vehicleId)) {
      await queueLocally(input, names, queuedText('behind', photo !== null));
      requestSync();
      return;
    }
    try {
      const result = photo
        ? await submitOdometerWithPhoto(input, photo)
        : await submitOdometer(input);
      // Equip / Unequip whose reading was logged but whose Equipped change
      // LubeLogger refused: still a logged reading (History records it as
      // synced), but say the flag didn't change. Likewise a photo that
      // wouldn't attach.
      toast = loggedToast(result, okText, `${formatOdometer(String(input.odometer))} ${DIST_UNIT}`);
      savePrefs({ lastVehicleId: vehicleId });
      // Local history trail for /history, like the fuel form's synced row.
      await recordSynced(input, names);
      notes = '';
      odometerEdited = false;
      clearPhotoState();
      // Same landing as a logged fill-up: /maintenance, so any reminder the
      // new distance just tipped into due shows.
      // eslint-disable-next-line svelte/no-navigation-without-resolve
      void goto(`/maintenance?vehicleId=${vehicleId}`).catch(() => {});
    } catch (err) {
      const status = err instanceof ApiError ? err.status : undefined;
      if (status && status >= 400 && status < 500) {
        toast = { kind: 'error', text: `Submission rejected: ${(err as Error).message}` };
        return;
      }
      // Network error / 5xx: queue it for the service worker to replay.
      await queueLocally(input, names, queuedText('saved', photo !== null));
    }
  }

  /**
   * Equip (put the item on) or Unequip (take it off) — one tap, no LubeLogger.
   * Logs the odometer entered above crediting what is Equipped BEFORE the
   * change (Equip: the item isn't on yet, so miles it didn't travel are
   * closed out; Unequip: it is, so it gets the miles up to now), and sets the
   * item's Equipped flag in the same request. Works offline: the pair queues
   * as one row and replays in order with fill-ups.
   */
  async function changeEquipment(item: (typeof data.equipment)[number]) {
    if (!data.vehicle || !canChangeEquipment || !readingReady) return;
    const putOn = !item.isEquipped;
    const action = putOn ? 'Equipped' : 'Unequipped';
    const input: OdometerSubmissionInput = {
      vehicleId: data.vehicle.id,
      date: isoDate,
      odometer: odometer as number,
      notes: notes.trim() || `${action} ${item.description}`,
      equipmentIds: equipped.map((e) => e.id),
      setEquipped: { equipmentId: item.id, equipped: putOn },
      clientSubmissionId: genUuid()
    };
    equipping = item.id;
    try {
      await send(
        input,
        equipped.map((e) => e.description),
        `${action} ${item.description} at ${formatOdometer(String(input.odometer))} ${DIST_UNIT}`
      );
    } finally {
      equipping = null;
    }
  }

  async function submit() {
    if (!canSubmit || !data.vehicle) return;
    const names = equipped.map((e) => e.description);
    const input: OdometerSubmissionInput = {
      vehicleId: data.vehicle.id,
      date: isoDate,
      odometer: odometer as number,
      notes: notes.trim() || undefined,
      equipmentIds: equipped.map((e) => e.id),
      // Equipment list never loaded on this device: let the server attach
      // whatever LubeLogger marks equipped when this reading is written.
      ...(data.equipmentKnown ? {} : { includeEquipped: true }),
      clientSubmissionId: genUuid()
    };
    submitting = true;
    try {
      await send(
        input,
        names,
        `Logged ${formatOdometer(String(input.odometer))} ${DIST_UNIT}${
          names.length ? ` with ${names.join(', ')}` : ''
        }`
      );
    } finally {
      submitting = false;
    }
  }
</script>

<div class="mb-4">
  <h1 class="text-xl font-bold text-zinc-100">Log odometer</h1>
  <p class="text-xs text-zinc-500 mt-1">Odometer entry only — no fuel.</p>
</div>

{#if data.error === 'no-vehicle'}
  <div class="rounded-xl px-3 py-2 text-sm text-rose-300 bg-rose-500/15 border border-rose-500/30">
    Pick a vehicle first.
  </div>
  <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
  <a href="/vehicles?from=odometer" class="block text-sm text-blue-400 mt-6">→ Pick vehicle</a>
{:else}
  {#if data.vehicle}
    <VehicleCard vehicle={data.vehicle} href="/vehicles?from=odometer" />
  {/if}

  {#if !online}
    <div
      role="status"
      data-testid="offline-banner"
      class="rounded-xl bg-amber-500/10 border border-amber-500/30 px-3 py-2.5 mb-3 flex items-start gap-2"
    >
      <Icon name="warning" size={15} class="text-amber-300 mt-0.5 shrink-0" />
      <span class="text-sm text-amber-200 leading-relaxed"
        >You're offline — this reading will be saved and synced when you reconnect.</span
      >
    </div>
  {:else if data.error}
    <div
      class="rounded-xl px-3 py-2 text-sm text-amber-300 bg-amber-500/15 border border-amber-500/30 flex items-center gap-2 mb-3"
    >
      <span aria-hidden="true">⚠</span>
      <span>Couldn't reach LubeLogger right now — readings will be saved and synced later.</span>
    </div>
  {/if}

  {#if odoModeEnabled}
    <div class="flex gap-2 mb-3">
      <button
        type="button"
        class="flex-1 min-w-0 inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-blue-300 bg-blue-600/15 border border-blue-500/35 rounded-full px-3 py-2"
        aria-label="Read odometer from photo"
        onclick={openCamera}
        disabled={odoOcrPending}
      >
        {#if odoOcrPending}
          <span
            class="inline-block w-3 h-3 rounded-full border-2 border-blue-300/30 border-t-blue-300 animate-spin"
            aria-hidden="true"
          ></span>
          <span class="truncate">Reading photo…</span>
        {:else}
          <Icon name="camera" />
          <span class="truncate">Odometer photo</span>
        {/if}
      </button>
      <input
        bind:this={cameraInput}
        type="file"
        accept="image/*"
        class="hidden"
        onchange={handleCamera}
      />
    </div>

    {#if odoSuggestion}
      <div
        class="rounded-xl border border-blue-500/30 bg-blue-500/10 px-3 py-2.5 mb-2"
        role="status"
      >
        <div class="flex items-start gap-2">
          <Icon name="camera" class="text-blue-300 mt-0.5 shrink-0" />
          <div class="text-xs text-blue-200 flex-1 leading-relaxed">
            <span class="text-blue-300/70">Detected:</span>
            <span class="font-semibold"
              >{`${formatOdometer(String(odoSuggestion.odometer))} ${DIST_UNIT}`}</span
            >
          </div>
        </div>
        <div class="flex gap-2 mt-2 ml-6">
          <button
            type="button"
            class="bg-blue-600 text-white rounded-lg px-3 py-1.5 text-xs font-semibold"
            onclick={applyOcr}>Use</button
          >
          <button
            type="button"
            class="text-zinc-400 rounded-lg px-3 py-1.5 text-xs font-semibold"
            onclick={discardOcr}>Discard</button
          >
        </div>
      </div>
    {/if}

    {#if odoWarning}
      <div
        class="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2.5 mb-2"
        role="alert"
      >
        <div class="flex items-start gap-2">
          <Icon name="warning" class="text-amber-300 mt-0.5 shrink-0" />
          <div class="text-xs text-amber-300 flex-1 leading-relaxed">
            <span class="font-semibold"
              >Detected: {formatOdometer(String(odoWarning.detected))} {DIST_UNIT}</span
            >
            — lower than last reading ({`${formatOdometer(String(data.lastOdometer ?? ''))} ${DIST_UNIT}`}).
          </div>
        </div>
        <div class="flex gap-2 mt-2 ml-6">
          <button
            type="button"
            class="bg-amber-500/20 text-amber-200 border border-amber-500/40 rounded-lg px-3 py-1.5 text-xs font-semibold"
            onclick={useWarning}>Use anyway</button
          >
          <button
            type="button"
            class="text-zinc-400 rounded-lg px-3 py-1.5 text-xs font-semibold"
            onclick={dismissWarning}>Dismiss</button
          >
        </div>
      </div>
    {/if}
  {/if}

  <div class="grid grid-cols-2 gap-2 mb-3">
    <div class="field min-w-0">
      <label for="odo-only" class="field-label">Odometer</label>
      <div class="relative">
        <input
          id="odo-only"
          class="field-input min-w-0"
          type="number"
          inputmode="numeric"
          step="1"
          min="0"
          onkeydown={(e) => {
            if (e.key === '.' || e.key === ',') e.preventDefault();
          }}
          bind:value={odometer}
          oninput={() => {
            odometerEdited = true;
            lowerAcknowledged = false;
          }}
          class:text-zinc-400={!odometerEdited && odometer !== ''}
        />
        {#if !odometerEdited && odometer !== ''}
          <span class="badge absolute top-1.5 right-2 text-zinc-500 bg-zinc-700/60">
            prefilled
          </span>
        {/if}
      </div>
      {#if delta !== null}
        <div class="text-xs text-zinc-500 mt-1 px-1" class:text-amber-300={delta < 0}>
          <span class="font-semibold" class:text-blue-400={delta >= 0}
            >{delta > 0 ? '+' : ''}{delta} {DIST_UNIT}</span
          > since last reading
        </div>
      {/if}
    </div>
    <label class="field min-w-0">
      <span class="field-label">Date</span>
      <input
        class="field-input min-w-0 appearance-none"
        type="date"
        bind:value={isoDate}
        oninput={() => (photoDateCue = null)}
      />
      {#if photoDateCue === 'set'}
        <div
          class="rounded-lg border border-blue-500/30 bg-blue-500/10 px-2 py-1 mt-1 flex items-center gap-1.5"
          role="status"
          data-testid="photo-date-cue"
        >
          <Icon name="camera" size={12} class="text-blue-300 shrink-0" />
          <span class="text-[11px] font-semibold text-blue-200">set from photo</span>
        </div>
      {:else if photoDateCue === 'missing'}
        <div
          class="rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1 mt-1 flex items-center gap-1.5"
          role="status"
          data-testid="photo-date-cue"
        >
          <Icon name="warning" size={12} class="text-amber-300 shrink-0" />
          <span class="text-[11px] font-semibold text-amber-300">no date in photo</span>
        </div>
      {/if}
    </label>
  </div>

  <div class="field mb-3">
    <span class="field-label">Equipment</span>
    {#if !data.equipmentKnown}
      <p class="text-xs text-amber-300 px-1 py-2" data-testid="equipment-unknown">
        Equipment list not loaded yet on this device. Anything marked Equipped in LubeLogger will be
        included when this reading syncs.
      </p>
    {:else if data.equipment.length === 0}
      <p class="text-xs text-zinc-500 px-1 py-2">
        No equipment on this vehicle. Add some (e.g. a trailer) under the vehicle's Equipment tab in
        LubeLogger.
      </p>
    {:else}
      <p class="text-xs text-zinc-500 px-1 pb-2">
        Readings count toward whatever is Equipped. Enter the odometer, then Equip when you put
        something on and Unequip when you take it off — offline too.
      </p>
      {#if !odometerEdited}
        <p class="text-xs text-amber-300 px-1 pb-2" data-testid="equip-hint">
          Type the current odometer above to Equip or Unequip.
        </p>
      {/if}
      {#each data.equipment as e (e.id)}
        <div
          data-testid="equipment-{e.id}"
          data-equipped={e.isEquipped}
          class="flex items-center gap-3 w-full rounded-xl px-3 py-3 mb-2 bg-zinc-800/60 border border-zinc-700/60"
        >
          <span class="flex-1 min-w-0">
            <span class="block text-sm font-semibold text-zinc-100">
              {e.description}
              {#if e.isEquipped}
                <span class="badge ml-1 text-blue-300 bg-blue-500/15 border border-blue-500/30"
                  >Equipped</span
                >
              {/if}
              {#if e.pending}
                <span
                  class="badge ml-1 text-amber-300 bg-amber-500/15 border border-amber-500/30"
                  data-testid="equipment-pending-{e.id}">waiting to sync</span
                >
              {/if}
            </span>
            <span class="block text-xs text-zinc-500 mt-0.5">
              {formatOdometer(String(e.distanceTraveled))}
              {DIST_UNIT} logged
            </span>
          </span>
          <button
            type="button"
            data-testid="equip-{e.id}"
            disabled={!canEquip}
            class="shrink-0 rounded-lg px-3 py-2 text-sm font-semibold border"
            class:bg-blue-600={canEquip && !e.isEquipped}
            class:border-blue-600={canEquip && !e.isEquipped}
            class:text-white={canEquip && !e.isEquipped}
            class:border-zinc-500={canEquip && e.isEquipped}
            class:text-zinc-200={canEquip && e.isEquipped}
            class:bg-zinc-700={!canEquip}
            class:border-zinc-700={!canEquip}
            class:text-zinc-500={!canEquip}
            onclick={() => changeEquipment(e)}
          >
            {equipping === e.id ? 'Saving…' : e.isEquipped ? 'Unequip' : 'Equip'}
          </button>
        </div>
      {/each}
    {/if}
  </div>

  <label class="field mb-3">
    <span class="field-label">Note</span>
    <input
      class="field-input text-base"
      type="text"
      bind:value={notes}
      placeholder="Trip to the trailhead"
    />
  </label>

  {#if lowerThanLast && data.lastOdometer}
    <div
      class="rounded-xl px-4 py-3 mb-3 border border-amber-500/30 bg-amber-500/15 text-amber-300 text-sm leading-relaxed"
      role="alert"
      data-testid="smart-check-chip"
    >
      <div class="flex items-center gap-2 font-semibold mb-2">
        <span aria-hidden="true">⚠</span>
        <span>1 issue found</span>
      </div>
      <ul class="list-disc pl-5 space-y-1 mb-3">
        <li>
          Odometer is lower than the last reading ({`${formatOdometer(String(data.lastOdometer))} ${DIST_UNIT}`}).
        </li>
      </ul>
      <button
        type="button"
        class="w-full rounded-lg py-2 px-3 text-sm font-semibold border border-amber-500/40 text-amber-200"
        onclick={() => {
          lowerAcknowledged = true;
          void submit();
        }}
      >
        Submit anyway
      </button>
    </div>
  {/if}

  {#if attachOdometerBlob}
    <button
      type="button"
      aria-pressed={attachPhoto}
      class="flex items-center gap-3 w-full rounded-xl px-3 py-3 mb-3 bg-zinc-800/60 border border-zinc-700/60 text-left"
      onclick={() => (attachPhoto = !attachPhoto)}
    >
      {#if attachPhoto}
        <span
          class="w-5 h-5 rounded-md bg-blue-600 flex items-center justify-center shrink-0"
          aria-hidden="true"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="white"
            stroke-width="3"
            stroke-linecap="round"
            stroke-linejoin="round"><polyline points="20 6 9 17 4 12"></polyline></svg
          >
        </span>
      {:else}
        <span
          class="w-5 h-5 rounded-md border-2 border-zinc-600 bg-transparent shrink-0"
          aria-hidden="true"
        ></span>
      {/if}
      <span class="flex-1 min-w-0">
        <span
          class="block text-sm font-semibold"
          class:text-zinc-100={attachPhoto}
          class:text-zinc-300={!attachPhoto}>Attach photo to this record</span
        >
        <span class="block text-xs text-zinc-500 mt-0.5">Odometer photo from this session</span>
      </span>
    </button>
  {/if}

  <button
    type="button"
    disabled={!canSubmit}
    class="bg-blue-600 disabled:bg-zinc-700 disabled:text-zinc-500 rounded-xl py-4 text-base font-semibold text-white w-full"
    onclick={submit}
  >
    {submitting ? 'Logging…' : online ? 'Log odometer' : 'Save offline'}
  </button>

  {#if pendingCapture}
    <OcrPreview
      file={pendingCapture}
      mode="odometer"
      onsubmit={previewSubmit}
      oncancel={previewCancel}
      onretake={previewRetake}
    />
  {/if}

  {#if toast}
    <div
      role={toast.kind === 'error' ? 'alert' : 'status'}
      class="mt-4 rounded-xl px-4 py-3 text-sm"
      class:bg-emerald-600={toast.kind === 'success'}
      class:bg-amber-600={toast.kind === 'queued' || toast.kind === 'warning'}
      class:bg-rose-600={toast.kind === 'error'}
    >
      {toast.text}
    </div>
  {/if}

  <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
  <a href="/" class="block text-sm text-blue-400 mt-6">← Back to Log Fuel</a>
{/if}

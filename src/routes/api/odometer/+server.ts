import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { loadEnv, type Env } from '$lib/server/env';
import { lubeloggerFromEnv } from '$lib/server/lubeloggerProxy';
import {
  LubeLoggerError,
  type LubeLoggerClient,
  type Equipment,
  type OdometerRecord,
  type UploadedFile
} from '$lib/server/lubelogger';
import { sniffImageType } from '$lib/server/ocr';
import { contentLengthExceeds } from '$lib/server/contentLength';
import { IdempotencyWindow, jsonResponse, type SubmitResult } from '$lib/server/idempotency';
import type { Logger } from '$lib/server/logger';
import type { OdometerSubmissionInput } from '$lib/shared/types';

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

// A real submission is a few hundred bytes; see $lib/server/contentLength.ts
// for why every POST route pre-checks the advertised length. Also the cap on
// a multipart submit's `payload` part.
const MAX_BODY_BYTES = 16 * 1024;

// Multipart boundaries and part headers on top of the photo and the payload
// part. Generous, so an honest submit never trips the pre-parse check.
const FORM_SLACK_BYTES = 64 * 1024;

// Same string as /api/fuelup's: a log/diagnostic value, not user-facing — the
// page maps any truthy `photoWarning` to one fixed toast.
const PHOTO_WARNING = 'one or more photos could not be attached';

// Same 60-second clientSubmissionId guard as /api/fuelup: a SW replay that
// arrives while the original POST is still writing upstream shares its result
// instead of passing the dedupe check (the record isn't there yet) and
// writing the reading twice.
const idempotency = new IdempotencyWindow(60_000);

export function _resetForTests() {
  idempotency.clear();
}

/** Validate an odometer-only submission. Returns an error message, or null. */
export function _validate(input: Partial<OdometerSubmissionInput>): string | null {
  if (!Number.isInteger(input.vehicleId) || (input.vehicleId as number) <= 0)
    return 'invalid vehicleId';
  if (typeof input.date !== 'string' || !ISO_DATE.test(input.date)) return 'invalid date';
  if (!Number.isInteger(input.odometer) || (input.odometer as number) < 0)
    return 'odometer must be a whole number';
  if (input.notes !== undefined && typeof input.notes !== 'string') return 'invalid notes';
  if (input.equipmentIds !== undefined) {
    if (!Array.isArray(input.equipmentIds)) return 'invalid equipmentIds';
    if (input.equipmentIds.some((id) => !Number.isInteger(id) || id <= 0))
      return 'invalid equipmentIds';
  }
  if (input.setEquipped !== undefined) {
    const se = input.setEquipped as { equipmentId?: unknown; equipped?: unknown } | null;
    if (
      !se ||
      typeof se !== 'object' ||
      !Number.isInteger(se.equipmentId) ||
      (se.equipmentId as number) <= 0 ||
      typeof se.equipped !== 'boolean'
    )
      return 'invalid setEquipped';
  }
  // Same rule as /api/fuelup: an empty key would collide unrelated submits.
  if (typeof input.clientSubmissionId !== 'string' || input.clientSubmissionId.trim() === '')
    return 'invalid clientSubmissionId';
  return null;
}

/**
 * Odometer of the latest existing record at or before this reading in
 * LubeLogger's own order (date, then odometer — the order its "recalculate"
 * uses), or the reading itself when there is none (LubeLogger's convention for
 * a first record). Never above the reading, so a bad earlier record can't
 * credit equipment a negative distance.
 *
 * A record with the SAME date and odometer counts as before, so the new one is
 * a zero-length trip — where recalculate's stable sort would put it. That
 * trip is already covered by the existing record: a reading logged twice
 * (e.g. once without the trailer, then again with it ticked) must not credit
 * the trailer the miles before it, and a fill-up's auto-inserted record that
 * carried the equipped trailer must not be credited twice. (Found in live
 * testing: an earlier per-item rule credited the trailer the truck's solo
 * miles on a re-logged reading.)
 */
export function _initialOdometerFor(
  records: OdometerRecord[],
  date: string,
  odometer: number
): number {
  let prev: OdometerRecord | null = null;
  for (const r of records) {
    const before = r.date < date || (r.date === date && r.odometer <= odometer);
    if (!before) continue;
    if (!prev || r.date > prev.date || (r.date === prev.date && r.odometer > prev.odometer))
      prev = r;
  }
  return prev ? Math.min(prev.odometer, odometer) : odometer;
}

/**
 * Replay dedupe: is everything this reading would add already upstream?
 * True when a record at the same date + odometer carries the same notes (the
 * reading itself, or a fill-up record LubeLogger auto-inserted with those
 * notes) AND the records at that reading together carry every required item.
 * Never mistakes a same-reading record without the trailer for this one.
 * `requiredIds` is the explicitly ticked set; for an `includeEquipped` reading
 * the equipped extras were resolved at write time and may have changed since.
 */
export function _findReplayMatch(
  records: OdometerRecord[],
  want: { date: string; odometer: number; requiredIds: number[]; notes: string }
): OdometerRecord | undefined {
  const ties = records.filter((r) => r.date === want.date && r.odometer === want.odometer);
  const covered = new Set(ties.flatMap((r) => r.equipmentIds));
  if (!want.requiredIds.every((id) => covered.has(id))) return undefined;
  return ties.find((r) => r.notes.trim() === want.notes);
}

/**
 * Equip / Unequip's second half, run once the reading is upstream: set the
 * item's Equipped flag. Returns the updated item for the response, or nothing
 * for a plain reading. A LubeLogger 4xx here comes back as `equipmentError`
 * rather than an error status: the reading IS logged, so "Submission
 * rejected" (or a queued row marked failed) would misreport it, and a retry
 * can't succeed anyway. A 5xx / network failure is rethrown (→ 502) so a
 * queued row stays queued and its replay's dedupe retries just the flag.
 */
async function applyEquipped(
  input: OdometerSubmissionInput,
  client: LubeLoggerClient,
  logger: Logger
): Promise<{ equipment?: Equipment; equipmentError?: string }> {
  if (!input.setEquipped) return {};
  try {
    const equipment = await client.setEquipmentEquipped(
      input.vehicleId,
      input.setEquipped.equipmentId,
      input.setEquipped.equipped
    );
    return { equipment };
  } catch (err) {
    if (!(err instanceof LubeLoggerError) || err.status >= 500) throw err;
    logger.warn('odometer logged, but LubeLogger refused the Equipped change', {
      vehicleId: input.vehicleId,
      equipmentId: input.setEquipped.equipmentId,
      status: err.status
    });
    return { equipmentError: err.message };
  }
}

/**
 * Upload the odometer photo (Log Odometer's OCR chip) so the record can carry
 * it. Never fatal, same as /api/fuelup: bytes over `OCR_MAX_IMAGE_MB` or that
 * don't sniff as an image are skipped, an upload error is logged, and either
 * way the reading is written without the file and `photoWarning` is set. These
 * are OCR-resized ~200 KB JPEGs, so the gate is a guard, not a real path.
 */
async function uploadPhoto(
  image: File,
  input: OdometerSubmissionInput,
  client: LubeLoggerClient,
  env: Env,
  logger: Logger
): Promise<{ files: UploadedFile[]; photoWarning?: string }> {
  // Unit suffix as on /api/fuelup: odometer-12345km.jpg on a km instance.
  const unit = env.lubeloggerDistanceUnit === 'km' ? 'km' : 'mi';
  const name = `odometer-${input.odometer}${unit}.jpg`;
  const bytes = new Uint8Array(await image.arrayBuffer());
  const sniffed = sniffImageType(bytes);
  if (bytes.byteLength > env.ocrMaxImageBytes || sniffed === null) {
    logger.warn('odometer photo skipped (failed part gate)', {
      name,
      bytes: bytes.byteLength,
      sniffed
    });
    return { files: [], photoWarning: PHOTO_WARNING };
  }
  try {
    return { files: [await client.uploadDocument(bytes, name)] };
  } catch (err) {
    logger.warn('odometer photo upload failed', { name, err });
    return { files: [], photoWarning: PHOTO_WARNING };
  }
}

async function submitToLubeLogger(
  input: OdometerSubmissionInput,
  image: File | null,
  logger: Logger
): Promise<SubmitResult> {
  const ok = (body: unknown): SubmitResult => ({ status: 200, body: JSON.stringify(body) });
  const fail = (status: number, error: string): SubmitResult => ({
    status,
    body: JSON.stringify({ error })
  });

  try {
    const { client, env } = lubeloggerFromEnv(logger);

    // Read what's upstream before writing: the records give the trip start
    // (and the replay match); the equipment list resolves "include whatever
    // is equipped" for a reading queued before the page ever saw the list,
    // and lets an Equip / Unequip check its item is on this vehicle.
    // Never write on uncertainty — 503 keeps a queued entry 'queued'.
    let records: OdometerRecord[];
    let equipmentList: Equipment[] = [];
    try {
      records = await client.listOdometerRecords(input.vehicleId);
      if (input.includeEquipped === true || input.setEquipped) {
        equipmentList = await client.listEquipment(input.vehicleId);
      }
    } catch (err) {
      // A revoked key (401) or no access to the vehicle (403) will never
      // succeed on a retry: pass it through so the page shows "Submission
      // rejected" and a queued entry fails at once instead of burning its 5
      // attempts. Anything else is uncertain — a 5xx, a network failure, or
      // another 4xx such as a reverse proxy's 404 / 408 / 429 while LubeLogger
      // restarts — so 503 ("retry later"), like /api/fuelup's replay
      // pre-check; passing those through failed queued rows for good.
      if (err instanceof LubeLoggerError && (err.status === 401 || err.status === 403)) {
        return fail(err.status, 'Could not add odometer record to LubeLogger');
      }
      logger.warn('odometer pre-check failed', { err });
      return fail(503, 'could not read odometer records from LubeLogger — retry later');
    }

    const equipped =
      input.includeEquipped === true
        ? equipmentList.filter((e) => e.isEquipped).map((e) => e.id)
        : [];
    const equipmentIds = [...new Set([...(input.equipmentIds ?? []), ...equipped])];
    const notes = input.notes?.trim() ?? '';

    // Replay dedupe — same contract as /api/fuelup (offline-queue.md
    // § Replay dedupe): a replayed entry may re-send a POST that already
    // landed (SW killed before markSynced, or the foreground response lost).
    if (input.queueReplay === true) {
      const match = _findReplayMatch(records, {
        date: input.date,
        odometer: input.odometer,
        requiredIds: input.includeEquipped === true ? (input.equipmentIds ?? []) : equipmentIds,
        notes
      });
      if (match) {
        logger.info('odometer replay dedupe: record already upstream, skipping write', {
          vehicleId: input.vehicleId,
          recordId: match.id,
          clientSubmissionId: input.clientSubmissionId
        });
        // The reading landed earlier; an Equip / Unequip may still owe its
        // flag change (it failed after the write, or the SW died in between).
        const equipment = await applyEquipped(input, client, logger);
        return ok({ ok: true, recordId: match.id, deduped: true, ...equipment });
      }
    }

    // Equip / Unequip on an item that isn't on this vehicle (deleted or moved
    // in LubeLogger since the page loaded): refuse before writing the
    // reading, so the pair never lands half done. (A replay whose reading is
    // already upstream was handled above — its flag error is reported, not
    // failed.)
    if (input.setEquipped && !equipmentList.some((e) => e.id === input.setEquipped!.equipmentId)) {
      return fail(404, `equipment ${input.setEquipped.equipmentId} is not on this vehicle`);
    }

    // The photo uploads only now, past the dedupe and the 404 above, so a
    // refused or deduped submit leaves no orphan document in LubeLogger.
    const { files, photoWarning } = image
      ? await uploadPhoto(image, input, client, env, logger)
      : { files: [], photoWarning: undefined };

    const { recordId } = await client.addOdometerRecord(
      input.vehicleId,
      {
        date: input.date,
        initialOdometer: _initialOdometerFor(records, input.date, input.odometer),
        odometer: input.odometer,
        notes: notes || undefined,
        equipmentIds
      },
      files
    );
    // Equip / Unequip: the reading is in; now the flag. A 5xx here maps like
    // any upstream error (502 keeps a queued row queued, and the replay's
    // dedupe then skips the reading and retries just the flag); a 4xx comes
    // back as `equipmentError` on a 200 — see applyEquipped.
    const equipment = await applyEquipped(input, client, logger);
    return ok({
      ok: true,
      recordId: recordId ?? null,
      ...equipment,
      ...(photoWarning ? { photoWarning } : {})
    });
  } catch (err) {
    if (err instanceof LubeLoggerError) {
      // Detail is logged at the throw site; 4xx passthrough / 5xx → 502 is
      // what the SW replay keys its 'failed' vs 'queued' decision on.
      return fail(
        err.status >= 500 ? 502 : err.status,
        'Could not add odometer record to LubeLogger'
      );
    }
    logger.error('odometer submit failed', { err });
    return fail(500, 'unexpected server error');
  }
}

const isMultipart = (request: Request) =>
  (request.headers.get('content-type') ?? '').includes('multipart/form-data');

/**
 * JSON (`OdometerSubmissionInput`, as always), or multipart from Log
 * Odometer's photo submit: a `payload` string part holding that same JSON
 * (≤ MAX_BODY_BYTES) plus an optional `odometerImage` file part.
 */
async function parseBody(
  request: Request
): Promise<{ input: Partial<OdometerSubmissionInput>; image: File | null } | { error: string }> {
  if (!isMultipart(request)) {
    try {
      return { input: (await request.json()) as Partial<OdometerSubmissionInput>, image: null };
    } catch {
      return { error: 'invalid JSON body' };
    }
  }
  let fd: FormData;
  try {
    fd = await request.formData();
  } catch {
    return { error: 'invalid multipart body' };
  }
  const payload = fd.get('payload');
  if (typeof payload !== 'string') return { error: 'missing payload' };
  if (payload.length > MAX_BODY_BYTES) return { error: 'payload too large' };
  let input: Partial<OdometerSubmissionInput>;
  try {
    input = JSON.parse(payload) as Partial<OdometerSubmissionInput>;
  } catch {
    return { error: 'invalid payload JSON' };
  }
  const image = fd.get('odometerImage');
  return { input, image: image instanceof File && image.size > 0 ? image : null };
}

export const POST: RequestHandler = async ({ request, locals }) => {
  // Cap by content type. Multipart carries at most one photo (gated to
  // OCR_MAX_IMAGE_MB after parsing), the payload part and form slack. If the
  // env won't load, skip the guard — the submit reports its own 500 — as
  // /api/fuelup does.
  let bodyCapBytes: number | null = MAX_BODY_BYTES;
  if (isMultipart(request)) {
    try {
      bodyCapBytes = loadEnv().ocrMaxImageBytes + MAX_BODY_BYTES + FORM_SLACK_BYTES;
    } catch {
      bodyCapBytes = null;
    }
  }
  if (
    bodyCapBytes !== null &&
    contentLengthExceeds(request.headers.get('content-length'), bodyCapBytes)
  ) {
    return json({ error: `request body must be <= ${bodyCapBytes} bytes` }, { status: 413 });
  }

  const body = await parseBody(request);
  if ('error' in body) return json({ error: body.error }, { status: 400 });
  const problem = _validate(body.input ?? {});
  if (problem) return json({ error: problem }, { status: 400 });
  const valid = body.input as OdometerSubmissionInput;

  return jsonResponse(
    await idempotency.run(valid.clientSubmissionId, () =>
      submitToLubeLogger(valid, body.image, locals.logger)
    )
  );
};

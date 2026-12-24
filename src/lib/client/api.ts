import type {
  FuelSubmissionInput,
  FuelSubmissionResult,
  OcrResult,
  OcrStatus,
  OcrMode,
  OdometerSubmissionInput
} from '#lib/shared/types.ts';
import type {
  Vehicle,
  GasRecord,
  Reminder,
  VehicleInfo,
  Equipment
} from '#lib/server/lubelogger.ts';
import type { Rotation, NormalizedRect } from './image';

/** Error thrown for a non-ok response from quicklogger's own API. `status`
 *  carries the HTTP status; it is undefined only for pre-response failures
 *  (network error without a timeout — see OcrError). */
export class ApiError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

/** Shared non-ok → ApiError mapping: read the body text (best-effort) and
 *  throw `<label> <status>: <text>` with `.status` attached. */
async function throwIfNotOk(res: Response, label: string): Promise<void> {
  if (res.ok) return;
  const text = await res.text().catch(() => '');
  throw new ApiError(`${label} ${res.status}${text ? `: ${text}` : ''}`, res.status);
}

export async function listVehicles(fetchImpl = fetch): Promise<Vehicle[]> {
  const res = await fetchImpl('/api/vehicles');
  if (!res.ok) throw new Error(`vehicles ${res.status}`);
  return res.json();
}

export async function lastFuelup(vehicleId: number, fetchImpl = fetch): Promise<GasRecord | null> {
  const res = await fetchImpl(`/api/vehicle/last-fuelup?vehicleId=${vehicleId}`);
  if (!res.ok) return null;
  return res.json();
}

export interface FxResponse {
  rate: number;
  source: string;
  fetchedAt: number;
  stale: boolean;
  ageHours: number;
}

export async function getFx(
  from: string,
  to: string,
  fetchImpl = fetch
): Promise<FxResponse | { available: false }> {
  const res = await fetchImpl(`/api/fx?from=${from}&to=${to}`);
  if (res.status === 503) return { available: false };
  if (!res.ok) throw new Error(`fx ${res.status}`);
  return res.json();
}

export async function submitFuelup(
  input: FuelSubmissionInput,
  fetchImpl = fetch
): Promise<FuelSubmissionResult> {
  const res = await fetchImpl('/api/fuelup', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input)
  });
  await throwIfNotOk(res, 'fuelup');
  return res.json();
}

/** Multipart submit that attaches the retained OCR image bytes. Scalars are
 *  serialized to match `coerceParams` in `/api/fuelup` (booleans → 'true'/'false';
 *  undefined optionals omitted). Image parts are included only when present.
 *  Used by the page only when attach is on AND ≥1 blob exists. */
export async function submitFuelupWithPhotos(
  input: FuelSubmissionInput,
  photos: { pump: Blob | null; odometer: Blob | null },
  fetchImpl = fetch
): Promise<FuelSubmissionResult> {
  const fd = new FormData();
  fd.set('vehicleId', String(input.vehicleId));
  fd.set('date', input.date);
  fd.set('odometer', String(input.odometer));
  fd.set('volume', String(input.volume));
  fd.set('volumeUnit', input.volumeUnit);
  fd.set('cost', String(input.cost));
  fd.set('currency', input.currency);
  fd.set('isFillToFull', input.isFillToFull ? 'true' : 'false');
  fd.set('missedFuelup', input.missedFuelup ? 'true' : 'false');
  if (input.notes !== undefined) fd.set('notes', input.notes);
  if (input.tags !== undefined) fd.set('tags', input.tags);
  if (input.manualFxRate !== undefined) fd.set('manualFxRate', String(input.manualFxRate));
  fd.set('clientSubmissionId', input.clientSubmissionId);
  if (photos.pump) fd.set('pumpImage', photos.pump, 'pump.jpg');
  if (photos.odometer) fd.set('odometerImage', photos.odometer, 'odometer.jpg');

  const res = await fetchImpl('/api/fuelup', { method: 'POST', body: fd });
  await throwIfNotOk(res, 'fuelup');
  return res.json();
}

export async function listReminders(vehicleId: number, fetchImpl = fetch): Promise<Reminder[]> {
  const res = await fetchImpl(`/api/vehicle/reminders?vehicleId=${vehicleId}`);
  await throwIfNotOk(res, 'reminders');
  return res.json();
}

export async function getVehicleInfo(vehicleId: number, fetchImpl = fetch): Promise<VehicleInfo> {
  const res = await fetchImpl(`/api/vehicle/info?vehicleId=${vehicleId}`);
  await throwIfNotOk(res, 'vehicle-info');
  return res.json();
}

export async function getOcrStatus(fetchImpl = fetch): Promise<OcrStatus> {
  const res = await fetchImpl('/api/ocr');
  if (!res.ok) return { enabled: false };
  return res.json();
}

export class OcrError extends ApiError {
  // `status` is inherited: HTTP status on a non-ok response, 0 for a client
  // timeout, undefined for other network failures.
  retryAfter?: number;
  // Server's `error` string from a 400 response body. Used by the client
  // toast to surface the specific rejection reason (e.g., "empty image",
  // "multipart parse failed") instead of an opaque "OCR failed (400)".
  serverError?: string;
}

export async function postOcr(
  image: Blob,
  mode: OcrMode,
  rotation: Rotation = 0,
  crop: NormalizedRect | null = null,
  lastOdometerMi?: number,
  lastPricePerUnit?: number,
  timeoutMs?: number,
  fetchImpl = fetch
): Promise<OcrResult> {
  const fd = new FormData();
  fd.set('image', image, 'capture.jpg');
  fd.set('mode', mode);
  if (rotation !== 0) fd.set('rotation', String(rotation));
  if (crop) {
    fd.set('cropX', String(crop.x));
    fd.set('cropY', String(crop.y));
    fd.set('cropW', String(crop.w));
    fd.set('cropH', String(crop.h));
  }
  if (typeof lastOdometerMi === 'number' && Number.isFinite(lastOdometerMi) && lastOdometerMi > 0) {
    fd.set('lastOdometerMi', String(lastOdometerMi));
  }
  if (
    typeof lastPricePerUnit === 'number' &&
    Number.isFinite(lastPricePerUnit) &&
    lastPricePerUnit > 0
  ) {
    fd.set('lastPricePerUnit', String(lastPricePerUnit));
  }
  // Client-side timeout self-adjusts to the configured chain envelope.
  // `timeoutMs` is the server's reported chainTimeoutMs (sum of per-slot
  // timeouts) when the probe surfaced one; falls back to the legacy 90 s
  // when absent (older server, or probe failed and page is degraded).
  // The +10 000 covers transit + serialization on top of the chain
  // envelope so the server still "fails first" by construction.
  const finalTimeoutMs =
    typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
      ? timeoutMs + 10_000
      : 90_000;
  let res: Response;
  try {
    res = await fetchImpl('/api/ocr', {
      method: 'POST',
      body: fd,
      signal: AbortSignal.timeout(finalTimeoutMs)
    });
  } catch (err) {
    const e = new OcrError(`ocr network: ${(err as Error).message}`);
    if ((err as { name?: string }).name === 'TimeoutError') e.status = 0;
    throw e;
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const err = new OcrError(`ocr ${res.status}: ${text}`, res.status);
    if (res.status === 400) {
      try {
        const body = JSON.parse(text);
        if (body && typeof body.error === 'string') err.serverError = body.error;
      } catch {
        // Non-JSON body (e.g., proxy HTML error page); leave serverError unset.
      }
    }
    if (res.status === 429) {
      const ra = res.headers.get('retry-after');
      err.retryAfter = ra ? Number(ra) : 60;
    }
    throw err;
  }
  return res.json();
}

export async function listEquipment(vehicleId: number, fetchImpl = fetch): Promise<Equipment[]> {
  const res = await fetchImpl(`/api/vehicle/equipment?vehicleId=${vehicleId}`);
  await throwIfNotOk(res, 'equipment');
  return res.json();
}

/** `photoWarning` is set when the reading was logged but the photo couldn't be
 *  attached to the LubeLogger record (photo path only). */
export type OdometerSubmitResult = {
  ok: true;
  recordId: number | null;
  equipmentError?: string;
  photoWarning?: string;
};

/** `equipmentError` is set when an Equip / Unequip's reading was logged but
 *  LubeLogger refused the Equipped change (see /api/odometer). */
export async function submitOdometer(
  input: OdometerSubmissionInput,
  fetchImpl = fetch
): Promise<OdometerSubmitResult> {
  const res = await fetchImpl('/api/odometer', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input)
  });
  await throwIfNotOk(res, 'odometer');
  return res.json();
}

/** Same as submitOdometer, but multipart: `payload` is the JSON input and
 *  `odometerImage` is the photo to attach. No content-type header, so the
 *  browser sets the multipart boundary. */
export async function submitOdometerWithPhoto(
  input: OdometerSubmissionInput,
  photo: Blob,
  fetchImpl = fetch
): Promise<OdometerSubmitResult> {
  const fd = new FormData();
  fd.set('payload', JSON.stringify(input));
  fd.set('odometerImage', photo, 'odometer.jpg');
  const res = await fetchImpl('/api/odometer', { method: 'POST', body: fd });
  await throwIfNotOk(res, 'odometer');
  return res.json();
}

/** One odometer record as /history needs it (see /api/vehicle/odometer-records). */
export interface OdometerRecordSummary {
  date: string;
  odometer: number;
  equipmentIds: number[];
}

export async function listOdometerRecords(
  vehicleId: number,
  fetchImpl = fetch
): Promise<OdometerRecordSummary[]> {
  const res = await fetchImpl(`/api/vehicle/odometer-records?vehicleId=${vehicleId}`);
  await throwIfNotOk(res, 'odometer-records');
  return res.json();
}

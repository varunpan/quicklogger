export interface Vehicle {
  id: number;
  year?: number;
  make?: string;
  model?: string;
  licensePlate?: string;
  vin?: string;
  [key: string]: unknown;
}

/** Shape returned by GET /api/vehicle/gasrecords under `culture-invariant: true`.
 *  Typed primitives (numbers, booleans); ISO `YYYY-MM-DD` dates; `notes` may
 *  be null. All fields verified always-present against LubeLogger v1.6.5
 *  during design (no `absent_in > 0` across 75 sampled records). */
export interface GasRecord {
  id: number;
  vehicleId: number;
  date: string; // ISO YYYY-MM-DD
  odometer: number;
  fuelConsumed: number;
  cost: number; // always present
  fuelEconomy: number; // always present, 0 when not computed
  isFillToFull: boolean;
  missedFuelUp: boolean;
  notes: string | null; // can be null
  tags: string; // always present, possibly ""
  extraFields: unknown[];
  files: unknown[];
}

export type ReminderUrgency = 'NotUrgent' | 'Urgent' | 'VeryUrgent' | 'PastDue';
export type ReminderMetric = 'Odometer' | 'Date' | 'Both';

/** Shape returned by GET /api/vehicle/reminders under `culture-invariant: true`.
 *  Typed primitives; ISO `YYYY-MM-DD` dueDate; `notes` may be null. Every
 *  field always-present in the upstream payload (verified during design). */
export interface Reminder {
  id: number;
  vehicleId: number;
  description: string;
  urgency: ReminderUrgency;
  metric: ReminderMetric;
  userMetric: ReminderMetric;
  notes: string | null; // can be null
  dueDate: string; // ISO YYYY-MM-DD
  dueOdometer: number;
  dueDays: number; // negative = overdue
  dueDistance: number; // negative = overdue
  tags: string; // always present, possibly ""
}

/** Shape returned by GET /api/vehicle/info?vehicleId=N (the unwrapped element
 *  of LubeLogger's 1-element array). Aggregate running-cost + reminder summary
 *  for one vehicle. Verified live against LubeLogger v1.6.5 during design.
 *  Costs are in the LubeLogger instance currency. `plan*` counts exist upstream
 *  but are intentionally not modelled in v1. */
export interface VehicleInfo {
  vehicleData: Vehicle;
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
  nextReminder: Reminder | null;
}

/** Shape returned by GET /api/info. Flat, all-string (verified against
 *  LubeLogger v1.6.5 during design). `currentVersion` is repeated here and
 *  on /api/version. The locale/currency/format fields are consumed by
 *  format.ts for client-side rendering (locale, currencySymbol, dateFormat). */
export interface LubeLoggerInfo {
  currentVersion: string;
  locale: string;
  currencySymbol: string;
  decimalSeparator: string;
  dateFormat: string;
  [key: string]: unknown;
}

/** Shape returned by GET /api/version. The only endpoint carrying
 *  `latestVersion` (drives the update-available check). */
export interface LubeLoggerVersion {
  currentVersion: string;
  latestVersion: string;
  [key: string]: unknown;
}

/** Form-data payload accepted by POST /api/vehicle/gasrecords/add (LubeLogger
 *  is case-insensitive on the form-data field names; we send lowercase). */
export interface AddGasRecordPayload {
  date: string;
  odometer: string;
  fuelconsumed: string;
  isfilltofull: string;
  missedfuelup: string;
  cost?: string;
  notes?: string;
  tags?: string;
}

/** One uploaded document as returned by `POST /api/documents/upload` and
 *  accepted nested under the JSON add-gas-record body's `files` array.
 *  `location` is the server-assigned GUID path; `name` is a display label
 *  only — LubeLogger stores by `location`, so duplicate names never collide. */
export interface UploadedFile {
  name: string;
  location: string;
  isPending: boolean;
}

/** Raw shape of one element of GET /api/vehicle/equipmentrecords. LubeLogger
 *  serializes every scalar as a string (`id: "3"`, `isEquipped: "True"`). */
export interface EquipmentRecordRaw {
  id: string;
  vehicleId: string;
  description: string;
  // Strings in the default export; typed under culture-invariant (live 1.7.4
  // returns `false` / `300`). normalizeEquipment accepts either.
  isEquipped: string | boolean;
  distanceTraveled: string | number;
  notes: string;
  tags: string;
  /** Passed back untouched by setEquipmentEquipped — LubeLogger's update
   *  replaces the whole record, so dropping them would wipe them. */
  extraFields?: unknown[];
  files?: unknown[];
}

/** Normalized equipment item (a trailer, a set of tires, ...) attached to a
 *  vehicle. Odometer records tagged with its id accrue distance to it. */
export interface Equipment {
  id: number;
  description: string;
  isEquipped: boolean;
  distanceTraveled: number;
}

/** Input for POST /api/vehicle/odometerrecords/add. `equipmentIds` become the
 *  space-separated `equipmentRecordId` field upstream. */
export interface AddOdometerRecordPayload {
  date: string;
  /** Start of the trip this reading closes. Sent explicitly: left blank,
   *  LubeLogger uses the vehicle's HIGHEST odometer record regardless of
   *  date, which credits equipment a zero or negative distance whenever a
   *  higher record already exists (an auto-inserted fill-up record, an
   *  out-of-order replay). */
  initialOdometer: number;
  odometer: number;
  notes?: string;
  tags?: string;
  equipmentIds?: number[];
}

/** One element of GET /api/vehicle/odometerrecords under `culture-invariant:
 *  true` — ISO `YYYY-MM-DD` date, numeric odometers. Only the fields the
 *  replay dedupe needs are modelled. */
export interface OdometerRecord {
  id: number;
  date: string; // ISO YYYY-MM-DD
  initialOdometer: number;
  odometer: number;
  equipmentIds: number[];
  notes: string;
}

export function normalizeEquipment(raw: EquipmentRecordRaw): Equipment {
  return {
    id: Number(raw.id),
    description: raw.description ?? '',
    isEquipped: String(raw.isEquipped).toLowerCase() === 'true',
    distanceTraveled: Number(raw.distanceTraveled) || 0
  };
}

export class LubeLoggerError extends Error {
  constructor(
    public readonly status: number,
    public readonly body: string
  ) {
    super(`LubeLogger ${status}: ${body.slice(0, 200)}`);
    this.name = 'LubeLoggerError';
  }
}

import type { Logger } from './logger';

interface Options {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  logger?: Logger;
}

const NOOP_LOGGER: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return this;
  }
};

export class LubeLoggerClient {
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly logger: Logger;

  constructor(private readonly opts: Options) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.timeoutMs = opts.timeoutMs ?? 5_000;
    this.logger = opts.logger ?? NOOP_LOGGER;
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const url = `${this.opts.baseUrl}${path}`;
    const method = (init.method ?? 'GET').toUpperCase();
    this.logger.debug('lubelogger request', {
      upstream_method: method,
      upstream_path: path
    });
    const headers = new Headers(init.headers);
    headers.set('x-api-key', this.opts.apiKey);
    headers.set('culture-invariant', 'true');
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        ...init,
        headers,
        signal: AbortSignal.timeout(this.timeoutMs)
      });
    } catch (err) {
      const isAbort =
        (err as Error).name === 'AbortError' || (err as Error).name === 'TimeoutError';
      if (isAbort) {
        this.logger.error('lubelogger timeout', {
          upstream_method: method,
          upstream_path: path,
          timeout_ms: this.timeoutMs,
          err
        });
      } else {
        this.logger.error('lubelogger fetch failed', {
          upstream_method: method,
          upstream_path: path,
          err
        });
      }
      throw err;
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      this.logger.warn('lubelogger non-ok', {
        upstream_method: method,
        upstream_path: path,
        upstream_status: res.status,
        upstream_body_preview: body.slice(0, 200)
      });
      throw new LubeLoggerError(res.status, body);
    }
    return res;
  }

  async listVehicles(): Promise<Vehicle[]> {
    const res = await this.request('/api/vehicles');
    return res.json() as Promise<Vehicle[]>;
  }

  async listGasRecords(vehicleId: number): Promise<GasRecord[]> {
    const res = await this.request(`/api/vehicle/gasrecords?vehicleId=${vehicleId}`);
    return res.json() as Promise<GasRecord[]>;
  }

  async listReminders(vehicleId: number): Promise<Reminder[]> {
    const res = await this.request(`/api/vehicle/reminders?vehicleId=${vehicleId}`);
    return res.json() as Promise<Reminder[]>;
  }

  /** GET /api/vehicle/info — LubeLogger wraps the aggregate in a 1-element
   *  array; unwrap to the single object. Throws LubeLoggerError if the array
   *  is empty / malformed (mirrors uploadDocument's empty-array guard). */
  async getVehicleInfo(vehicleId: number): Promise<VehicleInfo> {
    const res = await this.request(`/api/vehicle/info?vehicleId=${vehicleId}`);
    const arr = (await res.json()) as VehicleInfo[];
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new LubeLoggerError(502, 'vehicle/info returned no entries');
    }
    return arr[0];
  }

  async getInfo(): Promise<LubeLoggerInfo> {
    const res = await this.request('/api/info');
    return res.json() as Promise<LubeLoggerInfo>;
  }

  async getVersion(): Promise<LubeLoggerVersion> {
    const res = await this.request('/api/version');
    return res.json() as Promise<LubeLoggerVersion>;
  }

  /** Upload a single document (the resized OCR JPEG) to LubeLogger.
   *  The multipart field name is `documents` (plural — verified against the
   *  live API; the docs don't cover it). Returns the first element of the
   *  response array. Throws `LubeLoggerError` if the array is empty. */
  async uploadDocument(bytes: Blob | Uint8Array, filename: string): Promise<UploadedFile> {
    // Copy into a fresh ArrayBuffer-backed view so the BlobPart type is
    // concrete (Uint8Array<ArrayBuffer>), then let the global Blob/FormData
    // (native under adapter-node and the node test env) build the part.
    const blob =
      bytes instanceof Blob ? bytes : new Blob([new Uint8Array(bytes)], { type: 'image/jpeg' });
    const fd = new FormData();
    fd.set('documents', blob, filename);
    const res = await this.request('/api/documents/upload', { method: 'POST', body: fd });
    const arr = (await res.json()) as UploadedFile[];
    if (!Array.isArray(arr) || arr.length === 0) {
      throw new LubeLoggerError(502, 'documents/upload returned no entries');
    }
    return arr[0];
  }

  async addGasRecord(
    vehicleId: number,
    payload: AddGasRecordPayload,
    files?: UploadedFile[]
  ): Promise<void> {
    // With files present, use the JSON variant of the add endpoint — it
    // binds the nested `files` array natively. Keys are camelCase, scalars
    // are strings (the binder is case-insensitive but we send the verified
    // shape). The flat-multipart path below is unchanged for the no-files
    // case (the proven v0.2.x behaviour).
    if (files && files.length > 0) {
      const body = {
        date: payload.date,
        odometer: payload.odometer,
        fuelConsumed: payload.fuelconsumed,
        cost: payload.cost ?? '',
        isFillToFull: payload.isfilltofull,
        missedFuelUp: payload.missedfuelup,
        notes: payload.notes ?? '',
        tags: payload.tags ?? '',
        files
      };
      await this.request(`/api/vehicle/gasrecords/add?vehicleId=${vehicleId}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body)
      });
      return;
    }
    const fd = new FormData();
    for (const [k, v] of Object.entries(payload)) {
      if (v !== undefined) fd.set(k, v);
    }
    await this.request(`/api/vehicle/gasrecords/add?vehicleId=${vehicleId}`, {
      method: 'POST',
      body: fd
    });
  }

  async listEquipment(vehicleId: number): Promise<Equipment[]> {
    const res = await this.request(`/api/vehicle/equipmentrecords?vehicleId=${vehicleId}`);
    const arr = (await res.json()) as EquipmentRecordRaw[];
    return Array.isArray(arr) ? arr.map(normalizeEquipment) : [];
  }

  async listOdometerRecords(vehicleId: number): Promise<OdometerRecord[]> {
    const res = await this.request(`/api/vehicle/odometerrecords?vehicleId=${vehicleId}`);
    const arr = (await res.json()) as Record<string, unknown>[];
    if (!Array.isArray(arr)) return [];
    // Number() tolerates either typed numbers (culture-invariant) or the
    // string-typed export model, so the dedupe match never silently misses.
    return arr.map((r) => ({
      id: Number(r.id),
      date: String(r.date ?? ''),
      initialOdometer: Number(r.initialOdometer),
      odometer: Number(r.odometer),
      // Space-separated on the wire (`"7 8"`), like the add endpoint takes.
      equipmentIds: String(r.equipmentRecordId ?? '')
        .split(' ')
        .filter((t) => t !== '')
        .map(Number),
      notes: typeof r.notes === 'string' ? r.notes : ''
    }));
  }

  /** Add an odometer-only record (no fuel). Returns the new record id. Only
   *  a 2xx JSON `success: true` counts as logged (see `expectSuccess`), so a
   *  rejected record never looks like a logged one.
   *
   *  `files` (from `uploadDocument`) go in the same JSON body, and only when
   *  there's at least one: LubeLogger's JSON add binds them natively —
   *  `OdometerController.cs` takes `[FromBody] OdometerRecordExportModel`,
   *  which has `Files`, same as gasrecords/add. */
  async addOdometerRecord(
    vehicleId: number,
    payload: AddOdometerRecordPayload,
    files?: UploadedFile[]
  ): Promise<{ recordId?: number }> {
    const body = {
      date: payload.date,
      odometer: String(payload.odometer),
      notes: payload.notes ?? '',
      tags: payload.tags ?? '',
      initialOdometer: String(payload.initialOdometer),
      equipmentRecordId: (payload.equipmentIds ?? []).join(' '),
      ...(files && files.length > 0 ? { files } : {})
    };
    const res = await this.request(`/api/vehicle/odometerrecords/add?vehicleId=${vehicleId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    const out = await this.expectSuccess<{ recordId?: number }>(
      res,
      '/api/vehicle/odometerrecords/add',
      'odometer record rejected'
    );
    return { recordId: out?.recordId };
  }

  /**
   * Set an equipment item's Equipped flag. LubeLogger's update REPLACES the
   * whole record (notes, tags, extra fields, files), so the current record is
   * read first and sent back with only `isEquipped` changed. Throws 404 when
   * the item isn't on this vehicle. A no-op when it's already in that state.
   */
  async setEquipmentEquipped(
    vehicleId: number,
    equipmentId: number,
    equipped: boolean
  ): Promise<Equipment> {
    const listRes = await this.request(`/api/vehicle/equipmentrecords?vehicleId=${vehicleId}`);
    const arr = (await listRes.json()) as EquipmentRecordRaw[];
    const raw = Array.isArray(arr) ? arr.find((r) => Number(r.id) === equipmentId) : undefined;
    if (!raw)
      throw new LubeLoggerError(404, `equipment ${equipmentId} not on vehicle ${vehicleId}`);
    const current = normalizeEquipment(raw);
    if (current.isEquipped === equipped) return current;

    const body = {
      id: String(raw.id),
      description: raw.description,
      isEquipped: equipped ? 'True' : 'False',
      notes: raw.notes ?? '',
      tags: raw.tags ?? '',
      extraFields: raw.extraFields ?? [],
      files: raw.files ?? []
    };
    const res = await this.request('/api/vehicle/equipmentrecords/update', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    await this.expectSuccess(
      res,
      '/api/vehicle/equipmentrecords/update',
      'equipment update rejected'
    );
    return { ...current, isEquipped: equipped };
  }

  /** Only a 2xx JSON body with `success: true` counts:
   *  - a non-JSON 2xx (e.g. an auth proxy's HTML page) → 502, retryable;
   *  - `success: false` on a 2xx → LubeLogger's permission filters answer
   *    "Access Denied" this way (status 200), which is permanent → 403;
   *    anything else is unexpected → 502, retryable. Validation and storage
   *    failures arrive as real 400 / 500 statuses via `request()`.
   *  Returns `additionalData`. Rejections are logged with LubeLogger's reason. */
  private async expectSuccess<T>(
    res: Response,
    path: string,
    fallback: string
  ): Promise<T | undefined> {
    let out: { success?: unknown; message?: unknown; additionalData?: T };
    try {
      out = await res.json();
    } catch {
      this.logger.warn('lubelogger non-json success body', { upstream_path: path });
      throw new LubeLoggerError(502, `${path} returned a non-JSON body`);
    }
    if (out?.success !== true) {
      const message = typeof out?.message === 'string' ? out.message : '';
      const status = message === 'Access Denied' ? 403 : 502;
      this.logger.warn('lubelogger rejected record', {
        upstream_path: path,
        upstream_message: message.slice(0, 200),
        mapped_status: status
      });
      throw new LubeLoggerError(status, message || fallback);
    }
    return out.additionalData;
  }

  async fetchImage(path: string): Promise<Response> {
    return this.request(path);
  }
}

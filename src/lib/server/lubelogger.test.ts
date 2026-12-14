// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse } from 'msw';
import { LubeLoggerClient } from './lubelogger';
import type { Logger } from './logger';

const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

const BASE = 'http://lubelog:8080';
const KEY = 'test-key-123';

function client() {
  return new LubeLoggerClient({ baseUrl: BASE, apiKey: KEY });
}

describe('LubeLoggerClient', () => {
  it('lists vehicles with x-api-key + culture-invariant header', async () => {
    let observedKey = '';
    let observedCulture = '';
    server.use(
      http.get(`${BASE}/api/vehicles`, ({ request }) => {
        observedKey = request.headers.get('x-api-key') ?? '';
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return HttpResponse.json([{ id: 1, year: 2019, make: 'Honda', model: 'Civic Si' }]);
      })
    );
    const vs = await client().listVehicles();
    expect(observedKey).toBe(KEY);
    expect(observedCulture).toBe('true');
    expect(vs).toHaveLength(1);
    expect(vs[0]).toMatchObject({ id: 1, make: 'Honda' });
  });

  it('lists gas records for a vehicle (typed-ISO wire under culture-invariant)', async () => {
    let observedQs = '';
    let observedCulture = '';
    server.use(
      http.get(`${BASE}/api/vehicle/gasrecords`, ({ request }) => {
        observedQs = new URL(request.url).searchParams.toString();
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return HttpResponse.json([
          {
            id: 100,
            vehicleId: 1,
            date: '2026-04-12',
            odometer: 87000,
            fuelConsumed: 11.2,
            cost: 42.18,
            fuelEconomy: 0,
            isFillToFull: true,
            missedFuelUp: false,
            notes: null,
            tags: '',
            extraFields: [],
            files: []
          }
        ]);
      })
    );
    const records = await client().listGasRecords(1);
    expect(observedQs).toBe('vehicleId=1');
    expect(observedCulture).toBe('true');
    expect(records[0].id).toBe(100);
    expect(records[0].fuelConsumed).toBe(11.2);
    expect(records[0].isFillToFull).toBe(true);
    expect(records[0].notes).toBeNull();
  });

  it('adds a gas record as form-data (ISO date under culture-invariant)', async () => {
    let observedQs = '';
    let observedBody: FormData | undefined;
    let observedCulture = '';
    server.use(
      http.post(`${BASE}/api/vehicle/gasrecords/add`, async ({ request }) => {
        observedQs = new URL(request.url).searchParams.toString();
        observedCulture = request.headers.get('culture-invariant') ?? '';
        observedBody = await request.formData();
        return HttpResponse.json({ success: true });
      })
    );
    await client().addGasRecord(1, {
      date: '2026-05-07', // ISO directly
      odometer: '87432',
      fuelconsumed: '11.2',
      isfilltofull: 'true',
      missedfuelup: 'false',
      cost: '42.18'
    });
    expect(observedQs).toBe('vehicleId=1');
    expect(observedBody?.get('date')).toBe('2026-05-07');
    expect(observedBody?.get('fuelconsumed')).toBe('11.2');
    expect(observedBody?.get('cost')).toBe('42.18');
    expect(observedCulture).toBe('true');
  });

  it('throws LubeLoggerError on 401', async () => {
    server.use(
      http.get(`${BASE}/api/vehicles`, () => new HttpResponse('unauthorized', { status: 401 }))
    );
    await expect(client().listVehicles()).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 401
    });
  });

  it('throws LubeLoggerError on 5xx', async () => {
    server.use(http.get(`${BASE}/api/vehicles`, () => new HttpResponse(null, { status: 503 })));
    await expect(client().listVehicles()).rejects.toMatchObject({ status: 503 });
  });

  it('lists reminders for a vehicle (typed-ISO wire under culture-invariant)', async () => {
    let observedQs = '';
    let observedCulture = '';
    server.use(
      http.get(`${BASE}/api/vehicle/reminders`, ({ request }) => {
        observedQs = new URL(request.url).searchParams.toString();
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return HttpResponse.json([
          {
            vehicleId: 1,
            id: 5,
            description: 'Brake Fluid',
            urgency: 'PastDue',
            metric: 'Date',
            userMetric: 'Date',
            notes: null,
            dueDate: '2026-03-30',
            dueOdometer: 0,
            dueDays: -44,
            dueDistance: 0,
            tags: ''
          },
          {
            vehicleId: 1,
            id: 12,
            description: 'Engine Oil change',
            urgency: 'PastDue',
            metric: 'Date',
            userMetric: 'Both',
            notes: null,
            dueDate: '2026-04-12',
            dueOdometer: 115316,
            dueDays: -31,
            dueDistance: 5764,
            tags: ''
          }
        ]);
      })
    );
    const reminders = await client().listReminders(1);
    expect(observedQs).toBe('vehicleId=1');
    expect(observedCulture).toBe('true');
    expect(reminders).toHaveLength(2);
    expect(reminders[0].description).toBe('Brake Fluid');
    expect(reminders[0].notes).toBeNull();
    expect(reminders[0].dueDate).toBe('2026-03-30');
    expect(reminders[0].dueDays).toBe(-44);
    expect(reminders[1].userMetric).toBe('Both');
    expect(reminders[1].dueOdometer).toBe(115316);
  });

  it('throws LubeLoggerError on reminders 4xx', async () => {
    server.use(
      http.get(
        `${BASE}/api/vehicle/reminders`,
        () => new HttpResponse('not found', { status: 404 })
      )
    );
    await expect(client().listReminders(99)).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 404
    });
  });

  it('throws LubeLoggerError on reminders 5xx', async () => {
    server.use(
      http.get(`${BASE}/api/vehicle/reminders`, () => new HttpResponse(null, { status: 503 }))
    );
    await expect(client().listReminders(1)).rejects.toMatchObject({ status: 503 });
  });

  it('getVehicleInfo unwraps the 1-element array and returns the aggregate object', async () => {
    let observedQs = '';
    let observedCulture = '';
    server.use(
      http.get(`${BASE}/api/vehicle/info`, ({ request }) => {
        observedQs = new URL(request.url).searchParams.toString();
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return HttpResponse.json([
          {
            vehicleData: { id: 1, year: 2014, make: 'Honda', model: 'Accord' },
            gasRecordCount: 22,
            gasRecordCost: 707.39,
            serviceRecordCount: 44,
            serviceRecordCost: 4164.2,
            repairRecordCount: 9,
            repairRecordCost: 1018.24,
            upgradeRecordCount: 1,
            upgradeRecordCost: 595,
            taxRecordCount: 0,
            taxRecordCost: 0,
            lastReportedOdometer: 111180,
            pastDueReminderCount: 2,
            veryUrgentReminderCount: 0,
            urgentReminderCount: 0,
            notUrgentReminderCount: 7,
            nextReminder: {
              vehicleId: 1,
              id: 12,
              description: 'Engine Oil change',
              urgency: 'NotUrgent',
              metric: 'Both',
              userMetric: 'Both',
              notes: null,
              dueDate: '2026-11-30',
              dueOdometer: 116124,
              dueDays: 166,
              dueDistance: 4944,
              tags: ''
            }
          }
        ]);
      })
    );
    const info = await client().getVehicleInfo(1);
    expect(observedQs).toBe('vehicleId=1');
    expect(observedCulture).toBe('true');
    expect(info.vehicleData.id).toBe(1);
    expect(info.gasRecordCost).toBe(707.39);
    expect(info.taxRecordCount).toBe(0);
    expect(info.lastReportedOdometer).toBe(111180);
    expect(info.nextReminder?.description).toBe('Engine Oil change');
  });

  it('getVehicleInfo throws LubeLoggerError when upstream returns an empty array', async () => {
    server.use(http.get(`${BASE}/api/vehicle/info`, () => HttpResponse.json([])));
    await expect(client().getVehicleInfo(1)).rejects.toMatchObject({ name: 'LubeLoggerError' });
  });

  it('listEquipment normalizes the all-string upstream records', async () => {
    let observedQs = '';
    server.use(
      http.get(`${BASE}/api/vehicle/equipmentrecords`, ({ request }) => {
        observedQs = new URL(request.url).searchParams.toString();
        return HttpResponse.json([
          {
            id: '7',
            vehicleId: '1',
            description: 'Off-road trailer',
            isEquipped: 'True',
            distanceTraveled: '1240',
            notes: '',
            tags: ''
          }
        ]);
      })
    );
    const eq = await client().listEquipment(1);
    expect(observedQs).toBe('vehicleId=1');
    expect(eq).toEqual([
      { id: 7, description: 'Off-road trailer', isEquipped: true, distanceTraveled: 1240 }
    ]);
  });

  it('listOdometerRecords returns typed records with equipment ids and notes', async () => {
    server.use(
      http.get(`${BASE}/api/vehicle/odometerrecords`, () =>
        HttpResponse.json([
          {
            id: 3,
            vehicleId: 1,
            date: '2026-11-12',
            initialOdometer: 45100,
            odometer: 45320,
            equipmentRecordId: '7 8',
            notes: 'Moab'
          },
          {
            id: '4',
            vehicleId: '1',
            date: '2026-11-13',
            initialOdometer: '45320',
            odometer: '45400',
            equipmentRecordId: '',
            notes: null
          }
        ])
      )
    );
    expect(await client().listOdometerRecords(1)).toEqual([
      {
        id: 3,
        date: '2026-11-12',
        initialOdometer: 45100,
        odometer: 45320,
        equipmentIds: [7, 8],
        notes: 'Moab'
      },
      {
        id: 4,
        date: '2026-11-13',
        initialOdometer: 45320,
        odometer: 45400,
        equipmentIds: [],
        notes: ''
      }
    ]);
  });

  it('addOdometerRecord posts JSON with the trip start and space-joined equipment ids', async () => {
    let observedQs = '';
    let observedType = '';
    let observedBody: Record<string, string> = {};
    server.use(
      http.post(`${BASE}/api/vehicle/odometerrecords/add`, async ({ request }) => {
        observedQs = new URL(request.url).searchParams.toString();
        observedType = request.headers.get('content-type') ?? '';
        observedBody = (await request.json()) as Record<string, string>;
        return HttpResponse.json({
          success: true,
          message: 'Odometer Record Added',
          additionalData: { recordId: 42 }
        });
      })
    );
    const out = await client().addOdometerRecord(1, {
      date: '2026-11-12',
      initialOdometer: 45100,
      odometer: 45320,
      notes: 'Moab',
      equipmentIds: [7, 8]
    });
    expect(observedQs).toBe('vehicleId=1');
    expect(observedType).toContain('application/json');
    expect(observedBody).toEqual({
      date: '2026-11-12',
      initialOdometer: '45100',
      odometer: '45320',
      notes: 'Moab',
      tags: '',
      equipmentRecordId: '7 8'
    });
    expect(out).toEqual({ recordId: 42 });
  });

  it('addOdometerRecord includes files in the JSON body when given', async () => {
    let observedBody: Record<string, unknown> = {};
    server.use(
      http.post(`${BASE}/api/vehicle/odometerrecords/add`, async ({ request }) => {
        observedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, additionalData: { recordId: 43 } });
      })
    );
    const files = [
      { name: 'odometer-45320mi.jpg', location: '/documents/u.jpg', isPending: false }
    ];
    await client().addOdometerRecord(
      1,
      { date: '2026-11-12', initialOdometer: 45100, odometer: 45320 },
      files
    );
    expect(observedBody.files).toEqual(files);
  });

  it.each([[undefined], [[]]])(
    'addOdometerRecord omits files when none are given %#',
    async (files) => {
      let observedBody: Record<string, unknown> = {};
      server.use(
        http.post(`${BASE}/api/vehicle/odometerrecords/add`, async ({ request }) => {
          observedBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({ success: true, additionalData: { recordId: 44 } });
        })
      );
      await client().addOdometerRecord(
        1,
        { date: '2026-11-12', initialOdometer: 45100, odometer: 45320 },
        files
      );
      expect('files' in observedBody).toBe(false);
    }
  );

  const ADD = { date: '2026-11-12', initialOdometer: 0, odometer: 1 };

  it('addOdometerRecord maps a 2xx "Access Denied" body to a permanent 403 (review #8)', async () => {
    server.use(
      http.post(`${BASE}/api/vehicle/odometerrecords/add`, () =>
        HttpResponse.json({ success: false, message: 'Access Denied' })
      )
    );
    await expect(client().addOdometerRecord(1, ADD)).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 403
    });
  });

  it('addOdometerRecord maps any other 2xx success:false to a retryable 502 (review #8)', async () => {
    server.use(
      http.post(`${BASE}/api/vehicle/odometerrecords/add`, () =>
        HttpResponse.json({ success: false, message: 'database is locked' })
      )
    );
    await expect(client().addOdometerRecord(1, ADD)).rejects.toMatchObject({ status: 502 });
  });

  it('addOdometerRecord treats a non-JSON 2xx body as a failure, not success (review #7)', async () => {
    server.use(
      http.post(
        `${BASE}/api/vehicle/odometerrecords/add`,
        () => new HttpResponse('<html>Sign in</html>', { headers: { 'content-type': 'text/html' } })
      )
    );
    await expect(client().addOdometerRecord(1, ADD)).rejects.toMatchObject({ status: 502 });
  });

  it('addOdometerRecord logs the reason LubeLogger gave for a rejection (review #12)', async () => {
    const warn = vi.fn();
    const logger = {
      debug: () => {},
      info: () => {},
      warn,
      error: () => {},
      child() {
        return this;
      }
    } as unknown as Logger;
    server.use(
      http.post(`${BASE}/api/vehicle/odometerrecords/add`, () =>
        HttpResponse.json({ success: false, message: 'Access Denied' })
      )
    );
    const c = new LubeLoggerClient({ baseUrl: BASE, apiKey: KEY, logger });
    await expect(c.addOdometerRecord(1, ADD)).rejects.toBeTruthy();
    expect(warn).toHaveBeenCalledWith(
      'lubelogger rejected record',
      expect.objectContaining({ upstream_message: 'Access Denied', mapped_status: 403 })
    );
  });

  const TRAILER_RAW = {
    id: 7,
    vehicleId: 1,
    description: 'Off-road trailer',
    isEquipped: false,
    distanceTraveled: 300,
    notes: 'Bearings repacked 2026-06',
    tags: 'trailer offroad',
    extraFields: [{ name: 'VIN', value: '1T9...' }],
    files: [{ name: 'title.pdf', location: '/documents/abc.pdf', isPending: false }]
  };

  it('setEquipmentEquipped changes only isEquipped and sends everything else back unchanged', async () => {
    let put: Record<string, unknown> | null = null;
    server.use(
      http.get(`${BASE}/api/vehicle/equipmentrecords`, () => HttpResponse.json([TRAILER_RAW])),
      http.put(`${BASE}/api/vehicle/equipmentrecords/update`, async ({ request }) => {
        put = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, message: 'Equipment Record Updated' });
      })
    );
    const out = await client().setEquipmentEquipped(1, 7, true);
    expect(put).toEqual({
      id: '7',
      description: 'Off-road trailer',
      isEquipped: 'True',
      notes: 'Bearings repacked 2026-06',
      tags: 'trailer offroad',
      extraFields: [{ name: 'VIN', value: '1T9...' }],
      files: [{ name: 'title.pdf', location: '/documents/abc.pdf', isPending: false }]
    });
    expect(out).toEqual({
      id: 7,
      description: 'Off-road trailer',
      isEquipped: true,
      distanceTraveled: 300
    });
  });

  it('setEquipmentEquipped is a no-op when the item is already in that state', async () => {
    server.use(
      http.get(`${BASE}/api/vehicle/equipmentrecords`, () => HttpResponse.json([TRAILER_RAW]))
    );
    // No PUT handler: onUnhandledRequest would fail the test if one were sent.
    const out = await client().setEquipmentEquipped(1, 7, false);
    expect(out.isEquipped).toBe(false);
  });

  it("setEquipmentEquipped throws 404 for an item that isn't on the vehicle", async () => {
    server.use(
      http.get(`${BASE}/api/vehicle/equipmentrecords`, () => HttpResponse.json([TRAILER_RAW]))
    );
    await expect(client().setEquipmentEquipped(1, 99, true)).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 404
    });
  });

  it('setEquipmentEquipped maps a 200 "Access Denied" update to 403', async () => {
    server.use(
      http.get(`${BASE}/api/vehicle/equipmentrecords`, () => HttpResponse.json([TRAILER_RAW])),
      http.put(`${BASE}/api/vehicle/equipmentrecords/update`, () =>
        HttpResponse.json({ success: false, message: 'Access Denied' })
      )
    );
    await expect(client().setEquipmentEquipped(1, 7, true)).rejects.toMatchObject({
      status: 403
    });
  });

  it('fetches an image with x-api-key + culture-invariant and returns the raw Response', async () => {
    let observedKey = '';
    let observedCulture = '';
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
    server.use(
      http.get(`${BASE}/images/abc-123.jpg`, ({ request }) => {
        observedKey = request.headers.get('x-api-key') ?? '';
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return new HttpResponse(bytes, {
          status: 200,
          headers: { 'content-type': 'image/jpeg' }
        });
      })
    );
    const res = await client().fetchImage('/images/abc-123.jpg');
    expect(observedKey).toBe(KEY);
    expect(observedCulture).toBe('true');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('image/jpeg');
    const buf = new Uint8Array(await res.arrayBuffer());
    expect(buf).toEqual(bytes);
  });

  it('throws LubeLoggerError on fetchImage 4xx', async () => {
    server.use(
      http.get(`${BASE}/images/missing.jpg`, () => new HttpResponse('not found', { status: 404 }))
    );
    await expect(client().fetchImage('/images/missing.jpg')).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 404
    });
  });

  it('throws LubeLoggerError on fetchImage 5xx', async () => {
    server.use(http.get(`${BASE}/images/oops.jpg`, () => new HttpResponse(null, { status: 503 })));
    await expect(client().fetchImage('/images/oops.jpg')).rejects.toMatchObject({ status: 503 });
  });

  it('getInfo() sends x-api-key + culture-invariant and parses the flat info payload', async () => {
    let observedKey = '';
    let observedCulture = '';
    server.use(
      http.get(`${BASE}/api/info`, ({ request }) => {
        observedKey = request.headers.get('x-api-key') ?? '';
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return HttpResponse.json({
          currentVersion: '1.6.5',
          locale: 'en-US',
          currencySymbol: '$',
          decimalSeparator: '.',
          dateFormat: 'M/d/yyyy'
        });
      })
    );
    const info = await client().getInfo();
    expect(observedKey).toBe(KEY);
    expect(observedCulture).toBe('true');
    expect(info.currentVersion).toBe('1.6.5');
    expect(info.locale).toBe('en-US');
    expect(info.currencySymbol).toBe('$');
    expect(info.decimalSeparator).toBe('.');
    expect(info.dateFormat).toBe('M/d/yyyy');
  });

  it('getVersion() sends x-api-key + culture-invariant and parses currentVersion + latestVersion', async () => {
    let observedKey = '';
    let observedCulture = '';
    server.use(
      http.get(`${BASE}/api/version`, ({ request }) => {
        observedKey = request.headers.get('x-api-key') ?? '';
        observedCulture = request.headers.get('culture-invariant') ?? '';
        return HttpResponse.json({ currentVersion: '1.6.5', latestVersion: '1.7.0' });
      })
    );
    const version = await client().getVersion();
    expect(observedKey).toBe(KEY);
    expect(observedCulture).toBe('true');
    expect(version.currentVersion).toBe('1.6.5');
    expect(version.latestVersion).toBe('1.7.0');
  });

  it('getInfo() throws LubeLoggerError on 401', async () => {
    server.use(
      http.get(`${BASE}/api/info`, () => new HttpResponse('unauthorized', { status: 401 }))
    );
    await expect(client().getInfo()).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 401
    });
  });

  it('getVersion() throws LubeLoggerError on 404 (older LubeLogger / missing endpoint)', async () => {
    server.use(http.get(`${BASE}/api/version`, () => new HttpResponse('', { status: 404 })));
    await expect(client().getVersion()).rejects.toMatchObject({
      name: 'LubeLoggerError',
      status: 404
    });
  });

  it('uploadDocument posts multipart `documents` field and returns the first entry', async () => {
    let observedField: FormDataEntryValue | null = null;
    let observedFilename = '';
    let observedKey = '';
    server.use(
      http.post(`${BASE}/api/documents/upload`, async ({ request }) => {
        observedKey = request.headers.get('x-api-key') ?? '';
        const fd = await request.formData();
        observedField = fd.get('documents');
        if (observedField instanceof File) observedFilename = observedField.name;
        return HttpResponse.json([
          { name: 'pump-87432mi.jpg', location: '/documents/abc.jpg', isPending: false }
        ]);
      })
    );
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
    const out = await client().uploadDocument(bytes, 'pump-87432mi.jpg');
    expect(observedKey).toBe(KEY);
    expect(observedField).toBeInstanceOf(File);
    expect(observedFilename).toBe('pump-87432mi.jpg');
    expect(out).toEqual({
      name: 'pump-87432mi.jpg',
      location: '/documents/abc.jpg',
      isPending: false
    });
  });

  it('uploadDocument throws when upstream returns an empty array', async () => {
    server.use(http.post(`${BASE}/api/documents/upload`, () => HttpResponse.json([])));
    await expect(
      client().uploadDocument(new Uint8Array([0xff, 0xd8, 0xff]), 'x.jpg')
    ).rejects.toMatchObject({ name: 'LubeLoggerError' });
  });

  it('addGasRecord with files sends the JSON variant (camelCase, nested files)', async () => {
    let observedCt = '';
    let observedBody: Record<string, unknown> = {};
    server.use(
      http.post(`${BASE}/api/vehicle/gasrecords/add`, async ({ request }) => {
        observedCt = request.headers.get('content-type') ?? '';
        observedBody = (await request.json()) as Record<string, unknown>;
        return HttpResponse.json({ success: true, message: 'Gas Record Added' });
      })
    );
    await client().addGasRecord(
      1,
      {
        date: '2026-05-29',
        odometer: '87432',
        fuelconsumed: '11.200',
        isfilltofull: 'true',
        missedfuelup: 'false',
        cost: '42.18',
        notes: 'n',
        tags: ''
      },
      [{ name: 'pump-87432mi.jpg', location: '/documents/abc.jpg', isPending: false }]
    );
    expect(observedCt).toContain('application/json');
    expect(observedBody).toMatchObject({
      date: '2026-05-29',
      odometer: '87432',
      fuelConsumed: '11.200',
      cost: '42.18',
      isFillToFull: 'true',
      missedFuelUp: 'false',
      notes: 'n',
      tags: '',
      files: [{ name: 'pump-87432mi.jpg', location: '/documents/abc.jpg', isPending: false }]
    });
  });

  it('addGasRecord without files keeps the flat multipart path', async () => {
    let observedCt = '';
    server.use(
      http.post(`${BASE}/api/vehicle/gasrecords/add`, async ({ request }) => {
        observedCt = request.headers.get('content-type') ?? '';
        await request.formData();
        return HttpResponse.text('OK');
      })
    );
    await client().addGasRecord(1, {
      date: '2026-05-29',
      odometer: '87432',
      fuelconsumed: '11.200',
      isfilltofull: 'true',
      missedfuelup: 'false',
      cost: '42.18'
    });
    expect(observedCt).toContain('multipart/form-data');
  });
});

interface CapturedRec {
  level: string;
  msg: string;
  ctx: Record<string, unknown>;
}
function captureLogger(): { logger: Logger; recs: CapturedRec[] } {
  const recs: CapturedRec[] = [];
  function mk(): Logger {
    const log = (level: string) => (msg: string, ctx?: Record<string, unknown>) =>
      void recs.push({ level, msg, ctx: ctx ?? {} });
    return {
      debug: log('debug') as Logger['debug'],
      info: log('info') as Logger['info'],
      warn: log('warn') as Logger['warn'],
      error: log('error') as Logger['error'],
      child: () => mk()
    };
  }
  return { logger: mk(), recs };
}

describe('LubeLoggerClient — logging', () => {
  it('emits one debug record per request at start', async () => {
    server.use(http.get(`${BASE}/api/vehicles`, () => HttpResponse.json([])));
    const { logger, recs } = captureLogger();
    await new LubeLoggerClient({ baseUrl: BASE, apiKey: KEY, logger }).listVehicles();
    const debugs = recs.filter((r) => r.level === 'debug');
    expect(debugs).toHaveLength(1);
    expect(debugs[0].msg).toBe('lubelogger request');
    expect(debugs[0].ctx.upstream_method).toBe('GET');
    expect(debugs[0].ctx.upstream_path).toBe('/api/vehicles');
  });

  it('emits one warn record on non-OK upstream response', async () => {
    server.use(
      http.get(`${BASE}/api/vehicles`, () => new HttpResponse('not authorized', { status: 401 }))
    );
    const { logger, recs } = captureLogger();
    const client = new LubeLoggerClient({ baseUrl: BASE, apiKey: KEY, logger });
    await expect(client.listVehicles()).rejects.toMatchObject({ name: 'LubeLoggerError' });
    const warns = recs.filter((r) => r.level === 'warn');
    expect(warns).toHaveLength(1);
    expect(warns[0].msg).toBe('lubelogger non-ok');
    expect(warns[0].ctx.upstream_status).toBe(401);
    expect(warns[0].ctx.upstream_body_preview).toContain('not authorized');
  });

  it('emits one error record on network failure', async () => {
    const { logger, recs } = captureLogger();
    const failFetch: typeof fetch = () => Promise.reject(new TypeError('ECONNREFUSED'));
    const client = new LubeLoggerClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: failFetch,
      logger
    });
    await expect(client.listVehicles()).rejects.toThrow('ECONNREFUSED');
    const errors = recs.filter((r) => r.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].msg).toBe('lubelogger fetch failed');
    expect(errors[0].ctx.upstream_method).toBe('GET');
    expect(errors[0].ctx.upstream_path).toBe('/api/vehicles');
    const errCtx = errors[0].ctx.err as Record<string, unknown> | undefined;
    expect(errCtx?.message).toBe('ECONNREFUSED');
  });

  it('emits one error record on AbortSignal timeout', async () => {
    const { logger, recs } = captureLogger();
    const slowFetch: typeof fetch = (_u, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal;
        if (signal) {
          signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')));
        }
      });
    const client = new LubeLoggerClient({
      baseUrl: BASE,
      apiKey: KEY,
      fetchImpl: slowFetch,
      timeoutMs: 10,
      logger
    });
    await expect(client.listVehicles()).rejects.toThrow();
    const errors = recs.filter((r) => r.level === 'error');
    expect(errors).toHaveLength(1);
    expect(errors[0].msg).toBe('lubelogger timeout');
    expect(errors[0].ctx.timeout_ms).toBe(10);
  });

  it('client works without a logger (no-op)', async () => {
    server.use(http.get(`${BASE}/api/vehicles`, () => HttpResponse.json([])));
    const client = new LubeLoggerClient({ baseUrl: BASE, apiKey: KEY });
    await expect(client.listVehicles()).resolves.toEqual([]);
  });
});

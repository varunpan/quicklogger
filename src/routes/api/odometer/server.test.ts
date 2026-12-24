// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll, afterEach, beforeEach } from 'vitest';
import { setupServer } from 'msw/node';
import { http, HttpResponse, delay } from 'msw';
import { POST, _resetForTests, _initialOdometerFor, _findReplayMatch } from './+server';
import type { OdometerRecord } from '#lib/server/lubelogger.ts';
import { loadEnv } from '#lib/server/env.ts';

const upstream = setupServer();
beforeAll(() => upstream.listen({ onUnhandledRequest: 'error' }));
afterEach(() => upstream.resetHandlers());
afterAll(() => upstream.close());
beforeEach(() => _resetForTests());

beforeAll(() => {
  process.env.LUBELOGGER_URL = 'http://lubelog:8080';
  process.env.LUBELOGGER_API_KEY = 'k';
});

const noopLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
  child() {
    return this;
  }
} as unknown as import('#lib/server/logger.ts').Logger;

function postEvent(body: unknown, headers: Record<string, string> = {}) {
  const request = new Request('http://localhost/api/odometer', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body)
  });
  return { request, locals: { logger: noopLogger, requestId: 't' } } as unknown as Parameters<
    typeof POST
  >[0];
}

/** Multipart submit: `payload` is the JSON string part (a string is sent
 *  as-is; `undefined` leaves the part out), `odometerImage` the photo. */
function postMultipart(
  payload: unknown,
  image?: Uint8Array | Blob,
  headers: Record<string, string> = {}
) {
  const fd = new FormData();
  if (payload !== undefined)
    fd.set('payload', typeof payload === 'string' ? payload : JSON.stringify(payload));
  if (image !== undefined)
    fd.set(
      'odometerImage',
      image instanceof Blob ? image : new Blob([new Uint8Array(image)], { type: 'image/jpeg' }),
      'odometer.jpg'
    );
  const request = new Request('http://localhost/api/odometer', {
    method: 'POST',
    headers,
    body: fd
  });
  return { request, locals: { logger: noopLogger, requestId: 't' } } as unknown as Parameters<
    typeof POST
  >[0];
}

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array(64).fill(0)]);

let seq = 0;
const valid = (over: Record<string, unknown> = {}) => ({
  vehicleId: 3,
  date: '2026-11-12',
  odometer: 45320,
  equipmentIds: [7],
  clientSubmissionId: `c-${++seq}`,
  ...over
});

const RECORDS = 'http://lubelog:8080/api/vehicle/odometerrecords';
const ADD = 'http://lubelog:8080/api/vehicle/odometerrecords/add';
const EQUIPMENT = 'http://lubelog:8080/api/vehicle/equipmentrecords';
const UPLOAD = 'http://lubelog:8080/api/documents/upload';
const PHOTO_WARNING = 'one or more photos could not be attached';

const rec = (over: Partial<Record<string, unknown>> = {}) => ({
  id: 1,
  vehicleId: 3,
  date: '2026-11-11',
  initialOdometer: 45000,
  odometer: 45100,
  equipmentRecordId: '',
  notes: '',
  ...over
});

/** Stub the records GET and capture what the add POST receives. */
function stubUpstream(records: unknown[] = [rec()]) {
  const posted: Record<string, string>[] = [];
  upstream.use(
    http.get(RECORDS, () => HttpResponse.json(records)),
    http.post(ADD, async ({ request }) => {
      posted.push((await request.json()) as Record<string, string>);
      return HttpResponse.json({ success: true, additionalData: { recordId: 99 } });
    })
  );
  return posted;
}

describe('POST /api/odometer', () => {
  it('writes the reading with the trip start, equipment ids and trimmed notes', async () => {
    const posted = stubUpstream();
    const res = await POST(postEvent(valid({ equipmentIds: [7, 8, 7], notes: ' trail ' })));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recordId: 99 });
    expect(posted[0]).toMatchObject({
      date: '2026-11-12',
      initialOdometer: '45100',
      odometer: '45320',
      notes: 'trail',
      equipmentRecordId: '7 8'
    });
  });

  it.each([
    [{ vehicleId: 0 }, 'invalid vehicleId'],
    [{ date: '11/12/2026' }, 'invalid date'],
    [{ odometer: 12.5 }, 'odometer must be a whole number'],
    [{ odometer: -1 }, 'odometer must be a whole number'],
    [{ equipmentIds: ['7'] }, 'invalid equipmentIds'],
    [{ clientSubmissionId: '' }, 'invalid clientSubmissionId'],
    [{ clientSubmissionId: 5 }, 'invalid clientSubmissionId']
  ])('rejects bad input %#', async (over, error) => {
    const res = await POST(postEvent(valid(over)));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
  });

  it('rejects a non-JSON body', async () => {
    expect((await POST(postEvent('nope'))).status).toBe(400);
  });

  it('rejects an oversized advertised Content-Length with 413 before parsing (shared helper, review #14)', async () => {
    const res = await POST(postEvent(valid(), { 'content-length': String(1024 * 1024) }));
    expect(res.status).toBe(413);
  });

  it('returns 503 and writes nothing when the records pre-check fails', async () => {
    let posted = false;
    upstream.use(
      http.get(RECORDS, () => new HttpResponse('down', { status: 500 })),
      http.post(ADD, () => {
        posted = true;
        return HttpResponse.json({ success: true });
      })
    );
    expect((await POST(postEvent(valid()))).status).toBe(503);
    expect(posted).toBe(false);
  });

  it.each([
    // Revoked key / no access to the vehicle: a retry can't succeed, so pass
    // it through and let a queued row fail at once (N2).
    [401, 401],
    [403, 403],
    // Anything else is uncertain — e.g. a reverse proxy's 404 / 408 / 429
    // while LubeLogger restarts — so "retry later", never a permanent fail (L3).
    [404, 503],
    [408, 503],
    [429, 503]
  ])(
    'a %i from the records pre-check returns %i and writes nothing',
    async (upstreamStatus, expected) => {
      let posted = false;
      upstream.use(
        http.get(RECORDS, () => HttpResponse.json({ success: false }, { status: upstreamStatus })),
        http.post(ADD, () => {
          posted = true;
          return HttpResponse.json({ success: true });
        })
      );
      const res = await POST(postEvent(valid()));
      expect(res.status).toBe(expected);
      expect(posted).toBe(false);
    }
  );

  it('a 404 from the equipment pre-check is also "retry later" (L3)', async () => {
    let posted = false;
    upstream.use(
      http.get(RECORDS, () => HttpResponse.json([rec()])),
      http.get(EQUIPMENT, () => new HttpResponse('Not Found', { status: 404 })),
      http.post(ADD, () => {
        posted = true;
        return HttpResponse.json({ success: true });
      })
    );
    const res = await POST(postEvent(valid({ equipmentIds: [], includeEquipped: true })));
    expect(res.status).toBe(503);
    expect(posted).toBe(false);
  });

  it('passes an upstream 4xx through and maps a 5xx to 502', async () => {
    upstream.use(
      http.get(RECORDS, () => HttpResponse.json([])),
      http.post(ADD, () => HttpResponse.json({ success: false }, { status: 400 }))
    );
    expect((await POST(postEvent(valid()))).status).toBe(400);
    upstream.use(http.post(ADD, () => new HttpResponse('boom', { status: 500 })));
    expect((await POST(postEvent(valid()))).status).toBe(502);
  });

  describe('trip start (review #5)', () => {
    it('uses the previous record by date, not the highest one', async () => {
      // A later-dated, higher record (the noon fill-up's auto-insert) already
      // exists; LubeLogger's blank-initial default would credit 45320−45400.
      const posted = stubUpstream([
        rec({ id: 1, date: '2026-11-11', odometer: 45100 }),
        rec({ id: 2, date: '2026-11-13', odometer: 45400 })
      ]);
      await POST(postEvent(valid()));
      expect(posted[0].initialOdometer).toBe('45100');
    });

    it('a same-reading record that already carries the trailer → zero-length record (N1)', async () => {
      // Trailer marked equipped + auto-insert: the fill-up at 45,320 already
      // credited 45,100 → 45,320 to the trailer.
      const posted = stubUpstream([
        rec({ id: 1, date: '2026-11-11', odometer: 45100 }),
        rec({ id: 2, date: '2026-11-12', odometer: 45320, equipmentRecordId: '7' })
      ]);
      await POST(postEvent(valid()));
      expect(posted[0]).toMatchObject({ initialOdometer: '45320', equipmentRecordId: '7' });
    });

    it('re-logging the same reading with the trailer ticked credits it nothing (live UAT)', async () => {
      // Logged 45,300 without the trailer, then again with it ticked: the
      // trailer must not get the truck's solo miles before 45,300.
      const posted = stubUpstream([
        rec({ id: 1, date: '2026-11-10', odometer: 45000 }),
        rec({ id: 2, date: '2026-11-15', odometer: 45300 })
      ]);
      await POST(postEvent(valid({ date: '2026-11-15', odometer: 45300 })));
      expect(posted[0]).toMatchObject({ initialOdometer: '45300', equipmentRecordId: '7' });
    });

    it('uses the reading itself when nothing precedes it', async () => {
      const posted = stubUpstream([]);
      await POST(postEvent(valid()));
      expect(posted[0].initialOdometer).toBe('45320');
    });
  });

  describe('includeEquipped (review #9)', () => {
    it("adds LubeLogger's equipped items to the written ids", async () => {
      const posted = stubUpstream();
      upstream.use(
        http.get(EQUIPMENT, () =>
          HttpResponse.json([
            { id: '7', description: 'Trailer', isEquipped: 'True', distanceTraveled: '0' },
            { id: '9', description: 'Tent', isEquipped: 'False', distanceTraveled: '0' }
          ])
        )
      );
      await POST(postEvent(valid({ equipmentIds: [], includeEquipped: true })));
      expect(posted[0].equipmentRecordId).toBe('7');
    });

    it('ignores a non-boolean includeEquipped (no equipment GET)', async () => {
      stubUpstream();
      // onUnhandledRequest: 'error' fails the test if the equipment GET happens.
      const res = await POST(postEvent(valid({ includeEquipped: 'yes' })));
      expect(res.status).toBe(200);
    });
  });

  describe('duplicate guard (review #3)', () => {
    it('a replay arriving while the original write is in flight shares its result', async () => {
      let adds = 0;
      upstream.use(
        http.get(RECORDS, () => HttpResponse.json([])),
        http.post(ADD, async () => {
          adds++;
          await delay(50); // LubeLogger slow to answer
          return HttpResponse.json({ success: true, additionalData: { recordId: 7 } });
        })
      );
      const body = valid();
      const [a, b] = await Promise.all([
        POST(postEvent(body)),
        POST(postEvent({ ...body, queueReplay: true }))
      ]);
      expect(adds).toBe(1);
      expect(await a.json()).toEqual({ ok: true, recordId: 7 });
      expect(await b.json()).toEqual({ ok: true, recordId: 7 });
    });

    it('a failed write is not cached, so a retry reaches upstream', async () => {
      upstream.use(
        http.get(RECORDS, () => HttpResponse.json([])),
        http.post(ADD, () => new HttpResponse('boom', { status: 500 }))
      );
      const body = valid();
      expect((await POST(postEvent(body))).status).toBe(502);
      const posted = stubUpstream([]);
      expect((await POST(postEvent(body))).status).toBe(200);
      expect(posted).toHaveLength(1);
    });
  });

  describe('queueReplay dedupe', () => {
    it('skips the write when the identical reading is upstream', async () => {
      const posted = stubUpstream([
        rec({ id: 41, date: '2026-11-12', odometer: 45320, equipmentRecordId: '7' })
      ]);
      const res = await POST(postEvent(valid({ queueReplay: true })));
      expect(await res.json()).toEqual({ ok: true, recordId: 41, deduped: true });
      expect(posted).toHaveLength(0);
    });

    it('writes when a same-date same-odometer record has different equipment (review #2)', async () => {
      // LubeLogger auto-inserted this for a fill-up, without the trailer: not
      // a match, so the reading is written (not dropped as a duplicate). It's
      // a zero-length trip — that leg is the fill-up record's.
      const posted = stubUpstream([
        rec({ id: 1, date: '2026-11-11', odometer: 45100 }),
        rec({ id: 41, date: '2026-11-12', odometer: 45320, equipmentRecordId: '' })
      ]);
      const res = await POST(postEvent(valid({ queueReplay: true })));
      expect(await res.json()).toEqual({ ok: true, recordId: 99 });
      expect(posted[0]).toMatchObject({ initialOdometer: '45320', equipmentRecordId: '7' });
    });

    it('includeEquipped: matches a landed original even if the equipped set changed since (N6)', async () => {
      // The original landed with trailer 7 (equipped then); 7 was unequipped
      // and 9 equipped before the replay ran.
      const posted = stubUpstream([
        rec({ id: 41, date: '2026-11-12', odometer: 45320, equipmentRecordId: '7' })
      ]);
      upstream.use(
        http.get(EQUIPMENT, () =>
          HttpResponse.json([
            { id: '7', description: 'Trailer', isEquipped: 'False', distanceTraveled: '0' },
            { id: '9', description: 'Rack', isEquipped: 'True', distanceTraveled: '0' }
          ])
        )
      );
      const res = await POST(
        postEvent(valid({ equipmentIds: [], includeEquipped: true, queueReplay: true }))
      );
      expect(await res.json()).toEqual({ ok: true, recordId: 41, deduped: true });
      expect(posted).toHaveLength(0);
    });

    it('writes when only the notes differ', async () => {
      const posted = stubUpstream([
        rec({ id: 41, date: '2026-11-12', odometer: 45320, equipmentRecordId: '7', notes: 'x' })
      ]);
      await POST(postEvent(valid({ queueReplay: true })));
      expect(posted).toHaveLength(1);
    });
  });
});

const EQUIP_RAW = {
  id: 7,
  vehicleId: 3,
  description: 'Trailer',
  isEquipped: false,
  distanceTraveled: 0,
  notes: 'keep me',
  tags: 'x',
  extraFields: [],
  files: []
};

/** Equip / Unequip upstream: records, equipment list, add and the flag PUT,
 *  recording the order the writes happen in and what they carried. */
function stubEquip(opts: { putStatus?: number } = {}) {
  const order: string[] = [];
  const adds: Record<string, unknown>[] = [];
  const puts: Record<string, unknown>[] = [];
  upstream.use(
    http.get(RECORDS, () => HttpResponse.json([rec()])),
    http.post(ADD, async ({ request }) => {
      order.push('add');
      adds.push((await request.json()) as Record<string, unknown>);
      return HttpResponse.json({ success: true, additionalData: { recordId: 50 } });
    }),
    http.get(EQUIPMENT, () => HttpResponse.json([EQUIP_RAW])),
    http.put('http://lubelog:8080/api/vehicle/equipmentrecords/update', async ({ request }) => {
      order.push('put');
      puts.push((await request.json()) as Record<string, unknown>);
      return opts.putStatus
        ? new HttpResponse('boom', { status: opts.putStatus })
        : HttpResponse.json({ success: true });
    })
  );
  return { order, adds, puts };
}

/** The documents upload: records the part's filename (and the call, in
 *  `order` when given), answering with the one-entry array LubeLogger sends. */
function stubUpload(order: string[] = []) {
  const names: string[] = [];
  upstream.use(
    http.post(UPLOAD, async ({ request }) => {
      order.push('upload');
      const f = (await request.formData()).get('documents');
      names.push(f instanceof File ? f.name : '');
      return HttpResponse.json([
        { name: names.at(-1), location: '/documents/u.jpg', isPending: false }
      ]);
    })
  );
  return names;
}

describe('POST /api/odometer — Equip / Unequip (setEquipped)', () => {
  it('writes the reading, then sets Equipped (keeping the rest of the record)', async () => {
    const { order, puts } = stubEquip();
    const res = await POST(
      postEvent(valid({ equipmentIds: [], setEquipped: { equipmentId: 7, equipped: true } }))
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      recordId: 50,
      equipment: { id: 7, description: 'Trailer', isEquipped: true, distanceTraveled: 0 }
    });
    expect(order).toEqual(['add', 'put']);
    expect(puts[0]).toMatchObject({ id: '7', isEquipped: 'True', notes: 'keep me', tags: 'x' });
  });

  it('if the flag fails with a 5xx after the reading landed, returns 502 so the queue retries', async () => {
    const { order } = stubEquip({ putStatus: 500 });
    const res = await POST(
      postEvent(valid({ equipmentIds: [], setEquipped: { equipmentId: 7, equipped: true } }))
    );
    expect(res.status).toBe(502);
    expect(order).toEqual(['add', 'put']);
  });

  it('refuses an item that is not on the vehicle with a 404, before writing anything (L1)', async () => {
    const { order } = stubEquip();
    const res = await POST(
      postEvent(valid({ equipmentIds: [], setEquipped: { equipmentId: 9, equipped: true } }))
    );
    expect(res.status).toBe(404);
    expect(order).toEqual([]); // no reading written, no flag touched
  });

  it('if LubeLogger refuses the flag (4xx) after the reading landed, still 200 with equipmentError (L1)', async () => {
    // The reading is in LubeLogger: a 4xx here would show "Submission
    // rejected" (and fail a queued row) for a reading that was logged.
    const { order } = stubEquip({ putStatus: 400 });
    const res = await POST(
      postEvent(valid({ equipmentIds: [], setEquipped: { equipmentId: 7, equipped: true } }))
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, recordId: 50 });
    expect(body.equipmentError).toMatch(/400/);
    expect(body.equipment).toBeUndefined();
    expect(order).toEqual(['add', 'put']);
  });

  it('a deduped replay whose flag is refused (4xx) is still 200, with equipmentError (L1)', async () => {
    upstream.use(
      http.get(RECORDS, () =>
        HttpResponse.json([
          rec({ id: 41, date: '2026-11-12', odometer: 45320, notes: 'Equipped Trailer' })
        ])
      ),
      http.get(EQUIPMENT, () => HttpResponse.json([EQUIP_RAW])),
      http.put('http://lubelog:8080/api/vehicle/equipmentrecords/update', () =>
        HttpResponse.json({ success: false, message: 'Access Denied' })
      )
    );
    const res = await POST(
      postEvent(
        valid({
          equipmentIds: [],
          notes: 'Equipped Trailer',
          setEquipped: { equipmentId: 7, equipped: true },
          queueReplay: true
        })
      )
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, recordId: 41, deduped: true });
    expect(body.equipmentError).toMatch(/Access Denied/);
  });

  it('a replay whose reading already landed skips the write and just sets the flag', async () => {
    const order: string[] = [];
    upstream.use(
      http.get(RECORDS, () =>
        HttpResponse.json([
          rec({
            id: 41,
            date: '2026-11-12',
            odometer: 45320,
            equipmentRecordId: '',
            notes: 'Equipped Trailer'
          })
        ])
      ),
      http.post(ADD, () => {
        order.push('add');
        return HttpResponse.json({ success: true });
      }),
      http.get(EQUIPMENT, () => HttpResponse.json([EQUIP_RAW])),
      http.put('http://lubelog:8080/api/vehicle/equipmentrecords/update', () => {
        order.push('put');
        return HttpResponse.json({ success: true });
      })
    );
    const res = await POST(
      postEvent(
        valid({
          equipmentIds: [],
          notes: 'Equipped Trailer',
          setEquipped: { equipmentId: 7, equipped: true },
          queueReplay: true
        })
      )
    );
    expect(await res.json()).toMatchObject({ ok: true, recordId: 41, deduped: true });
    expect(order).toEqual(['put']);
  });

  it.each([[{ equipmentId: 0, equipped: true }], [{ equipmentId: 7, equipped: 'yes' }], [null]])(
    'rejects an invalid setEquipped %#',
    async (setEquipped) => {
      const res = await POST(postEvent(valid({ setEquipped })));
      expect(res.status).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid setEquipped' });
    }
  );
});

describe('POST /api/odometer — photo (multipart)', () => {
  const ATTACHED = [
    { name: 'odometer-45320mi.jpg', location: '/documents/u.jpg', isPending: false }
  ];

  /** A valid payload JSON of exactly `n` characters (padded through notes). */
  function payloadOfLength(n: number): string {
    const body = valid({ notes: '' });
    const pad = n - JSON.stringify(body).length;
    return JSON.stringify({ ...body, notes: 'x'.repeat(pad) });
  }

  it('uploads the photo, then writes the reading with it attached', async () => {
    const posted = stubUpstream();
    const names = stubUpload();
    const res = await POST(postMultipart(valid(), JPEG));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recordId: 99 });
    expect(names).toEqual(['odometer-45320mi.jpg']);
    expect(posted[0]).toMatchObject({
      odometer: '45320',
      equipmentRecordId: '7',
      files: ATTACHED
    });
  });

  it.each([
    ['no part', undefined],
    ['an empty part', new Uint8Array(0)]
  ])('a multipart without odometerImage writes text-only (%s)', async (_label, image) => {
    const posted = stubUpstream();
    const names = stubUpload();
    const res = await POST(postMultipart(valid(), image));
    expect(await res.json()).toEqual({ ok: true, recordId: 99 });
    expect(names).toEqual([]);
    expect('files' in posted[0]).toBe(false);
  });

  it('upload fails (503) → reading still written without files, 200 with photoWarning', async () => {
    const posted = stubUpstream();
    upstream.use(http.post(UPLOAD, () => new HttpResponse('down', { status: 503 })));
    const res = await POST(postMultipart(valid(), JPEG));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recordId: 99, photoWarning: PHOTO_WARNING });
    expect(posted).toHaveLength(1);
    expect('files' in posted[0]).toBe(false);
  });

  it("bytes that aren't an image → no upload, reading written, photoWarning", async () => {
    const posted = stubUpstream();
    const names = stubUpload();
    const res = await POST(postMultipart(valid(), new TextEncoder().encode('not an image')));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, recordId: 99, photoWarning: PHOTO_WARNING });
    expect(names).toEqual([]);
    expect(posted).toHaveLength(1);
    expect('files' in posted[0]).toBe(false);
  });

  it('an image over OCR_MAX_IMAGE_MB → no upload, reading written, photoWarning', async () => {
    process.env.OCR_MAX_IMAGE_MB = '1';
    try {
      const posted = stubUpstream();
      const names = stubUpload();
      const big = new Uint8Array(1024 * 1024 + 1);
      big.set([0xff, 0xd8, 0xff, 0xe0]);
      const res = await POST(postMultipart(valid(), big));
      expect(await res.json()).toEqual({ ok: true, recordId: 99, photoWarning: PHOTO_WARNING });
      expect(names).toEqual([]);
      expect(posted).toHaveLength(1);
    } finally {
      delete process.env.OCR_MAX_IMAGE_MB;
    }
  });

  it('Equip with a photo: uploads, writes with files, then sets Equipped', async () => {
    const { order, adds } = stubEquip();
    stubUpload(order);
    const res = await POST(
      postMultipart(
        valid({ equipmentIds: [], setEquipped: { equipmentId: 7, equipped: true } }),
        JPEG
      )
    );
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      recordId: 50,
      equipment: { id: 7, description: 'Trailer', isEquipped: true, distanceTraveled: 0 }
    });
    expect(order).toEqual(['upload', 'add', 'put']);
    expect(adds[0].files).toEqual(ATTACHED);
  });

  it('Equip with a photo on an item not on the vehicle → 404 and nothing uploaded or written', async () => {
    const { order } = stubEquip();
    stubUpload(order);
    const res = await POST(
      postMultipart(
        valid({ equipmentIds: [], setEquipped: { equipmentId: 9, equipped: true } }),
        JPEG
      )
    );
    expect(res.status).toBe(404);
    expect(order).toEqual([]);
  });

  it('a deduped replay with a photo uploads nothing', async () => {
    const posted = stubUpstream([
      rec({ id: 41, date: '2026-11-12', odometer: 45320, equipmentRecordId: '7' })
    ]);
    const names = stubUpload();
    const res = await POST(postMultipart(valid({ queueReplay: true }), JPEG));
    expect(await res.json()).toEqual({ ok: true, recordId: 41, deduped: true });
    expect(names).toEqual([]);
    expect(posted).toHaveLength(0);
  });

  it.each([
    ['no payload part', undefined, 'missing payload'],
    ['payload not JSON', '{oops', 'invalid payload JSON'],
    ['payload of 16 KiB + 1 characters', payloadOfLength(16 * 1024 + 1), 'payload too large'],
    ['payload fails _validate', valid({ odometer: -1 }), 'odometer must be a whole number']
  ])('rejects malformed multipart: %s', async (_label, payload, error) => {
    const names = stubUpload();
    const res = await POST(postMultipart(payload, JPEG));
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error });
    expect(names).toEqual([]);
  });

  it('rejects a multipart body that does not parse', async () => {
    const request = new Request('http://localhost/api/odometer', {
      method: 'POST',
      headers: { 'content-type': 'multipart/form-data; boundary=x' },
      body: 'not multipart at all'
    });
    const res = await POST({ request, locals: { logger: noopLogger } } as unknown as Parameters<
      typeof POST
    >[0]);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: 'invalid multipart body' });
  });

  it('an oversized advertised multipart Content-Length is 413', async () => {
    const cap = loadEnv().ocrMaxImageBytes + 16 * 1024 + 64 * 1024;
    const res = await POST(
      postMultipart(valid(), JPEG, {
        'content-type': 'multipart/form-data; boundary=x',
        'content-length': String(Number.MAX_SAFE_INTEGER)
      })
    );
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: `request body must be <= ${cap} bytes` });
  });

  it('a multipart Content-Length over the JSON cap but within the photo cap goes through', async () => {
    stubUpstream();
    stubUpload();
    const res = await POST(postMultipart(valid(), JPEG, { 'content-length': String(1024 * 1024) }));
    expect(res.status).toBe(200);
  });

  it('skips the multipart cap when the env cannot load (the submit reports its own 500)', async () => {
    process.env.FX_PROVIDERS = 'bogus';
    try {
      const res = await POST(
        postMultipart(valid(), JPEG, { 'content-length': String(Number.MAX_SAFE_INTEGER) })
      );
      expect(res.status).toBe(500);
    } finally {
      delete process.env.FX_PROVIDERS;
    }
  });

  it('a JSON body keeps its 16 KiB cap', async () => {
    const res = await POST(postEvent(valid(), { 'content-length': String(16 * 1024 + 1) }));
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: 'request body must be <= 16384 bytes' });
  });
});

describe('_initialOdometerFor', () => {
  const r = (date: string, odometer: number): OdometerRecord => ({
    id: odometer,
    date,
    initialOdometer: 0,
    odometer,
    equipmentIds: [],
    notes: ''
  });

  it('a record at the same date + odometer counts as before (zero-length trip)', () => {
    expect(_initialOdometerFor([r('2026-11-12', 45320)], '2026-11-12', 45320)).toBe(45320);
  });

  it('orders by date, then odometer, like LubeLogger recalculate', () => {
    const records = [r('2026-11-10', 45000), r('2026-11-12', 45200), r('2026-11-12', 45400)];
    expect(_initialOdometerFor(records, '2026-11-12', 45320)).toBe(45200);
  });

  it('never returns more than the reading (no negative distance)', () => {
    expect(_initialOdometerFor([r('2026-11-01', 50000)], '2026-11-12', 45320)).toBe(45320);
  });
});

describe('_findReplayMatch', () => {
  const rec2 = (ids: number[], notes = ''): OdometerRecord => ({
    id: 1,
    date: '2026-11-12',
    initialOdometer: 0,
    odometer: 45320,
    equipmentIds: ids,
    notes
  });
  const want = { date: '2026-11-12', odometer: 45320, requiredIds: [7, 8], notes: 'trail' };

  it('matches regardless of equipment order or trailing whitespace', () => {
    expect(_findReplayMatch([rec2([8, 7], 'trail ')], want)?.id).toBe(1);
  });

  it('does not match when a required item is missing at that reading', () => {
    expect(_findReplayMatch([rec2([7], 'trail')], want)).toBeUndefined();
  });

  it('does not match a record with different notes', () => {
    expect(_findReplayMatch([rec2([7, 8], 'other')], want)).toBeUndefined();
  });
});

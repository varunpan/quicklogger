import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Queue, OdometerQueue } from './idb';
import { syncQueue } from './sync-queue';
import type { FuelSubmissionInput } from '#lib/shared/types.ts';

const baseInput: FuelSubmissionInput = {
  vehicleId: 1,
  date: '2026-05-07',
  odometer: 87432,
  volume: 50,
  volumeUnit: 'L',
  cost: 65,
  currency: 'CAD',
  isFillToFull: true,
  missedFuelup: false,
  clientSubmissionId: '00000000-0000-0000-0000-000000000001'
};

describe('syncQueue', () => {
  let dbName: string;
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dbName = `sync-${Math.random()}`;
    realFetch = globalThis.fetch;
    localStorage.clear(); // the prune bound falls back to the stored pref
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('replays a queued entry once and marks it synced on a 2xx', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
  });

  it('does not replay the same entry twice when triggered concurrently', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    // Hold each replay in-flight so a second, concurrent run would overlap it
    // (the iOS focus + visibilitychange double-fire) if nothing guarded it.
    const fetchMock = vi.fn(async () => {
      await new Promise((r) => setTimeout(r, 10));
      return new Response(null, { status: 200 });
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await Promise.all([syncQueue(dbName), syncQueue(dbName)]);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const synced = (await q.list()).filter((e) => e.status === 'synced');
    expect(synced).toHaveLength(1);
  });

  it('marks an entry failed on a 4xx', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    globalThis.fetch = vi.fn(
      async () => new Response('bad', { status: 422 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('failed');
    expect(entry.lastError).toBe('422');
  });

  it('leaves an entry queued on a 5xx for the next trigger', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    globalThis.fetch = vi.fn(
      async () => new Response('boom', { status: 503 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('queued');
    expect(entry.attempts).toBe(1);
  });

  it('does not consume an attempt on a network error (entry stays queued)', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);
    await syncQueue(dbName); // a second offline resume must not advance the counter either

    const [entry] = await q.list();
    expect(entry.status).toBe('queued');
    expect(entry.attempts).toBe(0);
  });

  it('transitions a capped entry to failed instead of silently skipping it', async () => {
    const q = await Queue.open(dbName);
    const id = await q.enqueue(baseInput);
    for (let i = 0; i < 5; i++) await q.incrementAttempts(id);
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).not.toHaveBeenCalled();
    const [entry] = await q.list();
    expect(entry.status).toBe('failed');
    expect(entry.lastError).toBe('max attempts');
  });

  it('continues to the next entry after a 4xx on the first', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    await q.enqueue({ ...baseInput, clientSubmissionId: '00000000-0000-0000-0000-000000000002' });
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response('bad', { status: 422 }))
      .mockResolvedValueOnce(new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const entries = await q.list();
    expect(entries.map((e) => e.status)).toEqual(['failed', 'synced']);
  });

  it('prunes synced rows to the configured cap per vehicle, leaving other statuses alone', async () => {
    const q = await Queue.open(dbName);
    for (let i = 0; i < 7; i++) await q.enqueue(baseInput, 'synced'); // vehicle 1
    await q.enqueue({ ...baseInput, vehicleId: 2 }, 'synced');
    const failedId = await q.enqueue(baseInput);
    await q.markFailed(failedId, '422');
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 200 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName, 5);

    const entries = await q.list();
    const v1Synced = entries.filter((e) => e.status === 'synced' && e.input.vehicleId === 1);
    expect(v1Synced).toHaveLength(5);
    // Newest survive: ids auto-increment, so the first two enqueued are gone.
    expect(Math.min(...v1Synced.map((e) => e.id))).toBe(3);
    expect(entries.filter((e) => e.input.vehicleId === 2)).toHaveLength(1);
    expect(entries.filter((e) => e.status === 'failed')).toHaveLength(1);
  });

  it('keeps synced rows up to the 200 default when no cap is passed and no pref is stored', async () => {
    const q = await Queue.open(dbName);
    for (let i = 0; i < 7; i++) await q.enqueue(baseInput, 'synced');
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 200 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName); // the old hardcoded 5 would have pruned two of these

    expect((await q.list()).filter((e) => e.status === 'synced')).toHaveLength(7);
  });

  it('falls back to the historyKeepPerVehicle pref when no cap is passed (window context)', async () => {
    localStorage.setItem('quicklogger.prefs', JSON.stringify({ historyKeepPerVehicle: 3 }));
    const q = await Queue.open(dbName);
    for (let i = 0; i < 7; i++) await q.enqueue(baseInput, 'synced');
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 200 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect((await q.list()).filter((e) => e.status === 'synced')).toHaveLength(3);
  });

  it('a garbage cap (message and stored pref) falls back to the 200 default', async () => {
    // Both sources unusable: a NaN riding the message and a non-numeric pref.
    localStorage.setItem('quicklogger.prefs', JSON.stringify({ historyKeepPerVehicle: 'lots' }));
    const q = await Queue.open(dbName);
    for (let i = 0; i < 7; i++) await q.enqueue(baseInput, 'synced');
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 200 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName, Number.NaN);

    expect((await q.list()).filter((e) => e.status === 'synced')).toHaveLength(7);
  });

  it('persists the converted snapshot using the currency from the 2xx JSON body', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    // A non-USD instance currency: proves the snapshot reads `submitted.currency`
    // from the response body and is NOT the old 'USD' fallback. The service
    // worker has no localStorage, so the currency must come from the body — the
    // regression guard for issue #57.
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            submitted: { volume: 11.2, volumeUnit: 'gal', cost: 47.92, currency: 'CAD' }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
    expect(entry.converted).toEqual({ cost: 47.92, currency: 'CAD' });
  });

  it('omits the snapshot when the 2xx body has a cost but no currency', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    // Both cost and currency are required to build a snapshot; a body missing
    // currency advances the row to 'synced' without a converted half rather
    // than guessing the currency.
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ ok: true, submitted: { volume: 11.2, volumeUnit: 'gal', cost: 47.92 } }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' }
          }
        )
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
    expect(entry.converted).toBeUndefined();
  });

  it('still syncs (no snapshot) when the 2xx body is not parseable', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    globalThis.fetch = vi.fn(
      async () => new Response(null, { status: 200 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
    expect(entry.converted).toBeUndefined();
  });

  // --- Replay dedupe flag (D1) ---------------------------------------------
  // Every replayed POST must carry `queueReplay: true` — not just retries.
  // A queued entry's ORIGINAL foreground POST may have landed upstream with
  // the response lost in transit, so even a first-drain replay is potentially
  // a re-send. The server uses the flag to check LubeLogger for an
  // already-landed record before writing (see docs/technical/offline-queue.md).

  function sentBody(fetchMock: ReturnType<typeof vi.fn>, call: number) {
    const init = fetchMock.mock.calls[call][1] as RequestInit;
    return JSON.parse(init.body as string);
  }

  it('marks every replayed POST with queueReplay: true, leaving the stored input intact', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const body = sentBody(fetchMock, 0);
    expect(body.queueReplay).toBe(true);
    expect(body.clientSubmissionId).toBe(baseInput.clientSubmissionId);
    expect(body.odometer).toBe(baseInput.odometer);
    // The flag is added at POST time only — the stored entry keeps the
    // unmodified user payload.
    const [entry] = await q.list();
    expect(entry.input.queueReplay).toBeUndefined();
  });

  it('SW-dies-mid-replay: a 200 that never reached markSynced re-POSTs the same id with the flag on the next drain', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    // First drain: the POST lands upstream (200), but the SW dies before the
    // persist step — simulated by markSynced rejecting once. The entry must
    // stay 'queued' (this IS the at-least-once window D1 is about).
    const spy = vi
      .spyOn(Queue.prototype, 'markSynced')
      .mockRejectedValueOnce(new Error('SW killed before persist'));
    await syncQueue(dbName);
    const [afterFirst] = await q.list();
    expect(afterFirst.status).toBe('queued');

    // Next drain (hours/days later in production): the same clientSubmissionId
    // is re-POSTed, and it MUST carry the replay flag so the server can dedupe
    // against the record store.
    await syncQueue(dbName);
    spy.mockRestore();

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const secondBody = sentBody(fetchMock, 1);
    expect(secondBody.queueReplay).toBe(true);
    expect(secondBody.clientSubmissionId).toBe(baseInput.clientSubmissionId);
    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
  });

  it('carries the server deduped flag onto the row', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    // The server skipped the write because a matching record was already in
    // LubeLogger. Without this flag the row would be indistinguishable from a
    // real fill-up on /history — two cards for one upstream record.
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            deduped: true,
            submitted: { volume: 11.2, volumeUnit: 'gal', cost: 47.92, currency: 'USD' }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
    expect(entry.deduped).toBe(true);
    expect(entry.converted).toEqual({ cost: 47.92, currency: 'USD' });
  });

  it('leaves deduped unset on an ordinary 2xx', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    globalThis.fetch = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            ok: true,
            submitted: { volume: 11.2, volumeUnit: 'gal', cost: 47.92, currency: 'USD' }
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        )
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.deduped).toBeUndefined();
  });

  it('ignores a non-boolean deduped value', async () => {
    const q = await Queue.open(dbName);
    await q.enqueue(baseInput);
    // Strict `=== true`: a truthy string must not flag the row.
    globalThis.fetch = vi.fn(
      async () =>
        new Response(JSON.stringify({ ok: true, deduped: 'yes' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [entry] = await q.list();
    expect(entry.status).toBe('synced');
    expect(entry.deduped).toBeUndefined();
  });
});

describe('syncQueue — odometer entries', () => {
  const odoInput = {
    vehicleId: 1,
    date: '2026-11-12',
    odometer: 45320,
    equipmentIds: [7],
    clientSubmissionId: 'odo-1'
  };
  let dbName: string;
  let realFetch: typeof globalThis.fetch;

  beforeEach(() => {
    dbName = `sync-odo-${Math.random()}`;
    realFetch = globalThis.fetch;
    localStorage.clear();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it('replays to /api/odometer with queueReplay and marks synced', async () => {
    const oq = await OdometerQueue.open(dbName);
    await oq.enqueue(odoInput);
    const fetchMock = vi.fn(
      async (_url: string, _init?: RequestInit) =>
        new Response(JSON.stringify({ ok: true, recordId: 3 }), { status: 200 })
    );
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('/api/odometer');
    expect(JSON.parse(init!.body as string)).toEqual({ ...odoInput, queueReplay: true });
    const [e] = await oq.list();
    expect(e.status).toBe('synced');
    expect(e.deduped).toBeUndefined();
  });

  it('carries deduped: true from the response onto the row', async () => {
    const oq = await OdometerQueue.open(dbName);
    await oq.enqueue(odoInput);
    globalThis.fetch = vi.fn(
      async () => new Response(JSON.stringify({ ok: true, deduped: true }), { status: 200 })
    ) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [e] = await oq.list();
    expect(e).toMatchObject({ status: 'synced', deduped: true });
  });

  it('marks failed on a 4xx and leaves queued on a 5xx', async () => {
    const oq = await OdometerQueue.open(dbName);
    const bad = await oq.enqueue(odoInput);
    const flaky = await oq.enqueue({ ...odoInput, odometer: 45400 });
    globalThis.fetch = vi.fn(async (_u: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      return new Response(null, { status: body.odometer === 45320 ? 400 : 502 });
    }) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const rows = await oq.list();
    expect(rows.find((r) => r.id === bad)).toMatchObject({ status: 'failed', lastError: '400' });
    expect(rows.find((r) => r.id === flaky)).toMatchObject({ status: 'queued', attempts: 1 });
  });

  it('reverts the attempt on a network error', async () => {
    const oq = await OdometerQueue.open(dbName);
    await oq.enqueue(odoInput);
    globalThis.fetch = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    }) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    const [e] = await oq.list();
    expect(e).toMatchObject({ status: 'queued', attempts: 0 });
  });

  it('dead-letters an entry at the 5-attempt cap without fetching', async () => {
    const oq = await OdometerQueue.open(dbName);
    const id = await oq.enqueue(odoInput);
    for (let i = 0; i < 5; i++) await oq.incrementAttempts(id);
    const fetchMock = vi.fn();
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).not.toHaveBeenCalled();
    const [e] = await oq.list();
    expect(e).toMatchObject({ status: 'failed', lastError: 'max attempts' });
  });

  it('replays fuel and odometer entries in the order they were made (review #5)', async () => {
    const q = await Queue.open(dbName);
    const oq = await OdometerQueue.open(dbName);
    // 10am odometer reading, then a noon fill-up, then a 2pm reading.
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_000);
    await oq.enqueue({ ...odoInput, odometer: 45320 });
    vi.spyOn(Date, 'now').mockReturnValueOnce(2_000);
    await q.enqueue({ ...baseInput, odometer: 45400 });
    vi.spyOn(Date, 'now').mockReturnValueOnce(3_000);
    await oq.enqueue({ ...odoInput, odometer: 45500, clientSubmissionId: 'odo-2' });
    vi.restoreAllMocks();

    const order: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      order.push(`${url} ${JSON.parse(init!.body as string).odometer}`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(order).toEqual(['/api/odometer 45320', '/api/fuelup 45400', '/api/odometer 45500']);
  });

  it("one entry's storage failure doesn't stop other vehicles' entries replaying (N5)", async () => {
    const q = await Queue.open(dbName);
    const oq = await OdometerQueue.open(dbName);
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_000);
    await oq.enqueue(odoInput);
    vi.spyOn(Date, 'now').mockReturnValueOnce(2_000);
    await q.enqueue({ ...baseInput, vehicleId: 2, odometer: 87500 });
    vi.spyOn(Date, 'now').mockReturnValueOnce(3_000);
    await q.enqueue({ ...baseInput, odometer: 45400 });
    vi.restoreAllMocks();
    // The odometer row's post-POST write fails (quota, db closed underneath).
    vi.spyOn(OdometerQueue.prototype, 'markSynced').mockRejectedValueOnce(
      new DOMException('quota', 'QuotaExceededError')
    );
    const sent: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      sent.push(`${url} ${JSON.parse(init!.body as string).vehicleId}`);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    // Vehicle 2 still drains; vehicle 1's later fill-up waits behind the
    // row that is still queued (H1).
    expect(sent).toEqual(['/api/odometer 1', '/api/fuelup 2']);
    const fuel = await (await Queue.open(dbName)).list();
    expect(fuel.map((e) => [e.input.vehicleId, e.status])).toEqual([
      [2, 'synced'],
      [1, 'queued']
    ]);
    // The POST reached the server, so its attempt is not refunded; the row
    // stays queued for the next run (where replay dedupe catches it).
    const [odo] = await (await OdometerQueue.open(dbName)).list();
    expect(odo).toMatchObject({ status: 'queued', attempts: 1 });
    vi.restoreAllMocks();
  });

  it("a row left queued holds its vehicle's later rows until it syncs; other vehicles drain (H1)", async () => {
    const q = await Queue.open(dbName);
    const oq = await OdometerQueue.open(dbName);
    // Tap order: Equip the trailer, fill up, a reading on another vehicle,
    // then Unequip the trailer.
    vi.spyOn(Date, 'now').mockReturnValueOnce(1_000);
    await oq.enqueue({
      ...odoInput,
      odometer: 45300,
      setEquipped: { equipmentId: 7, equipped: true },
      clientSubmissionId: 'equip'
    });
    vi.spyOn(Date, 'now').mockReturnValueOnce(2_000);
    await q.enqueue({ ...baseInput, odometer: 45400 });
    vi.spyOn(Date, 'now').mockReturnValueOnce(3_000);
    await oq.enqueue({ ...odoInput, vehicleId: 2, odometer: 9000, clientSubmissionId: 'other' });
    vi.spyOn(Date, 'now').mockReturnValueOnce(4_000);
    await oq.enqueue({
      ...odoInput,
      odometer: 45500,
      setEquipped: { equipmentId: 7, equipped: false },
      clientSubmissionId: 'unequip'
    });
    vi.restoreAllMocks();

    // Run 1: LubeLogger answers the Equip with a 503.
    let equipStuck = true;
    const sent: string[] = [];
    globalThis.fetch = vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      sent.push(`${url} ${body.odometer}`);
      const stuck = equipStuck && body.setEquipped?.equipped === true;
      return new Response(JSON.stringify({ ok: true }), { status: stuck ? 503 : 200 });
    }) as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    // Neither the fill-up nor the Unequip jumped ahead of the stuck Equip —
    // an Unequip landing first would be reversed when the Equip lands last.
    expect(sent).toEqual(['/api/odometer 45300', '/api/odometer 9000']);
    const odoRows = await oq.list();
    expect(odoRows.map((e) => [e.input.clientSubmissionId, e.status, e.attempts])).toEqual([
      ['equip', 'queued', 1],
      ['other', 'synced', 1],
      ['unequip', 'queued', 0]
    ]);
    expect((await q.list()).map((e) => [e.status, e.attempts])).toEqual([['queued', 0]]);

    // Run 2: upstream is back — everything replays in tap order.
    equipStuck = false;
    sent.length = 0;
    await syncQueue(dbName);

    expect(sent).toEqual(['/api/odometer 45300', '/api/fuelup 45400', '/api/odometer 45500']);
    expect((await oq.list()).every((e) => e.status === 'synced')).toBe(true);
    expect((await q.list()).map((e) => e.status)).toEqual(['synced']);
  });

  it('a row dead-lettered at the attempt cap releases the hold in the same run', async () => {
    const oq = await OdometerQueue.open(dbName);
    const stuck = await oq.enqueue({ ...odoInput, clientSubmissionId: 'stuck' });
    for (let i = 0; i < 5; i++) await oq.incrementAttempts(stuck);
    await oq.enqueue({ ...odoInput, odometer: 45400, clientSubmissionId: 'next' });
    const fetchMock = vi.fn(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 })
    );
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await oq.list()).map((e) => e.status)).toEqual(['failed', 'synced']);
  });

  it('a network error holds the vehicle too (attempt refunded, later rows wait)', async () => {
    const oq = await OdometerQueue.open(dbName);
    await oq.enqueue({ ...odoInput, clientSubmissionId: 'a' });
    await oq.enqueue({ ...odoInput, odometer: 45400, clientSubmissionId: 'b' });
    const fetchMock = vi.fn(async () => {
      throw new TypeError('Failed to fetch');
    });
    globalThis.fetch = fetchMock as unknown as typeof globalThis.fetch;

    await syncQueue(dbName);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((await oq.list()).map((e) => [e.status, e.attempts])).toEqual([
      ['queued', 0],
      ['queued', 0]
    ]);
  });
});

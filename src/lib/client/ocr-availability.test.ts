import { describe, it, expect, vi } from 'vitest';
import { loadOcrAvailability } from './ocr-availability';

const off = { ocrEnabled: false, ocrModes: [], ocrChainTimeoutMs: undefined };

function fetchWith(json: unknown) {
  return vi.fn(async () => new Response(JSON.stringify(json), { status: 200 }));
}

describe('loadOcrAvailability', () => {
  it('passes modes and the chain timeout through when enabled', async () => {
    const f = fetchWith({ enabled: true, modes: ['pump', 'odometer'], chainTimeoutMs: 90000 });
    expect(await loadOcrAvailability(f as unknown as typeof fetch)).toEqual({
      ocrEnabled: true,
      ocrModes: ['pump', 'odometer'],
      ocrChainTimeoutMs: 90000
    });
    expect((f.mock.calls[0] as unknown[])[0]).toBe('/api/ocr');
  });

  it('enabled without modes gives an empty list', async () => {
    const f = fetchWith({ enabled: true, chainTimeoutMs: 1000 });
    expect((await loadOcrAvailability(f as unknown as typeof fetch)).ocrModes).toEqual([]);
  });

  it.each([[0], [NaN], [undefined], [-5]])('chainTimeoutMs %s -> undefined', async (ms) => {
    const f = fetchWith({ enabled: true, modes: ['pump'], chainTimeoutMs: ms });
    expect((await loadOcrAvailability(f as unknown as typeof fetch)).ocrChainTimeoutMs).toBe(
      undefined
    );
  });

  it('disabled ignores modes and timeout', async () => {
    const f = fetchWith({ enabled: false, modes: ['pump'], chainTimeoutMs: 90000 });
    expect(await loadOcrAvailability(f as unknown as typeof fetch)).toEqual(off);
  });

  it('a rejected fetch resolves to disabled', async () => {
    const f = vi.fn(async () => {
      throw new Error('offline');
    });
    expect(await loadOcrAvailability(f as unknown as typeof fetch)).toEqual(off);
  });
});

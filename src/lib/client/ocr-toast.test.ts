import { describe, it, expect } from 'vitest';
import { ocrErrorToast } from './ocr-toast';
import { OcrError } from './api';

function ocrErr(status: number | undefined, extra: Partial<OcrError> = {}): OcrError {
  const e = new OcrError('ocr', status);
  Object.assign(e, extra);
  return e;
}

describe('ocrErrorToast', () => {
  it.each([
    [0, {}, 'OCR took too long — please type values'],
    [429, { retryAfter: 30 }, 'OCR rate limit reached, try again in 30s'],
    [429, {}, 'OCR rate limit reached, try again in 60s'],
    [400, { serverError: 'empty image' }, 'OCR rejected photo: empty image'],
    [400, {}, 'OCR rejected photo'],
    [402, {}, 'OCR budget for today reached'],
    [413, {}, 'Photo too large — try again'],
    [415, {}, "Couldn't read image — try a clearer photo"],
    [422, {}, "Couldn't read clearly — try again or type manually"],
    [502, {}, 'OCR service unreachable — please type values'],
    [503, {}, 'OCR service unreachable — please type values'],
    [500, {}, 'OCR failed (500)']
  ])('status %s %j -> %s', (status, extra, text) => {
    expect(ocrErrorToast(ocrErr(status, extra))).toEqual({ kind: 'error', text });
  });

  it('a plain Error is a network failure', () => {
    expect(ocrErrorToast(new Error('boom'))).toEqual({
      kind: 'error',
      text: 'OCR failed (network)'
    });
  });
});

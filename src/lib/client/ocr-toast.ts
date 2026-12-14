import { OcrError } from './api';

/** Map a failed OCR call to the error toast Log Fuel and Log Odometer both show. */
export function ocrErrorToast(err: unknown): { kind: 'error'; text: string } {
  const e = err instanceof OcrError ? err : null;
  const s = e?.status;
  if (s === 0) return { kind: 'error', text: 'OCR took too long — please type values' };
  if (s === 429) {
    const ra = e?.retryAfter ?? 60;
    return { kind: 'error', text: `OCR rate limit reached, try again in ${ra}s` };
  }
  if (s === 400) {
    return {
      kind: 'error',
      text: e?.serverError ? `OCR rejected photo: ${e.serverError}` : 'OCR rejected photo'
    };
  }
  if (s === 402) return { kind: 'error', text: 'OCR budget for today reached' };
  if (s === 413) return { kind: 'error', text: 'Photo too large — try again' };
  if (s === 415) return { kind: 'error', text: "Couldn't read image — try a clearer photo" };
  if (s === 422)
    return { kind: 'error', text: "Couldn't read clearly — try again or type manually" };
  if (s === 502 || s === 503)
    return { kind: 'error', text: 'OCR service unreachable — please type values' };
  return { kind: 'error', text: `OCR failed (${s ?? 'network'})` };
}

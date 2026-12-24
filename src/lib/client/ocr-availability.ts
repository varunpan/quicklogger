import { getOcrStatus } from './api';
import type { OcrMode, OcrStatus } from '#lib/shared/types.ts';

export interface OcrAvailability {
  ocrEnabled: boolean;
  ocrModes: OcrMode[];
  ocrChainTimeoutMs: number | undefined;
}

/** Probe /api/ocr for a page loader. Shared by Log Fuel and Log Odometer; a
 *  failed probe just means "OCR off". */
export async function loadOcrAvailability(fetchImpl: typeof fetch): Promise<OcrAvailability> {
  const ocrStatus: OcrStatus = await getOcrStatus(fetchImpl).catch(() => ({ enabled: false }));
  const ocrEnabled = ocrStatus.enabled;
  const ocrModes: OcrMode[] = ocrEnabled && ocrStatus.modes ? ocrStatus.modes : [];
  const ocrChainTimeoutMs: number | undefined =
    ocrEnabled &&
    typeof ocrStatus.chainTimeoutMs === 'number' &&
    Number.isFinite(ocrStatus.chainTimeoutMs) &&
    ocrStatus.chainTimeoutMs > 0
      ? ocrStatus.chainTimeoutMs
      : undefined;
  return { ocrEnabled, ocrModes, ocrChainTimeoutMs };
}

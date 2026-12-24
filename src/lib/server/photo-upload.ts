import type { LubeLoggerClient, UploadedFile } from '#lib/server/lubelogger.ts';
import type { Logger } from '#lib/server/logger.ts';
import { sniffImageType } from '#lib/server/ocr.ts';

/** Server-side diagnostic string for a photo that didn't attach. Not
 *  user-facing — the pages map any truthy `photoWarning` to one fixed toast. */
export const PHOTO_WARNING = 'one or more photos could not be attached';

/**
 * The photo-attach upload step shared by `/api/fuelup` and `/api/odometer`.
 * Each photo must pass the part gate (≤ `maxBytes`, and `sniffImageType`
 * recognises it) and is then uploaded to LubeLogger documents. Never fatal —
 * the record is written either way: a gate failure, an upload error or a
 * failed read skips that photo, logs at `warn` and sets `photoWarning`. These
 * are OCR-resized ~200 KB JPEGs, so the gate won't trigger in practice; it
 * just keeps garbage from going upstream.
 *
 * `label` prefixes the log lines (`fuelup photo upload failed`, …) so each
 * route keeps its own. Filenames are the caller's.
 */
export async function uploadPhotos(
  client: Pick<LubeLoggerClient, 'uploadDocument'>,
  photos: Array<{ file: Blob; name: string }>,
  opts: { maxBytes: number; logger: Logger; label: string }
): Promise<{ files: UploadedFile[]; photoWarning?: string }> {
  const files: UploadedFile[] = [];
  let photoWarning: string | undefined;
  for (const { file, name } of photos) {
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      const sniffed = sniffImageType(bytes);
      if (bytes.byteLength > opts.maxBytes || sniffed === null) {
        opts.logger.warn(`${opts.label} photo skipped (failed part gate)`, {
          name,
          bytes: bytes.byteLength,
          sniffed
        });
        photoWarning = PHOTO_WARNING;
        continue;
      }
      files.push(await client.uploadDocument(bytes, name));
    } catch (err) {
      opts.logger.warn(`${opts.label} photo upload failed`, { name, err });
      photoWarning = PHOTO_WARNING;
    }
  }
  return { files, ...(photoWarning ? { photoWarning } : {}) };
}

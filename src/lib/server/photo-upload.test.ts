// @vitest-environment node
import { describe, it, expect, vi } from 'vitest';
import { PHOTO_WARNING, uploadPhotos } from './photo-upload';
import type { UploadedFile } from './lubelogger';
import type { Logger } from './logger';

const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, ...Array(64).fill(0)]);
const jpeg = () => new Blob([JPEG], { type: 'image/jpeg' });

function setup(upload?: (bytes: Uint8Array, name: string) => Promise<UploadedFile>) {
  const uploadDocument = vi.fn(
    upload ??
      (async (_bytes: Uint8Array, name: string) => ({
        name,
        location: `/documents/${name}`,
        isPending: false
      }))
  );
  const warn = vi.fn();
  const logger = { warn } as unknown as Logger;
  return { client: { uploadDocument }, uploadDocument, warn, logger };
}

describe('uploadPhotos', () => {
  it('passes a valid JPEG through, with no photoWarning', async () => {
    const { client, uploadDocument, logger } = setup();
    const out = await uploadPhotos(client, [{ file: jpeg(), name: 'odometer-45320mi.jpg' }], {
      maxBytes: 1024,
      logger,
      label: 'odometer'
    });
    expect(out).toEqual({
      files: [
        {
          name: 'odometer-45320mi.jpg',
          location: '/documents/odometer-45320mi.jpg',
          isPending: false
        }
      ]
    });
    expect(uploadDocument).toHaveBeenCalledWith(JPEG, 'odometer-45320mi.jpg');
  });

  it('skips a photo over maxBytes', async () => {
    const { client, uploadDocument, warn, logger } = setup();
    const out = await uploadPhotos(client, [{ file: jpeg(), name: 'pump-1mi.jpg' }], {
      maxBytes: JPEG.byteLength - 1,
      logger,
      label: 'fuelup'
    });
    expect(out).toEqual({ files: [], photoWarning: PHOTO_WARNING });
    expect(uploadDocument).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('fuelup photo skipped (failed part gate)', {
      name: 'pump-1mi.jpg',
      bytes: JPEG.byteLength,
      sniffed: 'jpeg'
    });
  });

  it('skips bytes that are not an image', async () => {
    const { client, uploadDocument, warn, logger } = setup();
    const notImage = new Blob([new TextEncoder().encode('not an image')]);
    const out = await uploadPhotos(client, [{ file: notImage, name: 'odometer-1mi.jpg' }], {
      maxBytes: 1024,
      logger,
      label: 'odometer'
    });
    expect(out).toEqual({ files: [], photoWarning: PHOTO_WARNING });
    expect(uploadDocument).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'odometer photo skipped (failed part gate)',
      expect.objectContaining({ sniffed: null })
    );
  });

  it('an upload error sets photoWarning instead of throwing', async () => {
    const boom = new Error('503');
    const { client, warn, logger } = setup(() => Promise.reject(boom));
    const out = await uploadPhotos(client, [{ file: jpeg(), name: 'pump-1mi.jpg' }], {
      maxBytes: 1024,
      logger,
      label: 'fuelup'
    });
    expect(out).toEqual({ files: [], photoWarning: PHOTO_WARNING });
    expect(warn).toHaveBeenCalledWith('fuelup photo upload failed', {
      name: 'pump-1mi.jpg',
      err: boom
    });
  });

  it('a file that fails to read sets photoWarning instead of throwing', async () => {
    const { client, uploadDocument, warn, logger } = setup();
    const unreadable = {
      arrayBuffer: () => Promise.reject(new Error('read failed'))
    } as unknown as Blob;
    const out = await uploadPhotos(client, [{ file: unreadable, name: 'odometer-1mi.jpg' }], {
      maxBytes: 1024,
      logger,
      label: 'odometer'
    });
    expect(out).toEqual({ files: [], photoWarning: PHOTO_WARNING });
    expect(uploadDocument).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      'odometer photo upload failed',
      expect.objectContaining({ name: 'odometer-1mi.jpg' })
    );
  });

  it('one bad photo of two still uploads the other (fuel sends pump + odometer)', async () => {
    const { client, uploadDocument, logger } = setup();
    const out = await uploadPhotos(
      client,
      [
        { file: new Blob([new TextEncoder().encode('nope')]), name: 'pump-1mi.jpg' },
        { file: jpeg(), name: 'odometer-1mi.jpg' }
      ],
      { maxBytes: 1024, logger, label: 'fuelup' }
    );
    expect(out.photoWarning).toBe(PHOTO_WARNING);
    expect(out.files.map((f) => f.name)).toEqual(['odometer-1mi.jpg']);
    expect(uploadDocument).toHaveBeenCalledTimes(1);
  });

  it('no photos → no uploads, no warning', async () => {
    const { client, uploadDocument, logger } = setup();
    expect(await uploadPhotos(client, [], { maxBytes: 1024, logger, label: 'odometer' })).toEqual({
      files: []
    });
    expect(uploadDocument).not.toHaveBeenCalled();
  });
});

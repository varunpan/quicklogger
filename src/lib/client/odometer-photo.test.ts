import { describe, it, expect } from 'vitest';
import { queuedText, loggedToast } from './odometer-photo';

describe('queuedText', () => {
  it.each([
    ['saved', false, 'Saved locally — will sync when online'],
    ['saved', true, 'Saved locally — photo not attached.'],
    ['behind', false, 'Queued behind earlier entries — will sync in order'],
    ['behind', true, 'Queued behind earlier entries — photo not attached.']
  ] as const)('%s / dropped=%s', (reason, dropped, text) => {
    expect(queuedText(reason, dropped)).toBe(text);
  });
});

describe('loggedToast', () => {
  const base = { ok: true, recordId: 1 } as const;

  it('success uses okText', () => {
    expect(loggedToast({ ...base }, 'Logged 45,320 mi', '45,320 mi')).toEqual({
      kind: 'success',
      text: 'Logged 45,320 mi'
    });
  });

  it('photoWarning alone warns about the photo', () => {
    expect(loggedToast({ ...base, photoWarning: 'x' }, 'ok', '45,320 mi')).toEqual({
      kind: 'warning',
      text: "Logged — but the photo couldn't be attached."
    });
  });

  it('equipmentError wins over photoWarning', () => {
    expect(
      loggedToast({ ...base, equipmentError: 'nope', photoWarning: 'x' }, 'ok', '45,320 mi')
    ).toEqual({
      kind: 'warning',
      text: "Logged 45,320 mi, but Equipped wasn't changed: nope"
    });
  });
});

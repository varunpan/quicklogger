import type { OdometerSubmitResult } from './api';

/** Toast text for an odometer entry that went to the offline queue.
 *  `photoDropped`: the photo couldn't be kept with the queued entry. */
export function queuedText(reason: 'saved' | 'behind', photoDropped: boolean): string {
  if (reason === 'saved') {
    return photoDropped
      ? 'Saved locally — photo not attached.'
      : 'Saved locally — will sync when online';
  }
  return photoDropped
    ? 'Queued behind earlier entries — photo not attached.'
    : 'Queued behind earlier entries — will sync in order';
}

/** Toast for a successful odometer submit. An equipment failure outranks a
 *  photo failure; `readingLabel` is the caller's formatted "45,320 mi". */
export function loggedToast(
  result: OdometerSubmitResult,
  okText: string,
  readingLabel: string
): { kind: 'success' | 'warning'; text: string } {
  if (result.equipmentError) {
    return {
      kind: 'warning',
      text: `Logged ${readingLabel}, but Equipped wasn't changed: ${result.equipmentError}`
    };
  }
  if (result.photoWarning) {
    return { kind: 'warning', text: "Logged — but the photo couldn't be attached." };
  }
  return { kind: 'success', text: okText };
}

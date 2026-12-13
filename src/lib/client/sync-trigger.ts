import { loadPrefs } from './prefs';

type FlushTarget = { postMessage: (message: unknown) => void };

type Listenable = {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
};

export interface SyncTriggerDeps {
  /** The page's service-worker container. Only `controller` (the flush target)
   *  and `ready` (gates the initial drain) are used. */
  serviceWorker: { controller: FlushTarget | null; ready: Promise<unknown> };
  window: Listenable;
  document: Listenable & { visibilityState: DocumentVisibilityState };
}

/**
 * The `sync-queue` message. The drain runs in the service worker, which has
 * no localStorage — the user's history-retention preference rides in on the
 * message (read fresh per message so a Settings change applies without a
 * reload). Sanitation happens in syncQueue; garbage falls back to the
 * default there. Shared by the triggers and `requestSync` so they can't drift.
 */
function syncMessage() {
  return { type: 'sync-queue', historyKeepPerVehicle: loadPrefs().historyKeepPerVehicle };
}

/**
 * Ask the controlling service worker to drain the offline queues now — e.g.
 * right after a submit was queued behind entries still waiting to sync. A
 * safe no-op when no service worker controls the page (first visit, no SW
 * support).
 */
export function requestSync(): void {
  if (typeof navigator === 'undefined') return;
  navigator.serviceWorker?.controller?.postMessage(syncMessage());
}

/**
 * Wire the offline-queue flush triggers and return a cleanup function.
 *
 * Posts `{ type: 'sync-queue' }` to the controlling service worker whenever the
 * app resumes or regains connectivity, so queued fuel-ups drain without the
 * user having to re-focus the tab.
 *
 * Extracted from `+layout.svelte` so the trigger wiring is unit-testable — the
 * sibling of `sync-queue.ts`, which owns the drain itself.
 */
export function registerSyncTriggers(deps: SyncTriggerDeps): () => void {
  const { serviceWorker, window: win, document: doc } = deps;

  const trigger = () => serviceWorker.controller?.postMessage(syncMessage());
  const onVisible = () => {
    if (doc.visibilityState === 'visible') trigger();
  };

  win.addEventListener('focus', trigger);
  // Connectivity returns while the tab stays foregrounded (Wi-Fi reassociates,
  // cellular comes back) with no focus/visibility transition. Without this the
  // queue sits unsent until the next focus — the whole point of the queue is to
  // drain when the network is back.
  win.addEventListener('online', trigger);
  doc.addEventListener('visibilitychange', onVisible);

  // Initial drain once the SW is active and controlling the page, so the
  // on-mount flush isn't a no-op against a still-`null` controller.
  void serviceWorker.ready.then(() => trigger());

  return () => {
    win.removeEventListener('focus', trigger);
    win.removeEventListener('online', trigger);
    doc.removeEventListener('visibilitychange', onVisible);
  };
}

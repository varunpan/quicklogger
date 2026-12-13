import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { registerSyncTriggers, requestSync, type SyncTriggerDeps } from './sync-trigger';

// The flush message carries the history-retention pref (the SW can't read
// localStorage); with nothing stored, the default of 200 rides along.
beforeEach(() => localStorage.clear());

type FlushTarget = { postMessage: (message: unknown) => void };

function makeDeps(opts: { controller?: FlushTarget | null; ready?: Promise<unknown> } = {}) {
  const post = vi.fn();
  const controller: FlushTarget | null =
    'controller' in opts ? (opts.controller ?? null) : { postMessage: post };
  // Pending by default so the ready-gated initial drain doesn't fire and
  // interfere with the per-event assertions; the dedicated test passes a
  // resolved promise.
  const ready = opts.ready ?? new Promise<unknown>(() => {});
  const win = new EventTarget();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: 'visible' as DocumentVisibilityState
  });
  const deps: SyncTriggerDeps = {
    serviceWorker: { controller, ready },
    window: win,
    document: doc
  };
  return { post, win, doc, deps };
}

describe('registerSyncTriggers', () => {
  it('flushes the queue when the window goes back online', () => {
    const { post, win, deps } = makeDeps();
    registerSyncTriggers(deps);

    win.dispatchEvent(new Event('online'));

    expect(post).toHaveBeenCalledWith({ type: 'sync-queue', historyKeepPerVehicle: 200 });
  });

  it('flushes on window focus', () => {
    const { post, win, deps } = makeDeps();
    registerSyncTriggers(deps);

    win.dispatchEvent(new Event('focus'));

    expect(post).toHaveBeenCalledWith({ type: 'sync-queue', historyKeepPerVehicle: 200 });
  });

  it('flushes on visibilitychange when the page is visible', () => {
    const { post, doc, deps } = makeDeps();
    doc.visibilityState = 'visible';
    registerSyncTriggers(deps);

    doc.dispatchEvent(new Event('visibilitychange'));

    expect(post).toHaveBeenCalledWith({ type: 'sync-queue', historyKeepPerVehicle: 200 });
  });

  it('does not flush on visibilitychange when the page is hidden', () => {
    const { post, doc, deps } = makeDeps();
    doc.visibilityState = 'hidden';
    registerSyncTriggers(deps);

    doc.dispatchEvent(new Event('visibilitychange'));

    expect(post).not.toHaveBeenCalled();
  });

  it('flushes once the service worker is ready (initial drain)', async () => {
    const { post, deps } = makeDeps({ ready: Promise.resolve() });
    registerSyncTriggers(deps);

    await Promise.resolve(); // let the ready.then microtask run

    expect(post).toHaveBeenCalledWith({ type: 'sync-queue', historyKeepPerVehicle: 200 });
  });

  it('carries the stored historyKeepPerVehicle pref on the flush message', () => {
    localStorage.setItem('quicklogger.prefs', JSON.stringify({ historyKeepPerVehicle: 50 }));
    const { post, win, deps } = makeDeps();
    registerSyncTriggers(deps);

    win.dispatchEvent(new Event('online'));

    expect(post).toHaveBeenCalledWith({ type: 'sync-queue', historyKeepPerVehicle: 50 });
  });

  it('does not throw when no controller is controlling the page yet', () => {
    const { win, deps } = makeDeps({ controller: null });
    registerSyncTriggers(deps);

    expect(() => win.dispatchEvent(new Event('online'))).not.toThrow();
  });

  it('cleanup removes every listener', () => {
    const { post, win, doc, deps } = makeDeps();
    const cleanup = registerSyncTriggers(deps);

    cleanup();
    win.dispatchEvent(new Event('online'));
    win.dispatchEvent(new Event('focus'));
    doc.dispatchEvent(new Event('visibilitychange'));

    expect(post).not.toHaveBeenCalled();
  });
});

describe('requestSync', () => {
  // jsdom has no navigator.serviceWorker; each test installs the one it needs.
  const setServiceWorker = (value: unknown) =>
    Object.defineProperty(navigator, 'serviceWorker', { value, configurable: true });
  afterEach(() => setServiceWorker(undefined));

  it('asks the controlling service worker to drain, with the same message as the triggers', () => {
    localStorage.setItem('quicklogger.prefs', JSON.stringify({ historyKeepPerVehicle: 50 }));
    const postMessage = vi.fn();
    setServiceWorker({ controller: { postMessage } });

    requestSync();

    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'sync-queue',
      historyKeepPerVehicle: 50
    });
  });

  it('is a no-op when no service worker controls the page', () => {
    setServiceWorker({ controller: null });
    expect(() => requestSync()).not.toThrow();
  });

  it('is a no-op when the browser has no service worker support', () => {
    setServiceWorker(undefined);
    expect(() => requestSync()).not.toThrow();
  });
});

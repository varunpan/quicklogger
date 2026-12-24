import { json } from '@sveltejs/kit';
import type { RequestHandler } from './$types';
import { lubeloggerFromEnv } from '#lib/server/lubeloggerProxy.ts';
import {
  LubeLoggerError,
  type LubeLoggerInfo,
  type LubeLoggerVersion
} from '#lib/server/lubelogger.ts';
import { getLatestRelease, type GithubRelease } from '#lib/server/github-release.ts';
import type { ServerInfo } from '#lib/shared/types.ts';

// __APP_VERSION__ is a Vite compile-time define (vite.config.ts). It is NOT
// defined under vitest, so guard with typeof — same pattern as hooks.server.ts.
const APP_VERSION: string | null = typeof __APP_VERSION__ === 'string' ? __APP_VERSION__ : null;

const UNREACHABLE: ServerInfo = {
  reachable: false,
  status: 'unreachable',
  currentVersion: null,
  latestVersion: null,
  updateAvailable: false,
  locale: null,
  currencySymbol: null,
  decimalSeparator: null,
  dateFormat: null,
  lubeloggerCurrency: null,
  lubeloggerVolumeUnit: null,
  lubeloggerDistanceUnit: null,
  appCurrentVersion: APP_VERSION,
  appLatestVersion: null,
  appUpdateAvailable: false,
  appReleaseUrl: null
};

/** Guarded numeric semver compare. Returns false on missing versions, any
 *  non-integer part (e.g. a `-beta` suffix), or latest <= current. Never throws.
 *  Missing trailing parts are treated as 0 ("1.6" === "1.6.0"). */
export function _isUpdateAvailable(current: string | null, latest: string | null): boolean {
  if (!current || !latest) return false;
  const cur = current.split('.').map(Number);
  const lat = latest.split('.').map(Number);
  if (![...cur, ...lat].every((n) => Number.isInteger(n))) return false;
  const len = Math.max(cur.length, lat.length);
  for (let i = 0; i < len; i++) {
    const c = cur[i] ?? 0;
    const l = lat[i] ?? 0;
    if (l > c) return true;
    if (l < c) return false;
  }
  return false;
}

/** Merge the two settled upstream results into the public ServerInfo. */
export function _buildServerInfo(
  infoR: PromiseSettledResult<LubeLoggerInfo>,
  versionR: PromiseSettledResult<LubeLoggerVersion>,
  lubeloggerCurrency: string,
  lubeloggerVolumeUnit: 'gallons_us' | 'liters',
  lubeloggerDistanceUnit: 'miles' | 'km',
  releaseR: PromiseSettledResult<GithubRelease | null>,
  appCurrentVersion: string | null
): ServerInfo {
  const info = infoR.status === 'fulfilled' ? infoR.value : null;
  const version = versionR.status === 'fulfilled' ? versionR.value : null;
  const reachable = info !== null || version !== null;

  let status: ServerInfo['status'];
  if (reachable) {
    status = 'ok';
  } else {
    const rejections = [infoR, versionR].filter(
      (r): r is PromiseRejectedResult => r.status === 'rejected'
    );
    const allUnauthorized =
      rejections.length > 0 &&
      rejections.every((r) => r.reason instanceof LubeLoggerError && r.reason.status === 401);
    status = allUnauthorized ? 'unauthorized' : 'unreachable';
  }

  const currentVersion = version?.currentVersion ?? info?.currentVersion ?? null;
  const latestVersion = version?.latestVersion ?? null;

  const release = releaseR.status === 'fulfilled' ? releaseR.value : null;
  const appLatestVersion = release?.latestVersion ?? null;

  return {
    reachable,
    status,
    currentVersion,
    latestVersion,
    updateAvailable: _isUpdateAvailable(currentVersion, latestVersion),
    locale: info?.locale ?? null,
    currencySymbol: info?.currencySymbol ?? null,
    decimalSeparator: info?.decimalSeparator ?? null,
    dateFormat: info?.dateFormat ?? null,
    lubeloggerCurrency,
    lubeloggerVolumeUnit,
    lubeloggerDistanceUnit,
    appCurrentVersion,
    appLatestVersion,
    appUpdateAvailable: _isUpdateAvailable(appCurrentVersion, appLatestVersion),
    appReleaseUrl: release?.releaseUrl ?? null
  };
}

// Health probe: "I checked and it's down" is a successful result, so this
// route always returns HTTP 200 — deliberately different from the app's
// data-serving routes, which propagate upstream errors as non-2xx.
export const GET: RequestHandler = async ({ locals }) => {
  try {
    const { client, env } = lubeloggerFromEnv(locals.logger);
    const [infoR, versionR, releaseR] = await Promise.allSettled([
      client.getInfo(),
      client.getVersion(),
      getLatestRelease(locals.logger)
    ]);
    return json(
      _buildServerInfo(
        infoR,
        versionR,
        env.lubeloggerCurrency,
        env.lubeloggerVolumeUnit,
        env.lubeloggerDistanceUnit,
        releaseR,
        APP_VERSION
      )
    );
  } catch (err) {
    // loadEnv() misconfiguration or any unexpected throw — report unreachable
    // rather than 500, to keep the Settings block's contract (always parseable).
    locals.logger.warn('server-info: probe failed to build', { err });
    return json(UNREACHABLE);
  }
};

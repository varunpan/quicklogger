import type { PageLoad } from './$types';
import { listVehicles } from '#lib/client/api.ts';
import { resolveSelectedVehicle } from '#lib/client/vehicle-resolve.ts';
import type { Vehicle } from '#lib/server/lubelogger.ts';

export const load: PageLoad = async ({ fetch, url }) => {
  const vehicles = await listVehicles(fetch).catch(() => [] as Vehicle[]);
  const vehicle = resolveSelectedVehicle(vehicles, url);
  return { vehicle, vehicles };
};

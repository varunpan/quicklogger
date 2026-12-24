import type { PageLoad } from './$types';
import { listVehicles } from '#lib/client/api.ts';

export const load: PageLoad = async ({ fetch }) => {
  const vehicles = await listVehicles(fetch).catch(() => []);
  return { vehicles };
};

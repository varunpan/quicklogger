import { test, expect, type Page, type Request, type Route } from '@playwright/test';
import path from 'node:path';
import { seedPrefs } from './fixtures';

test.use({ serviceWorkers: 'block' });

const FIXTURE = path.resolve('tests/e2e/sample.jpg');

const VEHICLE = { id: 1, year: 2021, make: 'Toyota', model: 'Tacoma' };

const EQUIPMENT = [
  { id: 7, description: 'Off-road trailer', isEquipped: true, distanceTraveled: 1240 },
  { id: 8, description: 'Roof tent', isEquipped: false, distanceTraveled: 310 }
];

async function baseStubs(page: Page) {
  await page.route('**/api/vehicles', (route) => route.fulfill({ json: [VEHICLE] }));
  await page.route('**/api/vehicle/last-fuelup**', (route) => route.fulfill({ json: null }));
  await page.route('**/api/vehicle/reminders**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/vehicle/equipment**', (route) => route.fulfill({ json: EQUIPMENT }));
  await page.route('**/api/vehicle/info**', (route) =>
    route.fulfill({ json: { vehicleData: VEHICLE, lastReportedOdometer: 45100 } })
  );
}

/** GET reports OCR on (or off); POST reads `odometer`. */
async function ocrStub(page: Page, opts: { enabled?: boolean; odometer?: number } = {}) {
  await page.route('**/api/ocr', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({
        json:
          opts.enabled === false
            ? { enabled: false }
            : { enabled: true, modes: ['pump', 'odometer'] }
      });
    }
    return route.fulfill({ json: { mode: 'odometer', odometer: opts.odometer ?? 45412 } });
  });
}

/** Captures the /api/odometer request and answers it as logged. */
async function captureOdometerPost(page: Page) {
  const seen: { request: Request | null } = { request: null };
  await page.route('**/api/odometer', async (route: Route) => {
    seen.request = route.request();
    await route.fulfill({ json: { ok: true, recordId: 5 } });
  });
  return seen;
}

/** Every row in the odometer queue database (`quicklogger-odometer`). */
async function odometerRows(page: Page) {
  return page.evaluate(
    () =>
      new Promise<{ status: string; input: Record<string, unknown> }[]>((resolve, reject) => {
        const open = indexedDB.open('quicklogger-odometer', 1);
        open.onsuccess = () => {
          const db = open.result;
          const req = db.transaction('pendingOdometer').objectStore('pendingOdometer').getAll();
          req.onsuccess = () => {
            db.close();
            resolve(req.result);
          };
          req.onerror = () => reject(req.error);
        };
        open.onerror = () => reject(open.error);
      })
  );
}

// +page.ts load runs server-side during SSR; page.route() mocks don't intercept
// those in-process fetches. Visit /settings first, then click through the drawer
// so the loader re-runs client-side where the mocks apply.
async function gotoOdometerViaDrawer(page: Page) {
  await page.goto('/settings');
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('link', { name: 'Log Odometer' }).click();
  await expect(page).toHaveURL('/odometer');
}

/** Pick sample.jpg in the odometer photo input and send it from the preview. */
async function readPhoto(page: Page) {
  await page.setInputFiles('input[type="file"][accept="image/*"]', FIXTURE);
  await page.getByRole('button', { name: 'Send for OCR', exact: true }).click();
}

async function readAndUse(page: Page) {
  await readPhoto(page);
  await page.getByRole('button', { name: 'Use', exact: true }).click();
  await expect(page.locator('#odo-only')).toHaveValue('45412');
}

const attachButton = (page: Page) =>
  page.getByRole('button', { name: /Attach photo to this record/ });

test('no photo button when OCR is off', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { enabled: false });
  await gotoOdometerViaDrawer(page);

  await expect(page.locator('#odo-only')).toHaveValue('45100');
  await expect(page.getByRole('button', { name: 'Read odometer from photo' })).toHaveCount(0);
});

test('a read reading fills the odometer and unlocks Log and Equip', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  await gotoOdometerViaDrawer(page);

  await readPhoto(page);
  const card = page.getByRole('status').filter({ hasText: 'Detected:' });
  await expect(card).toContainText('45,412 mi');
  await page.getByRole('button', { name: 'Use', exact: true }).click();

  await expect(page.locator('#odo-only')).toHaveValue('45412');
  await expect(page.getByText('prefilled')).toBeHidden();
  await expect(page.getByRole('button', { name: 'Log odometer' })).toBeEnabled();
  await expect(page.getByTestId('equip-8')).toBeEnabled();
});

test('Discard leaves the prefill alone', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  await gotoOdometerViaDrawer(page);

  await readPhoto(page);
  await page.getByRole('button', { name: 'Discard', exact: true }).click();

  await expect(page.getByText('Detected:')).toHaveCount(0);
  await expect(page.locator('#odo-only')).toHaveValue('45100');
  await expect(page.getByRole('button', { name: 'Log odometer' })).toBeDisabled();
});

test('a lower reading warns; Use anyway fills it with no second prompt', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 43812 });
  await gotoOdometerViaDrawer(page);

  await readPhoto(page);
  await expect(page.getByRole('alert')).toContainText('lower than last reading (45,100 mi)');
  await page.getByRole('button', { name: 'Use anyway', exact: true }).click();

  await expect(page.locator('#odo-only')).toHaveValue('43812');
  await expect(page.getByTestId('smart-check-chip')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Log odometer' })).toBeEnabled();
});

test('attach on: Log posts multipart with the payload and the photo', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  const seen = await captureOdometerPost(page);
  await gotoOdometerViaDrawer(page);

  await readAndUse(page);
  await expect(attachButton(page)).toHaveAttribute('aria-pressed', 'true');
  await page.getByRole('button', { name: 'Log odometer' }).click();
  await page.waitForURL(/\/maintenance\?vehicleId=1$/);

  expect(seen.request?.headers()['content-type']).toContain('multipart/form-data');
  const body = seen.request?.postData() ?? '';
  expect(body).toContain('name="odometerImage"');
  expect(body).toContain('name="payload"');
  expect(body).toContain('"odometer":45412');
});

test('attach off: Log posts JSON', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  const seen = await captureOdometerPost(page);
  await gotoOdometerViaDrawer(page);

  await readAndUse(page);
  await attachButton(page).click();
  await expect(attachButton(page)).toHaveAttribute('aria-pressed', 'false');
  await page.getByRole('button', { name: 'Log odometer' }).click();
  await page.waitForURL(/\/maintenance\?vehicleId=1$/);

  expect(seen.request?.headers()['content-type']).toContain('application/json');
});

test('Equip carries the photo', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  const seen = await captureOdometerPost(page);
  await gotoOdometerViaDrawer(page);

  await readAndUse(page);
  await page.getByTestId('equip-8').click();
  await page.waitForURL(/\/maintenance\?vehicleId=1$/);

  expect(seen.request?.headers()['content-type']).toContain('multipart/form-data');
  const body = seen.request?.postData() ?? '';
  expect(body).toContain('name="odometerImage"');
  expect(body).toContain('"setEquipped":{"equipmentId":8,"equipped":true}');
});

/**
 * Aborting /api/odometer produces the same network-error rejection real
 * offline does — WebKit can't drive the real offline / service-worker path
 * (same approach as odometer-entry.spec.ts).
 */
test('network failure queues text-only and lands on History', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  await page.route('**/api/odometer', (route) => route.abort('failed'));
  await gotoOdometerViaDrawer(page);

  await readAndUse(page);
  await page.getByRole('button', { name: 'Log odometer' }).click();
  await page.waitForURL(/\/history\?vehicleId=1$/);

  const queued = (await odometerRows(page)).filter((r) => r.status === 'queued');
  expect(queued).toHaveLength(1);
  expect(queued[0].input.odometer).toBe(45412);
  const keys = Object.keys(queued[0].input);
  for (const k of ['photo', 'image', 'odometerImage']) expect(keys).not.toContain(k);
});

test('photo without a date shows the no-date cue', async ({ page }) => {
  await baseStubs(page);
  await ocrStub(page, { odometer: 45412 });
  await gotoOdometerViaDrawer(page);

  // sample.jpg carries no DateTimeOriginal (see photo-date-prefill.spec.ts).
  await readPhoto(page);
  await expect(page.getByTestId('photo-date-cue')).toContainText('no date in photo');
});

const TRUCK = { id: 1, year: 2021, make: 'Toyota', model: 'Tacoma' };
const JEEP = { id: 2, year: 2019, make: 'Jeep', model: 'Wrangler' };

/** Two vehicles: the truck (45,100, last logged) and the Jeep (88,000). */
async function twoVehicleStubs(page: Page) {
  await page.route('**/api/vehicles', (route) => route.fulfill({ json: [TRUCK, JEEP] }));
  await page.route('**/api/vehicle/last-fuelup**', (route) => route.fulfill({ json: null }));
  await page.route('**/api/vehicle/equipment**', (route) => route.fulfill({ json: [] }));
  await page.route('**/api/vehicle/info**', (route) => {
    const vid = new URL(route.request().url()).searchParams.get('vehicleId');
    return route.fulfill({ json: { lastReportedOdometer: vid === '2' ? 88000 : 45100 } });
  });
  await seedPrefs(page, { lastVehicleId: 1 });
}

/** Land on /odometer?vehicleId=2 client-side, via the picker. */
async function gotoJeep(page: Page) {
  await gotoOdometerViaDrawer(page);
  await page.getByRole('link', { name: /Tacoma/ }).click();
  await page.getByRole('button', { name: /Wrangler/ }).click();
  await expect(page).toHaveURL('/odometer?vehicleId=2');
  await expect(page.locator('#odo-only')).toHaveValue('88000');
}

/** "Log Odometer" from the drawer reuses this page for the saved vehicle (the
 *  truck) — the re-seed path, unlike the picker, which remounts the page. */
async function switchToTruck(page: Page) {
  // The picker saved the Jeep as the last vehicle; point it back at the truck.
  await page.evaluate(() =>
    localStorage.setItem('quicklogger.prefs', JSON.stringify({ lastVehicleId: 1 }))
  );
  await page.getByRole('button', { name: 'Open menu' }).click();
  await page.getByRole('link', { name: 'Log Odometer' }).click();
  await expect(page).toHaveURL('/odometer');
  await expect(page.locator('#odo-only')).toHaveValue('45100');
}

test('switching vehicle drops the photo', async ({ page }) => {
  await twoVehicleStubs(page);
  await ocrStub(page, { odometer: 88412 });
  await gotoJeep(page);

  await readPhoto(page);
  await page.getByRole('button', { name: 'Use', exact: true }).click();
  await expect(page.locator('#odo-only')).toHaveValue('88412');
  await expect(attachButton(page)).toBeVisible();
  // A second read left unanswered on the card.
  await readPhoto(page);
  await expect(page.getByText('Detected:')).toBeVisible();
  await expect(page.getByTestId('photo-date-cue')).toBeVisible();

  await switchToTruck(page);
  await expect(attachButton(page)).toHaveCount(0);
  await expect(page.getByText('Detected:')).toHaveCount(0);
  await expect(page.getByTestId('photo-date-cue')).toHaveCount(0);
});

test('a read still in flight when the vehicle changes is dropped', async ({ page }) => {
  await twoVehicleStubs(page);
  // Each read waits for its own release, so they can finish in a set order.
  const releases: (() => void)[] = [];
  await page.route('**/api/ocr', async (route) => {
    if (route.request().method() === 'GET') {
      return route.fulfill({ json: { enabled: true, modes: ['odometer'] } });
    }
    await new Promise<void>((r) => releases.push(r));
    return route.fulfill({ json: { mode: 'odometer', odometer: 88412 } });
  });
  await gotoJeep(page);

  await readPhoto(page);
  const chip = page.getByRole('button', { name: 'Read odometer from photo' });
  await expect(chip).toBeDisabled();
  await expect(chip).toContainText('Reading photo…');
  await switchToTruck(page);

  // The Jeep's read is still held, but the truck's chip is free.
  await expect(chip).toBeEnabled();
  await expect(chip).toContainText('Odometer photo');
  await expect(attachButton(page)).toHaveCount(0);

  // Start a read on the truck, then let the Jeep's read return first.
  await readPhoto(page);
  await expect(chip).toContainText('Reading photo…');
  await expect.poll(() => releases.length).toBe(2);
  const jeepResponse = page.waitForResponse('**/api/ocr');
  releases[0]();
  await jeepResponse;
  // Proving an absence: give the stale result time to land if it were going to.
  await page.waitForTimeout(300);
  await expect(page.getByText('Detected:')).toHaveCount(0);
  await expect(chip).toContainText('Reading photo…');

  // The truck's own read still lands.
  releases[1]();
  await expect(page.getByRole('status').filter({ hasText: 'Detected:' })).toContainText(
    '88,412 mi'
  );
  await expect(chip).toContainText('Odometer photo');
});

import { expect, test, type Page } from '@playwright/test';
import { extendedFields } from '../src/analytics/dates';

test.use({ timezoneId: 'America/Los_Angeles' });

const date = '2024-02-29';
const activities = Array.from({ length: 2501 }, (_, i) => ({
  id: String(9007199254740993n + BigInt(i)), date, type: 'running', name: null,
  distance_m: 1000, duration_s: 420, average_hr: 145,
  ...Object.fromEntries(extendedFields.map(([key]) => [key,key === 'cadence_spm' ? 165 : null])),
}));
const coverage = [
  { date, source: 'activities', attempt_state: 'failed', evidence: 'success_with_data',
    attempted_at: '2024-03-03T12:00:00Z', succeeded_at: '2024-03-02T12:00:00Z',
    item_count: 2501, quality: 'validated', error_code: 'http_503',
    reconciliation: 'verified', observed_count: 2501, missing_count: 0 },
  { date, source: 'sleep', attempt_state: 'partial', evidence: null,
    attempted_at: '2024-03-03T12:00:00Z', succeeded_at: null, item_count: null, quality: null, error_code: null },
];

async function setup(page: Page) {
  const state = { denied: false, deniedSecond: false, invalidCredentials: false, failPage: false, duplicate: false,
    conflict: false, logoutFails: false, pause: false, pauseAuth: false, legacy: 0, pending: 0,
    authPending: 0, pausePlanning: false, planningPending: 0, pages: 0, unexpected: [] as string[] };
  let release = () => {};
  const wait = () => new Promise<void>(resolve => { release = resolve; });
  let releasePlanning = () => {};
  let releaseAuth = () => {};
  const waitAuth = () => new Promise<void>(resolve => { releaseAuth = resolve; });
  await page.clock.setFixedTime(new Date('2024-03-04T23:30:00Z'));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.hostname === 'fonts.googleapis.com' && url.pathname === '/css2') return route.fulfill({ body: '', contentType: 'text/css' });
    if (url.origin === 'https://analytics-fixture.invalid') {
      if (url.pathname === '/auth/v1/token') {
        if (state.invalidCredentials) return route.fulfill({ status: 400, json: { msg: 'Invalid login credentials' } });
        if (state.pauseAuth) {
          state.pauseAuth = false;
          state.authPending++;
          await waitAuth();
        }
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        const email = route.request().postDataJSON().email as string;
        const userId = email === 'second@example.invalid' ? 'second-user' : 'synthetic-user';
        return route.fulfill({ json: {
          access_token: `${encode({ alg: 'HS256' })}.${encode({ sub: userId, exp: 2147483647 })}.c3ludGhldGlj`,
          refresh_token: 'synthetic-token', expires_in: 3600, token_type: 'bearer',
          user: { id: userId, aud: 'authenticated', email,
            app_metadata: {}, user_metadata: {}, created_at: '2024-01-01T00:00:00Z' },
        } });
      }
      if (url.pathname === '/auth/v1/logout') {
        return state.logoutFails ? route.fulfill({ status: 400, json: { message: 'synthetic' } }) : route.fulfill({ status: 204 });
      }
      if (url.pathname.startsWith('/rest/v1/rpc/')) {
        const fn = url.pathname.split('/').at(-1);
        const args = route.request().postDataJSON();
        const auth = route.request().headers().authorization?.split('.')[1];
        const second = auth && JSON.parse(Buffer.from(auth, 'base64url').toString()).sub === 'second-user';
        if (fn === 'planning_list_cycles_v1') {
          if (state.deniedSecond && second) return route.fulfill({ status: 403, json: { code: '42501' } });
          if (state.pausePlanning) {
            state.pausePlanning = false;
            state.planningPending++;
            await new Promise<void>(resolve => { releasePlanning = resolve; });
          }
          return route.fulfill({json: {revision: '1', count: 1, has_more: false, next_cursor: null, rows: [{
            id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c201', name: 'Ciclo privato sintetico',
            start_date: '2024-02-26', end_date: '2024-03-10', timezone: 'Europe/Rome', status: 'draft', revision: '1',
          }]}});
        }
        const archiveActivities = second ? [] : activities;
        const archiveCoverage = second ? [] : state.conflict ? [
          { ...coverage[0], attempt_state: 'success_empty', evidence: 'success_empty', item_count: 0,
            quality: 'source_empty', reconciliation: 'conflict', observed_count: 0, missing_count: 2501 },
          coverage[1],
        ] : coverage;
        if (fn === 'dashboard_data') state.legacy++;
        if (fn === 'dashboard_metadata_v2') {
          if (state.denied || (state.deniedSecond && second)) return route.fulfill({ status: 403, json: { code: '42501' } });
          return route.fulfill({ json: {
            api_version: 2, schema_version: 34, revision: '1', reliability_version: 1,
            coverage_status: second ? 'unknown' : 'available', updated_at: '2024-03-02T12:00:00Z',
            anomalies: { activities: 0, daily: 0 }, activities: { min: second ? null : date, max: second ? null : date, count: archiveActivities.length },
            daily: { min: null, max: null, count: 0 }, coverage: { min: second ? null : date, max: second ? null : date, count: archiveCoverage.length },
          } });
        }
        if (['dashboard_activities_v2','dashboard_daily_v2','dashboard_coverage_v2'].includes(fn ?? '')) {
          const source = fn === 'dashboard_activities_v2' ? archiveActivities : fn === 'dashboard_coverage_v2' ? archiveCoverage : [];
          const start = args.p_after_key ? activities.findIndex(row => row.id === args.p_after_key) + 1 : 0;
          if (fn === 'dashboard_activities_v2') {
            state.pages++;
            if (start && state.failPage) return route.fulfill({ status: 500, json: { code: 'XX000' } });
            if (state.pause) {
              state.pause = false;
              state.pending++;
              await wait();
            }
          }
          const rows = source.slice(start, start + 250);
          if (fn === 'dashboard_activities_v2' && start && state.duplicate) rows[0] = activities[0];
          const has_more = start + rows.length < source.length;
          return route.fulfill({ json: { rows, count: rows.length, limit: 250, revision: '1', has_more,
            next_cursor: has_more ? { date, key: activities[start + rows.length - 1].id } : null } });
        }
      }
    }
    state.unexpected.push(url.origin + url.pathname);
    return route.abort();
  });
  return { state, resume: () => release(), resumeAuth: () => releaseAuth(), resumePlanning: () => releasePlanning() };
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await navigateTo(page, 'quality');
}

async function navigateTo(page: Page, id: string) {
  // Wait for the authenticated shell before using visibility to choose the navigation.
  await expect(page.locator('.v4-app-shell')).toBeVisible();
  const desktopItem = page.locator(`.v4-sidebar [data-nav-id="${id}"]`);
  if (await desktopItem.isVisible().catch(() => false)) {
    await desktopItem.click();
    return;
  }
  const mobileItem = page.locator(`.v4-bottom-navigation [data-nav-id="${id}"]`);
  if (await mobileItem.isVisible().catch(() => false)) {
    await mobileItem.click();
    return;
  }
  const desktopMore = page.locator('.v4-sidebar .v4-more-trigger');
  const more = await desktopMore.isVisible().catch(() => false)
    ? desktopMore
    : page.locator('.v4-bottom-navigation .v4-mobile-more');
  if (await more.getAttribute('aria-expanded') !== 'true') await more.click();
  if (await desktopItem.isVisible().catch(() => false)) await desktopItem.click();
  else await mobileItem.click();
}

test('V2 paginates past 2000, reconciles coverage and exports a local repair plan', async ({ page, isMobile }) => {
  await page.setViewportSize({ width: isMobile ? 390 : 1440, height: 900 });
  const { state } = await setup(page);
  await signIn(page);
  const quality = page.getByRole('region', { name: 'Qualità dei dati', exact: true });
  await expect(quality.getByText(/Attività 2501\/2501/)).toBeVisible();
  expect(state.pages).toBe(11);
  await expect(quality.getByText(/Cadenza media .*2501\/2501/)).toBeVisible();
  await quality.getByLabel('Stato').selectOption('historical');
  const table = quality.getByRole('table');
  await expect(table.getByRole('row').nth(1)).toContainText('Fallita');
  await expect(table.getByRole('row').nth(1)).toContainText('Storica');
  await expect(table.getByRole('row').nth(1)).toContainText('Con dati');
  await quality.getByLabel('Fonte').selectOption('sleep');
  await quality.getByLabel('Stato').selectOption('partial');
  await expect(table.getByRole('row').nth(1)).toContainText('Parziale');
  const pending = page.waitForEvent('download');
  await quality.getByRole('button', { name: 'Esporta piano di recupero' }).click();
  const file = await pending;
  expect(file.suggestedFilename()).toBe('garmin-piano-recupero.json');
  const { readFile } = await import('node:fs/promises');
  const tasks = JSON.parse(await readFile(await file.path(), 'utf8'));
  expect(tasks).toContainEqual({ date, source: 'sleep' });
  expect(Object.keys(tasks[0]).sort()).toEqual(['date','source']);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(isMobile ? 390 : 1440);
  expect(state.legacy).toBe(0);
  expect(state.unexpected).toEqual([]);
});

test('403 and page errors keep incomplete archives out of analytics', async ({ page }) => {
  const { state } = await setup(page);
  state.denied = true;
  await signIn(page);
  await expect(page.getByRole('alert')).toHaveText('Accesso negato all’archivio.');
  state.denied = false;
  state.failPage = true;
  await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('Lettura dell’archivio non riuscita. Riprova.');
  await expect(page.getByRole('table')).toHaveCount(0);
  state.failPage = false;
  await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();
  expect(state.legacy).toBe(0);
  expect(state.unexpected).toEqual([]);
});

test('valid Auth session remains distinct from allowlist authorization denial', async ({ page }) => {
  const { state } = await setup(page);
  state.denied = true;
  await page.goto('/');
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await expect(page.getByRole('heading', { name: /La tua performance/ })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Accesso negato all’archivio.');
  await expect(page.getByLabel('Email')).toHaveCount(0);
  await expect(page.locator('.metric-grid')).toHaveCount(0);
  await expect(page.getByRole('table')).toHaveCount(0);
  expect(state.pages).toBe(0);
  expect(state.unexpected).toEqual([]);
});

test('invalid credentials stay on the login screen and never become an archive denial', async ({ page }) => {
  const { state } = await setup(page);
  state.invalidCredentials = true;
  await page.goto('/');
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-invalid-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await expect(page.getByRole('alert')).toHaveText('Accesso non riuscito. Verifica le credenziali e riprova.');
  await expect(page.getByRole('heading', { name: /Bentornato/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /La tua performance/ })).toHaveCount(0);
  expect(state.pages).toBe(0);
  expect(state.unexpected).toEqual([]);
});

test('Auth response and event complete before the dashboard session is rendered', async ({ page }) => {
  const { state, resumeAuth } = await setup(page);
  state.pauseAuth = true;
  await page.goto('/');
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await expect.poll(() => state.authPending).toBe(1);
  await expect(page.getByRole('heading', { name: /Bentornato/ })).toBeVisible();
  await expect(page.getByRole('heading', { name: /La tua performance/ })).toHaveCount(0);
  resumeAuth();
  await expect(page.getByRole('heading', { name: /La tua performance/ })).toBeVisible();
  await navigateTo(page, 'quality');
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();
  expect(state.unexpected).toEqual([]);
});

test('authorized to denied to authorized account transition keeps Auth and RPC authorization separate', async ({ page }) => {
  const { state } = await setup(page);
  await signIn(page);
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();

  await page.getByRole('button', { name: 'Disconnetti' }).click();
  await expect(page.getByRole('heading', { name: 'Bentornato.' })).toBeVisible();
  state.deniedSecond = true;
  await page.getByLabel('Email').fill('second@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await expect(page.getByRole('heading', { name: /Qualità dei dati/ })).toBeVisible();
  await expect(page.getByRole('alert')).toHaveText('Accesso negato all’archivio.');
  await expect(page.locator('.metric-grid')).toHaveCount(0);
  await expect(page.getByRole('table')).toHaveCount(0);

  await page.getByRole('button', { name: 'Disconnetti' }).click();
  await expect(page.getByRole('heading', { name: 'Bentornato.' })).toBeVisible();
  state.deniedSecond = false;
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await expect(page.getByRole('heading', { name: /Qualità dei dati/ })).toBeVisible();
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();
  expect(state.unexpected).toEqual([]);
});

test('failed remote logout still clears the local Auth session across reload', async ({ page }) => {
  const { state } = await setup(page);
  await signIn(page);
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();
  state.logoutFails = true;
  await page.getByRole('button', { name: 'Disconnetti' }).click();
  await expect(page.getByRole('alert')).toHaveText('Disconnessione remota non confermata. Accedi di nuovo per continuare.');
  await page.reload();
  await expect(page.getByRole('heading', { name: 'Bentornato.' })).toBeVisible();
  await expect(page.getByText(/Attività 2501\/2501/)).toHaveCount(0);
  expect(state.unexpected).toEqual([]);
});

test('V4 Planning, Goal Center and Performance previews are explicit and add no network calls', async ({ page }) => {
  const { state } = await setup(page);
  await signIn(page);
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();
  const pagesBefore = state.pages;

  await navigateTo(page, 'goals-preview');
  await expect(page.getByRole('heading', { name: 'Goal Center · anteprima V4', exact: true })).toBeVisible();
  await expect(page.getByText('Dati dimostrativi · esempio 28/40 km')).toBeVisible();
  await expect(page.getByRole('img', { name: /28 su 40 km, 70 percento/ })).toBeVisible();

  await navigateTo(page, 'planning-preview');
  await expect(page.getByRole('heading', { name: 'Planning · anteprima V4', exact: true })).toBeVisible();
  await expect(page.getByText(/Nessuna sessione è stata creata o salvata/)).toBeVisible();

  await navigateTo(page, 'performance-preview');
  await expect(page.getByRole('heading', { name: 'Performance Lab · anteprima V4', exact: true })).toBeVisible();
  await expect(page.getByText(/VO₂max Garmin non è esposto con unità verificate/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'VO₂max Garmin' })).toBeVisible();
  const vdot = page.locator('.v4-metric-card').filter({ hasText: 'VDOT' });
  await expect(vdot.locator('.v4-metric-card__value strong')).toHaveText('—');
  expect(state.pages).toBe(pagesBefore);
  expect(state.unexpected).toEqual([]);
});

test('V4 dashboard shell fits mobile and tablet widths without global horizontal overflow', async ({ page }) => {
  const { state } = await setup(page);
  await signIn(page);
  for (const width of [360, 390, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBeTruthy();
    await expect(page.getByRole('navigation', {
      name: width <= 650 ? 'Navigazione mobile' : 'Navigazione principale',
    })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Attiva tema light' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Disconnetti' })).toBeVisible();
  }
  expect(state.unexpected).toEqual([]);
});

test('range change and logout discard requests that finish late', async ({ page }) => {
  const { state, resume } = await setup(page);
  state.pause = true;
  await signIn(page);
  await expect.poll(() => state.pending).toBe(1);
  await page.getByLabel('Intervallo').selectOption('30');
  await expect(page.getByText(/Attività 2501\/2501/)).toBeVisible();
  resume();
  await expect(page.getByText(/2024-02-05 – 2024-03-05/)).toBeVisible();

  state.pause = true;
  await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
  await expect.poll(() => state.pending).toBe(2);
  await page.getByRole('button', { name: 'Disconnetti' }).click();
  await expect(page.getByLabel('Email')).toBeVisible();
  resume();
  await expect(page.getByText(/Attività 2501\/2501/)).toHaveCount(0);
  expect(state.legacy).toBe(0);
  expect(state.unexpected).toEqual([]);
});

test('conflict remains visible after retry and a second account never reads the first archive', async ({ page, isMobile }) => {
  await page.setViewportSize({ width: isMobile ? 375 : 1440, height: 900 });
  const { state, resume } = await setup(page);
  state.conflict = true;
  state.duplicate = true;
  await signIn(page);
  await expect(page.getByRole('alert')).toContainText('Pagina duplicata');
  state.duplicate = false;
  await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
  await page.getByLabel('Stato').selectOption('conflict');
  await expect(page.getByRole('table')).toContainText('2501 non restituite');
  await expect(page.getByRole('table')).toContainText('In conflitto');
  state.pause = true;
  state.logoutFails = true;
  await page.getByRole('button', { name: 'Aggiorna', exact: true }).click();
  await expect.poll(() => state.pending).toBe(1);
  await page.getByRole('button', { name: 'Disconnetti' }).click();
  await expect(page.getByRole('alert')).toContainText('Disconnessione remota non confermata');
  await page.getByLabel('Email').fill('second@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await navigateTo(page, 'quality');
  await expect(page.getByText(/Attività 0\/0/)).toBeVisible();
  resume();
  await expect(page.getByText(/Attività 2501\/2501/)).toHaveCount(0);
  expect(state.unexpected).toEqual([]);
});


test('Coach discards a late Planning snapshot after a switch to an excluded account', async ({page}) => {
  const {state, resumePlanning} = await setup(page);
  await signIn(page);
  state.pausePlanning = true;
  state.deniedSecond = true;
  try {
    await navigateTo(page, 'coach');
    await expect.poll(() => state.planningPending).toBe(1);
    await page.getByRole('button', {name: 'Disconnetti'}).click();
    await page.getByLabel('Email').fill('second@example.invalid');
    await page.getByLabel('Password').fill('synthetic-password');
    await page.getByRole('button', {name: /Accedi alla dashboard/}).click();
    await expect(page.getByText('Accesso Planning negato.', {exact: true})).toBeVisible();
  } finally {
    resumePlanning();
  }
  await expect(page.getByText(/Ciclo privato sintetico/)).toHaveCount(0);
  await expect(page.getByLabel('Ciclo Coach')).toHaveCount(0);
  expect(state.unexpected).toEqual([]);
});

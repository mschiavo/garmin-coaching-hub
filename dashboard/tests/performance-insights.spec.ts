import { expect, test } from '@playwright/test';
import path from 'node:path';

const fixture = {
  activities: [
    { id: 1, date: '2026-10-12', name: 'Corsa sintetica', type: 'running', distance_m: 8000, duration_s: 3000, average_hr: 145 },
    { id: 2, date: '2026-10-19', name: 'Corsa sintetica', type: 'running', distance_m: 8000, duration_s: 2990, average_hr: 145 },
    { id: 3, date: '2026-11-02', name: 'Corsa sintetica', type: 'running', distance_m: 10000, duration_s: 3900, average_hr: 150 },
    { id: 4, date: '2026-11-09', name: 'Corsa sintetica', type: 'running', distance_m: 8000, duration_s: 2960, average_hr: 145 },
    { id: 5, date: '2026-11-23', name: 'Allenamento sintetico', type: 'running', distance_m: null, duration_s: 3200, average_hr: null },
    { id: 6, date: '2026-12-02', name: 'Trail sintetico', type: 'trail_running', distance_m: 12000, duration_s: 5100, average_hr: 155 },
  ],
  daily: Array.from({ length: 28 }, (_, index) => ({
    date: new Date(Date.UTC(2026, 10, 9 + index)).toISOString().slice(0, 10),
    hrv: 48 + index % 4, resting_hr: 56, sleep_h: 7.2, stress: 24, bb_charged: 50, bb_drained: 38, steps: 8000,
  })),
  updated_at: '2026-12-06T05:30:00Z',
};

async function navigateTo(page: import('@playwright/test').Page, id: string) {
  const desktop = page.locator('.v4-sidebar [data-nav-id="' + id + '"]');
  const mobile = page.locator('.v4-bottom-navigation [data-nav-id="' + id + '"]');
  if (await desktop.isVisible().catch(() => false)) return desktop.click();
  await mobile.click();
}

function buildV2Archive() {
  const shift = (date: string, days: number) => { const d = new Date(date + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0, 10); };
  const activities: Record<string, unknown>[] = [];
  for (let week = '2026-06-15', id = 1; week <= '2026-11-30'; week = shift(week, 7)) {
    for (const day of [1, 2, 3]) activities.push({ id: String(id++), date: shift(week, day), type: 'running',
      name: 'Corsa sintetica', distance_m: 8000, duration_s: 3000, average_hr: 145,
      elevation_gain_m: null, elevation_loss_m: null, cadence_spm: null, power_w: null, temperature_c: null, fastest_1000_s: null,
      hr_zone_1_s: null, hr_zone_2_s: null, hr_zone_3_s: null, hr_zone_4_s: null, hr_zone_5_s: null });
  }
  activities.push({ id: String(activities.length + 1), date: '2026-12-02', type: 'running', name: 'Test 5 km',
    distance_m: 5000, duration_s: 1500, average_hr: 170, elevation_gain_m: null, elevation_loss_m: null, cadence_spm: null,
    power_w: null, temperature_c: null, fastest_1000_s: null, hr_zone_1_s: null, hr_zone_2_s: null, hr_zone_3_s: null,
    hr_zone_4_s: null, hr_zone_5_s: null });
  activities.push({ id: String(activities.length + 1), date: '2026-12-03', type: 'running', name: 'Corsa sintetica senza etichetta',
    distance_m: 9999, duration_s: 3352, moving_duration_s: 3348, average_hr: 165, elevation_gain_m: null, elevation_loss_m: null, cadence_spm: null,
    power_w: null, temperature_c: null, fastest_1000_s: null, hr_zone_1_s: null, hr_zone_2_s: null, hr_zone_3_s: null,
    hr_zone_4_s: null, hr_zone_5_s: null });
  const daily: Record<string, unknown>[] = Array.from({ length: 40 }, (_, i) => ({ date: shift('2026-11-03', i),
    sleep_h: 7.2, hrv: 50 + i % 3, resting_hr: 55, stress: 22, bb_charged: 55, bb_drained: 38, steps: 9000 }));
  const runCounts = new Map<string, number>();
  for (const row of activities) runCounts.set(String(row.date), (runCounts.get(String(row.date)) ?? 0) + 1);
  const coverage: Record<string, unknown>[] = [];
  for (let day = '2026-06-15'; day <= '2026-12-12'; day = shift(day, 1)) {
    const count = runCounts.get(day) ?? 0;
    coverage.push({ date: day, source: 'activities', attempt_state: count ? 'success_with_data' : 'success_empty',
      evidence: count ? 'success_with_data' : 'success_empty', attempted_at: day + 'T05:00:00Z', succeeded_at: day + 'T05:01:00Z',
      item_count: count, quality: count ? 'validated' : 'source_empty', error_code: null, reconciliation: 'verified',
      observed_count: count, missing_count: 0 });
  }
  for (const row of daily) for (const source of ['sleep', 'hrv', 'body_battery', 'stress']) coverage.push({
    date: String(row.date), source, attempt_state: 'success_with_data', evidence: 'success_with_data',
    attempted_at: String(row.date) + 'T05:00:00Z', succeeded_at: String(row.date) + 'T05:01:00Z',
    item_count: 1, quality: 'validated', error_code: null, reconciliation: null, observed_count: 1, missing_count: 0,
  });
  activities.sort((a, b) => String(a.date).localeCompare(String(b.date)) || Number(a.id) - Number(b.id));
  daily.sort((a, b) => String(a.date).localeCompare(String(b.date)));
  coverage.sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.source).localeCompare(String(b.source)));
  const extent = (rows: Record<string, unknown>[]) => ({ min: rows.length ? String(rows[0].date) : null,
    max: rows.length ? String(rows[rows.length - 1].date) : null, count: rows.length });
  return { activities, daily, coverage, extent };
}

test('Performance Insights is understandable and responsive with unknown archive coverage', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.origin === 'https://fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' });
    if (url.origin === 'https://analytics-fixture.invalid') {
      if (url.pathname === '/auth/v1/token') {
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        return route.fulfill({ json: { access_token: encode({ alg: 'HS256' }) + '.' + encode({ sub: 'synthetic-user', exp: 2147483647 }) + '.test',
          refresh_token: 'synthetic-token', expires_in: 3600, token_type: 'bearer',
          user: { id: 'synthetic-user', aud: 'authenticated', email: 'runner@example.invalid', app_metadata: {}, user_metadata: {}, created_at: fixture.updated_at } } });
      }
      if (url.pathname === '/rest/v1/rpc/dashboard_metadata_v2') return route.fulfill({ status: 404, json: { code: 'PGRST202' } });
      if (url.pathname === '/rest/v1/rpc/dashboard_data') return route.fulfill({ json: fixture });
    }
    return route.abort();
  });
  await page.goto('/');
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await navigateTo(page, 'performance');
  await expect(page.getByRole('heading', { name: 'Evoluzione del volume podistico' })).toBeVisible();
  await expect(page.getByText('API legacy: la copertura è sconosciuta')).toBeVisible();
  await expect(page.getByText(/Nessuna settimana completa con copertura verificata/)).toBeVisible();
  await expect(page.getByText(/Previsione non disponibile/)).toBeVisible();
  await expect(page.getByText(/La copertura delle due finestre di quattro settimane non è completa/).first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth));
  expect(errors).toEqual([]);
});

test('verified archive shows volume, comparable efficiency and only confirmed race projections', async ({ page, isMobile }, testInfo) => {
  const source = buildV2Archive();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.clock.install({ time: new Date('2026-12-13T10:00:00Z') });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.origin === 'https://fonts.googleapis.com') return route.fulfill({ contentType: 'text/css', body: '' });
    if (url.origin === 'https://analytics-fixture.invalid') {
      if (url.pathname === '/auth/v1/token') {
        const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
        return route.fulfill({ json: { access_token: encode({ alg: 'HS256' }) + '.' + encode({ sub: 'synthetic-user', exp: 2147483647 }) + '.test',
          refresh_token: 'synthetic-token', expires_in: 3600, token_type: 'bearer',
          user: { id: 'synthetic-user', aud: 'authenticated', email: 'runner@example.invalid', app_metadata: {}, user_metadata: {}, created_at: '2026-12-13T10:00:00Z' } } });
      }
      if (url.pathname === '/rest/v1/rpc/dashboard_metadata_v2') {
        const args = route.request().postDataJSON() as { p_start?: string; p_end: string };
        const select = (rows: Record<string, unknown>[]) => rows.filter(row => String(row.date) <= args.p_end && (!args.p_start || String(row.date) >= args.p_start));
        const activities = select(source.activities), daily = select(source.daily), coverage = select(source.coverage);
        const extent = (rows: Record<string, unknown>[]) => ({ min: rows.length ? String(rows[0].date) : null, max: rows.length ? String(rows.at(-1)?.date) : null, count: rows.length });
        return route.fulfill({ json: { api_version: 2, schema_version: 34, reliability_version: 1, revision: '7',
          activities: extent(activities), daily: extent(daily), coverage: extent(coverage), coverage_status: coverage.length ? 'available' : 'unknown',
          anomalies: { activities: 0, daily: 0 }, updated_at: '2026-12-13T05:00:00Z' } });
      }
      const collection = url.pathname.includes('dashboard_activities_v2') ? 'activities' :
        url.pathname.includes('dashboard_daily_v2') ? 'daily' : url.pathname.includes('dashboard_coverage_v2') ? 'coverage' : null;
      if (collection) {
        const args = route.request().postDataJSON() as { p_start: string; p_end: string; p_after_date?: string; p_after_key?: string };
        let rows = source[collection].filter(row => String(row.date) >= args.p_start && String(row.date) <= args.p_end);
        const key = (row: Record<string, unknown>) => collection === 'activities' ? String(row.id) : collection === 'coverage' ? String(row.source) : '';
        if (args.p_after_date) rows = rows.filter(row => String(row.date) > args.p_after_date! ||
          (String(row.date) === args.p_after_date && key(row) > (args.p_after_key ?? '')));
        const selected = rows.slice(0, 250), more = rows.length > selected.length, last = selected.at(-1);
        return route.fulfill({ json: { revision: '7', limit: 250, count: selected.length, has_more: more,
          next_cursor: more && last ? { date: last.date, ...(collection === 'activities' ? { key: last.id } : collection === 'coverage' ? { key: last.source } : {}) } : null,
          rows: selected } });
      }
    }
    return route.abort();
  });
  await page.goto('/');
  await page.getByLabel('Email').fill('runner@example.invalid');
  await page.getByLabel('Password').fill('synthetic-password');
  await page.getByRole('button', { name: /Accedi alla dashboard/ }).click();
  await navigateTo(page, 'performance');
  await expect(page.getByText('Trend stabile', { exact: true })).toBeVisible();
  await expect(page.getByText(/Trend volume 4 settimane:/)).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Ritmo a frequenza cardiaca simile' })).toBeVisible();
  const weeklyTableRegion = page.getByRole('region', { name: 'Settimane recenti, scorribili orizzontalmente' });
  if (isMobile) {
    await expect(weeklyTableRegion.getByText('Scorri la tabella orizzontalmente per vedere tutte le colonne.')).toBeVisible();
    expect(await weeklyTableRegion.evaluate(node => node.scrollWidth)).toBeGreaterThan(await weeklyTableRegion.evaluate(node => node.clientWidth));
  }
  await expect(page.getByText('Previsione non disponibile. Serve, negli ultimi 90 giorni')).toHaveCount(0);
  const candidateId = String(source.activities.find(row => row.name === 'Corsa sintetica senza etichetta')?.id);
  await page.getByLabel('Attività candidata gara o test').selectOption(candidateId);
  await expect(page.getByText(/La distanza vicina a una misura standard identifica soltanto una candidata/)).toBeVisible();
  await expect(page.getByText(/durata Garmin registrata 55:52 · tempo in movimento Garmin 55:48/)).toBeVisible();
  const raceConfirmation = page.getByLabel('Confermo che questa attività era una gara o un test.');
  const currentFormConfirmation = page.getByLabel('Ritengo che questo riferimento storico rappresenti ancora la mia forma attuale.');
  await expect(raceConfirmation).not.toBeChecked();
  await expect(currentFormConfirmation).toBeDisabled();
  await expect(page.getByRole('table', { name: 'Stime Riegel condizionate al riferimento storico confermato' })).toHaveCount(0);
  await raceConfirmation.check();
  await expect(page.getByRole('table', { name: 'Stime Riegel condizionate al riferimento storico confermato' })).toBeVisible();
  const predictions = page.getByRole('table', { name: 'Stime Riegel condizionate al riferimento storico confermato' });
  await expect(predictions.getByText('Mezza maratona')).toBeVisible();
  await expect(predictions.getByRole('row')).toHaveCount(4);
  await expect(currentFormConfirmation).not.toBeDisabled();
  await expect(page.getByText(/Questa è una proiezione condizionata da un riferimento storico e non descrive automaticamente la forma attuale/)).toBeVisible();
  await currentFormConfirmation.check();
  await expect(page.getByText(/Hai indicato che il riferimento storico rappresenta ancora la tua forma attuale/)).toBeVisible();
  const savedPreference = await page.evaluate(() => Object.entries(localStorage).find(([key]) => key.startsWith('gch.performance-reference.v1.'))?.[1] ?? null);
  expect(savedPreference).not.toBeNull();
  expect(JSON.parse(savedPreference!)).toEqual({ referenceId: candidateId, raceConfirmed: true, currentFormConfirmed: true });
  expect(await page.evaluate(() => Object.keys(localStorage).some(key => key === 'gch.performance-reference.v1.synthetic-user'))).toBe(true);
  await page.reload();
  await navigateTo(page, 'performance');
  await expect(page.getByLabel('Attività candidata gara o test')).toHaveValue(candidateId);
  await expect(page.getByLabel('Confermo che questa attività era una gara o un test.')).toBeChecked();
  await expect(page.getByLabel('Ritengo che questo riferimento storico rappresenti ancora la mia forma attuale.')).toBeChecked();
  await page.getByRole('button', { name: 'Revoca conferma' }).click();
  await expect(raceConfirmation).not.toBeChecked();
  await expect(currentFormConfirmation).not.toBeChecked();
  await expect(page.getByRole('table', { name: 'Stime Riegel condizionate al riferimento storico confermato' })).toHaveCount(0);
  await raceConfirmation.check();
  await currentFormConfirmation.check();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(await page.evaluate(() => document.documentElement.clientWidth));
  await page.screenshot({ path: testInfo.outputPath(isMobile ? 'performance-insights-mobile.png' : 'performance-insights-desktop.png'), fullPage: true, animations: 'disabled' });
  const namedTestId = String(source.activities.find(row => row.name === 'Test 5 km')?.id);
  await page.getByLabel('Attività candidata gara o test').selectOption(namedTestId);
  await expect(page.getByText(/durata Garmin registrata 25:00 · tempo in movimento Garmin non esposto dall’API corrente/)).toBeVisible();
  await expect(page.getByLabel('Confermo che questa attività era una gara o un test.')).not.toBeChecked();
  expect(errors).toEqual([]);
});

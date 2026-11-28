import {test, expect} from '@playwright/test';

const email = process.env.GCH_E2E_ALLOWED_EMAIL;
const password = process.env.GCH_E2E_ALLOWED_PASSWORD;
if (!email || !password) throw new Error('Missing synthetic local Auth account');

function localDay(offset: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const date = new Date(`${values.year}-${values.month}-${values.day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

async function signIn(page) {
  await page.goto('/');
  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', {name: /Accedi alla dashboard/}).click();
  await expect(page.getByRole('heading', {name: /La tua performance/})).toBeVisible();
  await page.getByRole('button', {name: /Planning · V4.2/}).click();
  await expect(page.getByRole('heading', {name: 'Piano e analisi coach'})).toBeVisible();
}

test('authenticated Planning creates, reloads, links Garmin activity and applies a traceable coach proposal', async ({page}) => {
  const start = localDay(-7); const end = localDay(7); const id = Date.now().toString(36);
  const cycleName = `E2E ciclo ${id}`;
  await signIn(page);
  await page.getByLabel('Nome', {exact: true}).fill(cycleName);
  await page.getByLabel('Inizio').fill(start);
  await page.getByLabel('Fine').fill(end);
  await page.getByRole('button', {name: 'Salva ciclo'}).click();
  await expect(page.getByRole('status')).toContainText('Ciclo creato');
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});

  const planned = [
    {offset: -7, type: 'easy', title: `Seduta scoperta A ${id}`},
    {offset: -4, type: 'easy', title: `Seduta scoperta B ${id}`},
    {offset: -1, type: 'easy', title: `Seduta associata ${id}`},
    {offset: 2, type: 'quality', title: `Qualità futura ${id}`},
  ];
  for (const session of planned) {
    await page.getByLabel('Data').fill(localDay(session.offset));
    await page.getByLabel('Tipologia').selectOption(session.type);
    await page.getByLabel('Titolo').fill(session.title);
    await page.getByRole('button', {name: 'Salva seduta'}).click();
    await expect(page.getByRole('status')).toContainText('Seduta creata');
  }
  await expect(page.getByText(`Seduta associata ${id}`, {exact: false})).toBeVisible();
  await page.locator('.planning-live__sessions article').filter({hasText: `Seduta associata ${id}`}).locator('input[type="radio"]').check();
  await page.getByLabel('Attività Garmin da associare').selectOption('9010000000000001');
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Conferma collegamento'}).click();
  await expect(page.getByRole('status')).toContainText('Attività collegata manualmente');
  await expect(page.getByText('Attività 9010000000000001')).toBeVisible();

  await page.reload();
  await expect(page.getByLabel('Email')).toHaveCount(0);
  await page.getByRole('button', {name: /Planning · V4.2/}).click();
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await expect(page.getByText(`Qualità futura ${id}`, {exact: false})).toBeVisible();
  await expect(page.getByText('Attività 9010000000000001')).toBeVisible();
  await page.getByRole('button', {name: 'Analizza'}).click();
  await expect(page.getByText(/2 non associate con copertura verificata · 0 non valutabili/)).toBeVisible();
  await expect(page.getByRole('button', {name: 'Approva modifica'})).toBeEnabled();
  await page.getByRole('button', {name: 'Approva modifica'}).click();
  await expect(page.getByRole('status')).toContainText('Proposta approvata');
  await expect(page.getByText(`Qualità futura ${id} · versione facile proposta`, {exact: false})).toBeVisible();
  await expect(page.getByText('Approvata', {exact: false})).toBeVisible();

  await page.reload();
  await page.getByRole('button', {name: /Planning · V4.2/}).click();
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await expect(page.getByText(`Qualità futura ${id} · versione facile proposta`, {exact: false})).toBeVisible();
  await expect(page.getByText('Approvata', {exact: false})).toBeVisible();
});

test('authenticated user can reject and reload a persisted abstention decision', async ({page}) => {
  const start = localDay(-1); const end = localDay(7); const id = Date.now().toString(36);
  const cycleName = `E2E ciclo rifiuto ${id}`;
  await signIn(page);
  await page.getByLabel('Nome', {exact: true}).fill(cycleName);
  await page.getByLabel('Inizio').fill(start);
  await page.getByLabel('Fine').fill(end);
  await page.getByRole('button', {name: 'Salva ciclo'}).click();
  await expect(page.getByRole('status')).toContainText('Ciclo creato');
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await page.getByRole('button', {name: 'Analizza'}).click();
  await expect(page.getByText('Astensione', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Rifiuta proposta'})).toBeEnabled();
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Rifiuta proposta'}).click();
  await expect(page.getByRole('status')).toContainText('Rifiuto registrato');
  await expect(page.getByText('Rifiutata', {exact: false})).toBeVisible();
  await page.reload();
  await page.getByRole('button', {name: /Planning · V4.2/}).click();
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await expect(page.getByText('Rifiutata', {exact: false})).toBeVisible();
});

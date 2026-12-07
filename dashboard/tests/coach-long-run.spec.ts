import {test, expect} from '@playwright/test';

test('long-run review shows verified comparison, explicit coverage and missing-safe recovery on desktop and mobile', async ({page, isMobile}) => {
  await page.setViewportSize({width: isMobile ? 390 : 1280, height: 900});
  await page.goto('/tests/coach-long-run-preview.html');
  await page.getByText('Analisi, carico, Recovery e calendario · evidenze e limiti').click();
  const summary = page.getByRole('heading', {name: 'Riepilogo coach · settimana ISO'}).locator('..');
  await expect(summary).toContainText('1 con attività presenti ma non associate');
  await expect(summary).toContainText('1 attività senza link');
  await expect(summary).toContainText('1 corse nella finestra osservata');
  await summary.getByText('Copertura Recovery per fonte · contesto descrittivo').click();
  await expect(summary).toContainText('HRV');
  const volume = page.getByRole('heading', {name: 'Volume di corsa nel ciclo'}).locator('..');
  await expect(volume.getByRole('heading', {name: 'Distanza settimanale osservata'})).toBeVisible();
  await expect(volume.locator('.recharts-legend-wrapper')).toContainText('Verificata');
  await expect(volume.locator('.recharts-legend-wrapper')).toContainText('Parziale / ignota');
  await volume.getByText('Dettaglio settimanale di volume, uscite e lunghi').click();
  if (isMobile) {
    await expect(volume.locator('.coach-center__volume-mobile article')).toHaveCount(5);
    await expect(volume.locator('.coach-center__volume-mobile')).toContainText('6 km');
  } else {
    await expect(volume.getByRole('table').getByRole('columnheader', {name: 'Copertura'})).toBeVisible();
    await expect(volume.getByRole('table')).toContainText('6 km');
  }
  const review = page.getByRole('heading', {name: 'Lunghi di corsa · dati osservati'}).locator('..');
  await expect(review).toContainText('Lungo domenicale');
  await expect(review).toContainText('Attività associata e verificata');
  await expect(review).toContainText('13,7 km');
  await expect(review).toContainText('sonno 7,4 h');
  await expect(review).toContainText('HRV 51');
  await review.getByText('Body Battery e stress · acquisizione conclusa').click();
  await expect(review).toContainText('Caricata 55 · acquisizione conclusa');
  await expect(review).toContainText('stress 12 · acquisizione conclusa');
  await expect(review).toContainText('Nessuna attività rilevata nella copertura verificata');
  await expect(review).toContainText('Lungo senza attività registrata');
  await expect(review).toContainText('Prossimo lungo');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(isMobile ? 390 : 1280);
  await page.screenshot({path: `test-results/v44-coach-${isMobile ? 'mobile-390x900' : 'desktop-1280x900'}.png`, fullPage: true});
});

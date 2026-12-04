import {test, expect} from '@playwright/test';

test('long-run review shows verified comparison, explicit coverage and missing-safe recovery on desktop and mobile', async ({page, isMobile}) => {
  await page.setViewportSize({width: isMobile ? 390 : 1280, height: 900});
  await page.goto('/tests/coach-long-run-preview.html');
  const review = page.getByRole('heading', {name: 'Lunghi di corsa · dati osservati'}).locator('..');
  await expect(review).toContainText('Lungo domenicale');
  await expect(review).toContainText('Attività associata e verificata');
  await expect(review).toContainText('13,7 km');
  await expect(review).toContainText('sonno 7,4 h');
  await expect(review).toContainText('HRV 51');
  await expect(review).toContainText('Nessuna attività rilevata nella copertura verificata');
  await expect(review).toContainText('Lungo senza attività registrata');
  await expect(review).toContainText('Prossimo lungo');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(isMobile ? 390 : 1280);
  await page.screenshot({path: `test-results/v44-long-run-${isMobile ? 'mobile-390x900' : 'desktop-1280x900'}.png`, fullPage: true});
});

import {test, expect} from '@playwright/test';

test('Coach Center mostra proposta deterministica e persiste solo il rifiuto esplicito', async ({page}) => {
  await page.goto('/tests/coach-operational-preview.html');
  await page.getByText('Analisi, carico, Recovery e calendario · evidenze e limiti').click();
  const proposal = page.getByRole('heading', {name: 'Valutazione e proposta del giorno'}).locator('xpath=../../..');
  await expect(proposal).toContainText('Rivedere una seduta futura');
  await expect(proposal).toContainText('2 non hanno un’attività in giorni con copertura verificata');
  await expect(proposal).toContainText('Qualità');
  await expect(proposal).toContainText('gch-coach-rules/0.1.0');
  await expect(page.getByRole('heading', {name: 'Analisi coach'})).toHaveCount(0);
  await expect(proposal.getByRole('button', {name: 'Approva modifica'})).toBeEnabled();
  page.once('dialog', dialog => dialog.accept());
  await proposal.getByRole('button', {name: 'Rifiuta proposta'}).click();
  await expect(page.getByText('Rifiuto registrato.', {exact: true})).toBeVisible();
  const history = page.getByRole('heading', {name: 'Decisioni persistenti'}).locator('..');
  await expect(history).toContainText('Rifiutata');
  await expect(proposal.getByRole('button', {name: 'Rifiuta proposta'})).toBeDisabled();
});

test('Coach Center richiede conferma esplicita prima di applicare una modifica approvata', async ({page}) => {
  await page.goto('/tests/coach-operational-preview.html');
  await page.getByText('Analisi, carico, Recovery e calendario · evidenze e limiti').click();
  const proposal = page.getByRole('heading', {name: 'Valutazione e proposta del giorno'}).locator('xpath=../../..');
  let prompt = '';
  page.once('dialog', async dialog => { prompt = dialog.message(); await dialog.accept(); });
  await proposal.getByRole('button', {name: 'Approva modifica'}).click();
  await expect(page.getByText('Proposta approvata, applicata e registrata.', {exact: true})).toBeVisible();
  expect(prompt).toContain('Applicare la modifica alla seduta pianificata');
  await expect(page.getByRole('heading', {name: 'Decisioni persistenti'}).locator('..')).toContainText('Qualità → Qualità · versione facile proposta');
});

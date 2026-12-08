import {test, expect, type Page} from '@playwright/test';

const email = process.env.GCH_E2E_ALLOWED_EMAIL;
const password = process.env.GCH_E2E_ALLOWED_PASSWORD;
const linkedActivityId = process.env.GCH_E2E_LINK_ACTIVITY_ID;
if (!email || !password || !linkedActivityId || !/^[1-9][0-9]{0,18}$/.test(linkedActivityId)) throw new Error('Missing synthetic local Auth fixture');

function localDay(offset: number) {
  const parts = new Intl.DateTimeFormat('en-CA', {timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit'}).formatToParts(new Date());
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
  const date = new Date(`${values.year}-${values.month}-${values.day}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  return date.toISOString().slice(0, 10);
}

function isoWeekBucketCount(start: string, end: string) {
  const monday = (iso: string) => {
    const date = new Date(`${iso}T00:00:00.000Z`);
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
    return date.getTime();
  };
  return Math.round((monday(end) - monday(start)) / 604800000) + 1;
}

function isoWeekStart(iso: string) {
  const date = new Date(`${iso}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7));
  return date.toISOString().slice(0, 10);
}

async function openPlanning(page: Page) {
  const navigation = page.getByRole('navigation', {name: 'Navigazione principale'});
  await navigation.getByRole('button', {name: 'Apri altre sezioni'}).click();
  await navigation.getByRole('button', {name: 'Planning · V4.2', exact: true}).click();
  await expect(page.getByRole('heading', {name: 'Piano e analisi coach'})).toBeVisible();
}

async function openCoach(page: Page) {
  const navigation = page.getByRole('navigation', {name: 'Navigazione principale'});
  const item = navigation.getByRole('button', {name: 'Coach', exact: true});
  if (!(await item.isVisible())) await navigation.getByRole('button', {name: 'Apri altre sezioni'}).click();
  await item.click();
  const coach = page.getByRole('region', {name: 'Coach Center'});
  await expect(coach.getByRole('heading', {name: 'Coach Center'})).toBeVisible();
  return coach;
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByLabel('Email').fill(email!);
  await page.getByLabel('Password').fill(password!);
  await page.getByRole('button', {name: /Accedi alla dashboard/}).click();
  await expect(page.getByRole('heading', {name: /La tua performance/})).toBeVisible();
  await openPlanning(page);
}

test('authenticated Planning creates, reloads, links Garmin activity and applies a traceable coach proposal', async ({page}) => {
  const start = isoWeekStart(localDay(-10)); const end = localDay(7); const id = Date.now().toString(36);
  const cycleName = `E2E ciclo ${id}`;
  await signIn(page);
  const status = page.getByRole('region', {name: 'Planning persistente'}).getByRole('status');
  await page.getByLabel('Nome', {exact: true}).fill(cycleName);
  await page.getByLabel('Inizio').fill(start);
  await page.getByLabel('Fine').fill(end);
  await page.getByRole('button', {name: 'Salva ciclo'}).click();
  await expect(status).toContainText('Ciclo creato');
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});

  const planned = [
    {offset: -10, type: 'easy', title: `Seduta scoperta A ${id}`},
    {offset: -9, type: 'easy', title: `Seduta scoperta B ${id}`},
    {offset: -8, type: 'easy', title: `Seduta associata ${id}`},
    {offset: 2, type: 'quality', title: `Qualità futura ${id}`},
  ];
  for (const session of planned) {
    await page.getByLabel('Data').fill(localDay(session.offset));
    await page.getByLabel('Tipologia').selectOption(session.type);
    await page.getByLabel('Titolo').fill(session.title);
    await page.getByRole('button', {name: 'Salva seduta'}).click();
    await expect(status).toContainText('Seduta creata');
  }
  await expect(page.getByText(`Seduta associata ${id}`, {exact: false})).toBeVisible();
  await page.locator('.planning-live__sessions article').filter({hasText: `Seduta associata ${id}`}).locator('input[type="radio"]').check();
  await page.getByLabel('Attività Garmin da associare').selectOption(linkedActivityId!);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', {name: 'Conferma collegamento'}).click();
  await expect(status).toContainText('Attività collegata manualmente');
  await expect(page.getByText(`Attività ${linkedActivityId}`)).toBeVisible();

  await page.reload();
  await expect(page.getByLabel('Email')).toHaveCount(0);
  await openPlanning(page);
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await expect(page.getByText(`Qualità futura ${id}`, {exact: false})).toBeVisible();
  await expect(page.getByText(`Attività ${linkedActivityId}`)).toBeVisible();
  await page.getByRole('button', {name: 'Analizza'}).click();
  await expect(page.getByText(/2 non associate con copertura verificata · 0 non valutabili/)).toBeVisible();
  await expect(page.getByRole('button', {name: 'Approva modifica'})).toBeEnabled();
  const coach = await openCoach(page);
  await coach.getByLabel('Ciclo Coach').selectOption({label: `${cycleName} · ${start} — ${end}`});
  const proposalEvidence = coach.getByText('Dettagli delle evidenze', {exact: true});
  await expect(proposalEvidence).toBeVisible();
  const proposalEvidenceContent = coach.getByText(/PLAN_VS_ACTUAL/);
  await expect(proposalEvidenceContent).toBeHidden();
  await proposalEvidence.click();
  await expect(proposalEvidenceContent).toBeVisible();
  await proposalEvidence.click();
  await expect(proposalEvidenceContent).toBeHidden();
  await coach.getByText('Analisi, carico, Recovery e calendario · evidenze e limiti').click();
  await expect(coach.getByRole('heading', {name: 'Settimana ISO', exact: true})).toBeVisible();
  await expect(coach.getByText(`Qualità futura ${id}`, {exact: true}).first()).toBeVisible();
  await coach.getByLabel('Data del report').fill(localDay(-1));
  await expect(coach.getByText('Report storico in sola lettura.', {exact: true})).toBeVisible();
  await expect(coach.getByRole('button', {name: 'Rifiuta proposta'})).toBeDisabled();
  await coach.getByRole('button', {name: 'Oggi', exact: true}).click();
  await expect(coach.getByRole('button', {name: 'Approva modifica'})).toBeEnabled();
  const insightsSummary = coach.getByText('Analisi, carico, Recovery e calendario · evidenze e limiti');
  await insightsSummary.click();
  await expect(coach.getByRole('heading', {name: 'Settimana ISO', exact: true})).toHaveCount(0);
  await page.screenshot({path: 'test-results/coach-center-desktop.png', fullPage: true});
  const viewport = page.viewportSize()!;
  await page.setViewportSize({width: 390, height: 844});
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path: 'test-results/coach-center-mobile.png', fullPage: true});
  await page.setViewportSize(viewport);
  await insightsSummary.click();
  page.once('dialog', dialog => dialog.accept());
  await coach.getByRole('button', {name: 'Approva modifica'}).click();
  await expect(coach.getByText('Proposta approvata, applicata e registrata.', {exact: true})).toBeVisible();
  await coach.getByRole('button', {name: 'Apri Planning'}).click();
  const updatedTitle = `Qualità futura ${id} · versione facile proposta`;
  const updatedSession = page.getByRole('radio', {name: new RegExp(`${updatedTitle}.*easy`)});
  const approval = page.getByRole('article').filter({has: page.getByText('Approvata', {exact: true}), hasText: updatedTitle});
  await expect(updatedSession).toBeVisible();
  await expect(approval).toContainText('tipo quality → easy');

  await page.reload();
  await openPlanning(page);
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await expect(updatedSession).toBeVisible();
  await expect(approval).toContainText('tipo quality → easy');
});

test('authenticated user can reject and reload a persisted abstention decision', async ({page}) => {
  const start = localDay(-1); const end = localDay(7); const id = Date.now().toString(36);
  const cycleName = `E2E ciclo rifiuto ${id}`;
  await signIn(page);
  const status = page.getByRole('region', {name: 'Planning persistente'}).getByRole('status');
  await page.getByLabel('Nome', {exact: true}).fill(cycleName);
  await page.getByLabel('Inizio').fill(start);
  await page.getByLabel('Fine').fill(end);
  await page.getByRole('button', {name: 'Salva ciclo'}).click();
  await expect(status).toContainText('Ciclo creato');
  const [cycleId] = await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await page.getByRole('button', {name: 'Analizza'}).click();
  await expect(page.getByText('Informazioni insufficienti', {exact: true})).toBeVisible();
  await expect(page.getByRole('button', {name: 'Approva modifica'})).toBeDisabled();
  await expect(page.getByRole('button', {name: 'Rifiuta proposta'})).toBeEnabled();
  const coach = await openCoach(page);
  await coach.getByLabel('Ciclo Coach').selectOption(cycleId);
  page.once('dialog', dialog => dialog.accept());
  await coach.getByRole('button', {name: 'Rifiuta proposta'}).click();
  await expect(coach.getByText('Rifiuto registrato.', {exact: true})).toBeVisible();
  await expect(coach.getByText(/Esiste già una decisione condivisa/)).toBeVisible();
  await expect(coach.getByRole('button', {name: 'Rifiuta proposta'})).toBeDisabled();
  const rejection = page.getByRole('article').filter({hasText: `gch-coach-rules/0.1.0:abstain:insufficient-plan:${cycleId}`});
  await expect(rejection.getByText('Rifiutata', {exact: true})).toBeVisible();
  await page.reload();
  await openPlanning(page);
  await page.getByLabel('Ciclo Planning').selectOption({label: `${cycleName} · ${start} — ${end}`});
  await expect(rejection.getByText('Rifiutata', {exact: true})).toBeVisible();
});

test('authenticated Coach generates, previews, persists, approves and reloads a complete synthetic plan', async ({page}) => {
  await signIn(page);
  const coach=await openCoach(page);
  const wizard=coach.getByRole('region',{name:'Nuova preparazione'});
  await expect(wizard).toHaveAttribute('aria-busy','false');
  const staleDraft=wizard.getByRole('status').filter({hasText:'Bozza salvata'});
  if(await staleDraft.count()){
    page.once('dialog',dialog=>dialog.accept());
    await staleDraft.getByRole('button',{name:'Rifiuta bozza e richiedi revisione'}).click();
    await expect(wizard.getByRole('button',{name:'Analizza e genera anteprima'})).toBeVisible();
  }
  const configure=wizard.getByRole('button',{name:'Crea o modifica il programma'});
  if(await configure.count()) await configure.click();
  const start=localDay(0);
  const race=localDay(83);
  const recoveryEnd=new Date(`${race}T00:00:00.000Z`);
  recoveryEnd.setUTCDate(recoveryEnd.getUTCDate()+7);
  recoveryEnd.setUTCDate(recoveryEnd.getUTCDate()+((7-recoveryEnd.getUTCDay())%7));
  const cycleEnd=recoveryEnd.toISOString().slice(0,10);
  const weekCount=isoWeekBucketCount(start,race)+1;
  const expectedSessionCount=Math.round((Date.parse(`${cycleEnd}T00:00:00.000Z`)-Date.parse(`${start}T00:00:00.000Z`))/86400000)+1;
  const name=`E2E Mezza sintetica ${Date.now()}`;
  await wizard.getByLabel('Nome preparazione').fill(name);
  await wizard.getByRole('combobox',{name:'Obiettivo'}).selectOption('half_marathon');
  await wizard.getByLabel('Inizio preparazione').fill(start);
  await wizard.getByLabel('Data gara principale').fill(race);
  await wizard.getByRole('textbox',{name:'Nome gara',exact:true}).fill('Mezza E2E');
  await wizard.getByLabel('Tempo obiettivo').fill('2:00:00');
  await wizard.getByRole('combobox',{name:'Sedute settimanali'}).selectOption('3');
  await wizard.getByLabel('Volume settimanale stimato (metri, solo se richiesto)').fill('18000');
  await wizard.getByLabel('Lungo recente (metri, solo se richiesto)').fill('7000');
  await wizard.getByLabel('Inizio indisponibilità').fill(localDay(2));
  await wizard.getByLabel('Fine indisponibilità').fill(localDay(3));
  await wizard.getByRole('button',{name:'Aggiungi periodo'}).click();
  await wizard.getByRole('button',{name:'Analizza e genera anteprima'}).click();
  await expect(wizard.getByRole('heading',{name:new RegExp(`Anteprima · ${weekCount} settimane`)})).toBeVisible();
  await expect(wizard.getByText('Copertura Recovery incompleta',{exact:false})).toBeVisible();
  await wizard.locator('.v46-builder__preview details').first().locator('summary').click();
  await expect(wizard.getByText(/Indisponibilità programmata/).first()).toBeVisible();
  await expect(wizard.getByText(/Riposo/).first()).toBeVisible();
  await page.screenshot({path:'test-results/v46-plan-desktop.png',fullPage:true});
  const viewport=page.viewportSize()!;
  await page.setViewportSize({width:390,height:844});
  await expect.poll(()=>page.evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.screenshot({path:'test-results/v46-plan-mobile.png',fullPage:true});
  await page.setViewportSize(viewport);
  await wizard.getByRole('button',{name:'Salva bozza Coach'}).click();
  await expect(wizard.getByRole('status').filter({hasText:'Bozza salvata'})).toContainText('Bozza salvata');
  page.once('dialog',dialog=>dialog.accept());
  await wizard.getByRole('button',{name:'Approva e attiva nel Planning'}).click();
  await expect(wizard.getByRole('status').filter({hasText:'Piano approvato e pubblicato'})).toContainText('Piano approvato e pubblicato');
  await expect(coach.getByLabel('Ciclo Coach')).toHaveValue(/.+/);
  await expect(coach.getByText(new RegExp(`Obiettivo atleta: 2h 00m entro ${race}`))).toBeVisible();
  await expect(coach.getByRole('heading',{name:'Prossimo allenamento'})).toBeVisible();
  await coach.getByRole('button',{name:'Apri Planning'}).click();
  const planning=page.getByRole('region',{name:'Planning persistente'});
  await expect(planning.getByLabel('Ciclo Planning')).toContainText(name);
  await expect(planning.getByText(`${expectedSessionCount} sedute nel ciclo selezionato · revisioni server`)).toBeVisible();
  await page.reload();
  await expect(page.getByLabel('Email')).toHaveCount(0);
  const reloadedCoach=await openCoach(page);
  const history=reloadedCoach.getByRole('region',{name:'Nuova preparazione'}).getByText(/Cronologia bozze Coach/);
  await history.click();
  await expect(reloadedCoach.getByText(new RegExp(`approvata · ${name}`))).toBeVisible();
  await expect(reloadedCoach.getByLabel('Ciclo Coach')).toHaveValue(/.+/);
});

"""Run once from Garmin Coaching Hub. Uses a separate worktree; never changes main/beta."""
import argparse, json, os, subprocess, sys
from pathlib import Path

BASE = '3a363ab29cba4e97fa46dc39dbf1405af856252a'
BETA = 'feature/community-v3-beta'
BRANCH = 'feature/v32-recharts-migration'
TAG = 'v3.1.5-beta.1'
PAYLOADS = {'training-load.test.mjs': "import test from 'node:test';\n"
                           "import assert from 'node:assert/strict';\n"
                           "import { readFileSync } from 'node:fs';\n"
                           "import ts from 'typescript';\n"
                           '// Transpile only the pure calculation module; no browser or real account required.\n'
                           "const source = readFileSync(new URL('../src/trainingLoad.ts', import.meta.url), 'utf8');\n"
                           'const { outputText } = ts.transpileModule(source, '
                           '{compilerOptions:{module:ts.ModuleKind.ESNext,target:ts.ScriptTarget.ES2022}});\n'
                           'const { buildTrainingLoad } = await '
                           "import('data:text/javascript;base64,'+Buffer.from(outputText).toString('base64'));\n"
                           'const '
                           'run=(date,km,seconds=3600)=>({date,distance_m:km===null?null:km*1000,duration_s:seconds});\n'
                           "test('Monday grouping, units, missing weeks and baseline',()=>{\n"
                           ' const '
                           "weeks=buildTrainingLoad([run('2026-01-05',10),run('2026-01-11',5,1800),run('2026-01-12',20),run('2026-01-26',5),run('2026-02-02',20)],'2026-01-05','2026-02-08');\n"
                           ' assert.deepEqual(weeks.map(w=>w.km),[15,20,0,5,20]);\n'
                           ' assert.equal(weeks[0].hours,1.5);assert.equal(weeks[0].runs,2);\n'
                           ' assert.deepEqual(weeks.slice(0,4).map(w=>w.baselineKm),[null,null,null,null]);\n'
                           ' '
                           'assert.equal(weeks[4].baselineKm,10);assert.equal(weeks[4].ratio,2);assert.equal(weeks[4].deltaPct,300);\n'
                           ' assert.equal(weeks[3].deltaPct,null);assert.equal(weeks[2].deltaPct,-100);\n'
                           '});\n'
                           "test('zero baseline, invalid measurements, future activities',()=>{\n"
                           ' const '
                           "weeks=buildTrainingLoad([run('2026-02-02',null,null),run('2026-02-03',-1,-10),run('2026-02-09',80)],'2026-01-05','2026-02-04');\n"
                           ' '
                           'assert.equal(weeks.length,5);assert.equal(weeks[4].km,0);assert.equal(weeks[4].hours,0);assert.equal(weeks[4].runs,2);assert.equal(weeks[4].baselineKm,0);assert.equal(weeks[4].ratio,null);\n'
                           '});\n'
                           "test('invalid or reversed date range',()=>{\n"
                           " assert.deepEqual(buildTrainingLoad([], 'bad','2026-01-05'),[]);\n"
                           " assert.deepEqual(buildTrainingLoad([], '2026-02-01','2026-01-05'),[]);\n"
                           '});\n'
                           "test('calendar year boundary and partial final week',()=>{\n"
                           ' const '
                           "weeks=buildTrainingLoad([run('2025-12-31',8),run('2026-01-01',2),run('2026-01-05',5)],'2025-12-29','2026-01-06');\n"
                           " assert.deepEqual(weeks.map(w=>[w.week,w.km]),[['2025-12-29',10],['2026-01-05',5]]);\n"
                           '});\n',
 'charts.spec.ts': "import {test,expect} from '@playwright/test';\n"
                   '\n'
                   "test('all chart types have visible axes, ticks and grid',async({page})=>{\n"
                   " const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));\n"
                   " await page.goto('/tests/fixture.html');\n"
                   " const panels=page.locator('section.plot');await expect(panels).toHaveCount(8);\n"
                   ' for(const panel of await panels.all()){\n'
                   '  await panel.scrollIntoViewIfNeeded();\n'
                   "  await expect(panel.locator('.recharts-xAxis "
                   ".recharts-cartesian-axis-tick-value').first()).toBeVisible();\n"
                   "  await expect(panel.locator('.recharts-yAxis "
                   ".recharts-cartesian-axis-tick-value').first()).toBeVisible();\n"
                   "  await expect(panel.locator('.recharts-cartesian-grid')).toBeVisible();\n"
                   "  const texts=await panel.locator('.recharts-yAxis "
                   ".recharts-cartesian-axis-tick-value').allTextContents();\n"
                   '  expect(texts.some(t=>/\\d/.test(t))).toBeTruthy();\n'
                   ' }\n'
                   " const ratio=page.locator('section.load-chart').last();\n"
                   " await expect(ratio.locator('.recharts-reference-line')).toBeVisible();\n"
                   ' expect(errors).toEqual([]);\n'
                   '});\n'
                   '\n'
                   "test('interactive tooltips and accessible week inspector',async({page},info)=>{\n"
                   " const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));\n"
                   " await page.goto('/tests/fixture.html');\n"
                   " const first=page.locator('section.chart-cartesian').first();\n"
                   " const grid=first.locator('.recharts-cartesian-grid');await grid.scrollIntoViewIfNeeded();\n"
                   ' const box=await grid.boundingBox();expect(box).not.toBeNull();\n'
                   " if(info.project.name==='mobile') await "
                   'page.touchscreen.tap(box!.x+box!.width/2,box!.y+box!.height/2);\n'
                   ' else await page.mouse.move(box!.x+box!.width/2,box!.y+box!.height/2);\n'
                   " await expect(first.locator('.recharts-tooltip-wrapper')).toBeVisible();\n"
                   " await expect(first.locator('.recharts-tooltip-wrapper')).toContainText('Volume');\n"
                   " const load=page.locator('section.load-chart').first();await load.scrollIntoViewIfNeeded();\n"
                   " const dot=load.locator('.recharts-line-dot').nth(3);await expect(dot).toBeVisible();\n"
                   " if(info.project.name==='mobile') await dot.tap(); else await dot.hover();\n"
                   " await expect(load.locator('.load-tooltip')).toBeVisible();\n"
                   " await expect(load.locator('.load-tooltip')).toContainText('Volume:');\n"
                   " await expect(load.locator('.load-tooltip')).toContainText('2026');\n"
                   " await load.locator('select').selectOption({index:2});\n"
                   " await expect(load.locator('.load-inspector-values')).toContainText('km');\n"
                   ' expect(errors).toEqual([]);\n'
                   '});\n'
                   '\n'
                   "test('production bundles initialize without errors or credentials',async({page})=>{\n"
                   " const errors:string[]=[];page.on('pageerror',e=>errors.push(e.message));\n"
                   " await page.route('**/*',route=>{const u=new URL(route.request().url());return "
                   "['127.0.0.1','localhost'].includes(u.hostname)?route.continue():route.abort();});\n"
                   " await page.goto('http://127.0.0.1:4180/');\n"
                   " await expect(page.getByRole('heading',{name:'Configurazione necessaria'})).toBeVisible();\n"
                   ' expect(errors).toEqual([]);\n'
                   '});\n',
 'fixture.tsx': "import React from 'react';\n"
                "import {createRoot} from 'react-dom/client';\n"
                "import {Plot,LoadChart,loadWeekLabel,type LoadPoint} from '../src/charts';\n"
                "import {buildTrainingLoad} from '../src/trainingLoad';\n"
                "import '../src/style.css';\n"
                'const runs = Array.from({length:9},(_,i)=>({date:new '
                'Date(Date.UTC(2026,0,5+i*7)).toISOString().slice(0,10),distance_m:(10+i*2)*1000,duration_s:3600}));\n'
                'const '
                "load:LoadPoint[]=buildTrainingLoad(runs,'2026-01-05','2026-03-03').map((w,i,a)=>({...w,label:loadWeekLabel(w.week),partial:i===a.length-1}));\n"
                "const series=[{key:'km',name:'Volume',color:'#62a9ff'}];\n"
                'const data=load.map((w,i)=>({...w,pace:300+i*5,hr:130+i*2}));\n'
                "createRoot(document.getElementById('root')!).render(<main "
                "style={{width:'100%',maxWidth:1100,margin:'0 auto',padding:12,boxSizing:'border-box'}}><div "
                'className="charts">{([\'line\',\'bar\',\'area\',\'scatter\'] as const).map(kind=><Plot key={kind} '
                "title={kind==='scatter'?'Ritmo vs frequenza cardiaca':`Grafico ${kind}`} data={data} series={series} "
                'kind={kind}/>) }<LoadChart title="Volume" subtitle="Test sintetico" data={load} metric="km" '
                'reference/><LoadChart title="Tempo" subtitle="Test sintetico" data={load} metric="hours" '
                'kind="bar"/><LoadChart title="Frequenza" subtitle="Test sintetico" data={load} metric="runs" '
                'kind="bar"/><LoadChart title="Rapporto" subtitle="Test sintetico" data={load} '
                'metric="ratio"/></div></main>);\n',
 'fixture.html': '<!doctype html><html lang="it"><head><meta charset="UTF-8"><meta name="viewport" '
                 'content="width=device-width, initial-scale=1"></head><body><div id="root"></div><script '
                 'type="module" src="./fixture.tsx"></script></body></html>\n',
 'playwright.config.ts': "import {defineConfig} from '@playwright/test';\n"
                         'export default defineConfig({\n'
                         " testDir:'./tests',testMatch:'**/*.spec.ts',timeout:90000,workers:1,\n"
                         ' '
                         "use:{baseURL:'http://127.0.0.1:4179',browserName:'chromium',trace:'retain-on-failure',screenshot:'only-on-failure'},\n"
                         ' webServer:[\n'
                         "  {command:'npm run dev -- --host 127.0.0.1 --port 4179 "
                         "--strictPort',url:'http://127.0.0.1:4179/tests/fixture.html',reuseExistingServer:false,timeout:60000},\n"
                         "  {command:'npm run preview -- --host 127.0.0.1 --port 4180 "
                         "--strictPort',url:'http://127.0.0.1:4180/',reuseExistingServer:false,timeout:60000}\n"
                         ' ],\n'
                         ' '
                         "projects:[{name:'desktop',use:{viewport:{width:1280,height:900}}},{name:'mobile',use:{viewport:{width:390,height:844},isMobile:true,hasTouch:true}}]\n"
                         '});\n',
 'V3_2_MIGRATION.md': '# V3.2 — Recharts migration (development)\n'
                      '\n'
                      'Based on Community V3.1.5 (`3a363ab`). The beta tag and production remain untouched.\n'
                      '\n'
                      '- Recharts 3.11.0 and matching react-is; lockfile committed.\n'
                      '- Chart components extracted into `src/charts.tsx`; shared axis props, direct chart children, '
                      'responsive tick selection and complete dates in load tooltips; hover on desktop, tap on '
                      'touch-only devices; replaces deprecated Cell with Bar shape.\n'
                      '- Ratio scale includes the 1× reference. Training Load calculations are unchanged.\n'
                      '- Node 22, `npm ci`, `npm run test:load`, `npm run build`, `npx playwright install chromium`, '
                      '`npm run test:charts`.\n'
                      '- Browser tests use synthetic data only, in desktop and mobile viewports, and a no-credentials '
                      'production-bundle smoke test; real Garmin and Supabase accounts are not required. The fixture '
                      'is not a production entry point.\n'
                      '- The state and chart dependencies are separated in Vite. The 500 kB limit is checked by the '
                      'one-shot preparation script. Do not increase the warning threshold to hide regressions.\n'
                      '- Still required: real-account dashboard check, visual review of all sections, independent '
                      'tester feedback and CI on the new branch. This is not a production release.\n'
                      '\n'
                      'Migration reference: https://github.com/recharts/recharts/wiki/3.0-migration-guide\n'}
NPM = 'npm.cmd' if os.name == 'nt' else 'npm'
NPX = 'npx.cmd' if os.name == 'nt' else 'npx'

def run(*args, cwd=None, capture=False, env=None):
    print('>', ' '.join(map(str,args)), flush=True)
    return subprocess.run(list(map(str,args)), cwd=cwd, check=True, text=True, stdout=subprocess.PIPE if capture else None, env=env).stdout

def git(*args, cwd=None):
    return run('git', *args, cwd=cwd, capture=True).strip()

def write(path, text):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding='utf-8', newline='\n')

def once(s, old, new):
    if s.count(old)!=1: raise RuntimeError(f'Expected exactly one occurrence: {old[:100]}')
    return s.replace(old,new,1)

def prepare(w):
    d=w/'dashboard'; src=d/'src/main.tsx'; s=src.read_text(encoding='utf-8')
    a=s.index('/* V3.1.2 CARTESIAN ALL CHARTS */'); b=s.index('function App()',a)
    imports=next(l for l in s.splitlines() if "from 'recharts'" in l)
    palette=next(l for l in s.splitlines() if l.startswith('const color='))
    chart_imports=once(imports,"Legend, Cell }","Legend, Rectangle, type BarShapeProps }")
    charts=s[a:b]
    for old,new in [('function Plot(', 'export function Plot('),('function LoadChart(', 'export function LoadChart('),('type LoadPoint =','export type LoadPoint ='),('const loadWeekLabel =','export const loadWeekLabel =')]: charts=once(charts,old,new)
    # Shared props, not fragments: axes remain direct children.
    x='tick={axis} axisLine={{stroke:"#9db3cf"}} tickLine={{stroke:"#9db3cf"}}'
    if charts.count(x)!=10: raise RuntimeError('Unexpected axis structure')
    charts=charts.replace(x,'{...cartesianAxisProps}')
    # LoadChart no longer needs its axis variable.
    pos=charts.index('export function LoadChart(')
    charts=charts[:pos]+charts[pos:].replace(' const axis=axisText;\n','',1)
    charts=once(charts,"const axisText = { fill:'#e2ecfb', fontSize:12, fontWeight:600 };", "const axisText = { fill:'#e2ecfb', fontSize:12, fontWeight:600 };\nconst cartesianAxisProps = {tick:axisText, axisLine:{stroke:'#9db3cf'}, tickLine:{stroke:'#9db3cf'}};")
    # Cell is deprecated in Recharts 3. Use a shape callback with the same partial-week style.
    old_bar = "maxBarSize={32}>{data.map(d=><Cell key={d.week} fill={d.partial?'#8493a9':seriesColor} fillOpacity={d.partial?.55:1} stroke={d.partial?'#d7e6fa':'none'} strokeDasharray={d.partial?'3 2':undefined}/>)}</Bar>"
    new_bar = """maxBarSize={32} shape={(p:BarShapeProps)=><Rectangle x={p.x} y={p.y} width={p.width} height={p.height} radius={[3,3,0,0]} fill={p.payload?.partial?'#8493a9':seriesColor} fillOpacity={p.payload?.partial ? 0.55 : 1} stroke={p.payload?.partial?'#d7e6fa':'none'} strokeDasharray={p.payload?.partial?'3 2':undefined}/>}/>"""
    charts=once(charts,old_bar,new_bar)
    # Hover on desktop, click/tap on touch-only devices. Recharts 3 supports both.
    charts=once(charts,'const axisText =', "const touchQuery = '(hover: none) and (pointer: coarse)';\nconst subscribeTouch = (onChange:()=>void) => { const q=window.matchMedia(touchQuery); q.addEventListener('change',onChange); return ()=>q.removeEventListener('change',onChange); };\nconst getTouch = () => typeof window!=='undefined' && window.matchMedia(touchQuery).matches;\nconst useTooltipTrigger = (): 'click'|'hover' => React.useSyncExternalStore(subscribeTouch,getTouch,()=>false)?'click':'hover';\nconst axisText =")
    charts=once(charts,' const meta=chartMeta[title]', ' const tooltipTrigger=useTooltipTrigger();\n const meta=chartMeta[title]')
    charts=once(charts,' const [selectedWeek,setSelectedWeek]', ' const tooltipTrigger=useTooltipTrigger();\n const [selectedWeek,setSelectedWeek]')
    if charts.count('<Tooltip ')!=6: raise RuntimeError('Unexpected tooltip structure')
    charts=charts.replace('<Tooltip ','<Tooltip trigger={tooltipTrigger} ')
    # Recharts 3 can supply a readonly payload; keep custom tooltip narrowly typed.
    charts=once(charts,'payload?:Array<{payload:LoadPoint}>','payload?:ReadonlyArray<{payload:LoadPoint}>')
    # Always include the ratio reference in the numeric scale.
    charts=once(charts,'...(reference?data.map(d=>d.baselineKm):[])],metric', '...(reference?data.map(d=>d.baselineKm):[]),...(metric===\'ratio\'?[1]:[])],metric')
    # Responsive tick density: let the chart avoid overlapping labels on narrow cards.
    charts=charts.replace('interval={0}', 'interval="preserveStartEnd" minTickGap={10}')
    # Keep complete dates for load chart tooltip (not just day/month).
    charts=once(charts,'Settimana del {loadWeekLabel(p.week)}','Settimana del {new Date(`${p.week}T12:00:00Z`).toLocaleDateString(\'it-IT\',{day:\'2-digit\',month:\'short\',year:\'numeric\',timeZone:\'UTC\'})}')
    write(d/'src/charts.tsx',"import React from 'react';\n"+chart_imports+'\nexport '+palette+'\n'+charts)
    s=s[:a]+s[b:]; s=once(s,imports,"import { Plot, LoadChart, loadWeekLabel, color, type LoadPoint } from './charts';")
    s=once(s,palette+'\n','')
    s=s.replace('GARMIN COACHING HUB · V2','GARMIN COACHING HUB · V3.2 DEV').replace('V3.1 / ADVANCED RUNNING ANALYTICS','V3.2 / ADVANCED RUNNING ANALYTICS')
    write(src,s)
    # Recharts 3 adds a Redux-based state layer. Keep vendor bundles independent.
    vite=d/'vite.config.ts'; v=vite.read_text(encoding='utf-8')
    v=once(v,"id.includes('/scheduler/')", "id.includes('/scheduler/') ||\n            id.includes('/react-is/') ||\n            id.includes('/use-sync-external-store/')")
    v=once(v,"          if (id.includes('/recharts/')) {", "          if (['/@reduxjs/','/react-redux/','/redux/','/redux-thunk/','/reselect/','/immer/'].some(part=>id.includes(part))) {\n            return 'vendor-state';\n          }\n\n          if (id.includes('/recharts/')) {")
    v=once(v,"if (id.includes('/d3-'))", "if (id.includes('/d3-') || id.includes('/victory-vendor/'))")
    write(vite,v)
    # Keep lockfile resolution for unrelated packages. react-is matches locked React.
    lock=json.loads((d/'package-lock.json').read_text(encoding='utf-8'))
    react=lock['packages']['node_modules/react']['version']
    run(NPM,'install','--save-exact','recharts@3.11.0',f'react-is@{react}','--no-audit','--no-fund',cwd=d)
    run(NPM,'install','--save-dev','--save-exact','@playwright/test','--no-audit','--no-fund',cwd=d)
    pkg=json.loads((d/'package.json').read_text(encoding='utf-8'))
    pkg['scripts']['test:load']='node --test tests/training-load.test.mjs'
    pkg['scripts']['test:charts']='playwright test'
    write(d/'package.json',json.dumps(pkg,ensure_ascii=False,indent=2)+'\n')
    for name in ['training-load.test.mjs','charts.spec.ts','fixture.tsx','fixture.html','playwright.config.ts']:
        dest=d/'playwright.config.ts' if name=='playwright.config.ts' else d/'tests'/name
        write(dest,PAYLOADS[name])
    attrs=w/'.gitattributes'; t=attrs.read_text(encoding='utf-8'); write(attrs,t.rstrip()+'\n.nvmrc text eol=lf\n')
    ignore=w/'.gitignore'; write(ignore,ignore.read_text(encoding='utf-8').rstrip()+'\n\n# Browser test artifacts\n/dashboard/playwright-report/\n/dashboard/test-results/\n')
    ci=w/'.github/workflows/community-checks.yml'; t=ci.read_text(encoding='utf-8'); t=once(t,'      - run: npm run build','      - run: npm run build\n      - run: npm run test:load\n      - run: npx playwright install --with-deps chromium\n      - run: npm run test:charts'); write(ci,t)
    write(w/'docs/V3_2_MIGRATION.md',PAYLOADS['V3_2_MIGRATION.md'])

def main():
    p=argparse.ArgumentParser(); p.add_argument('--publish',action='store_true',help='Push validated beta tag, then push new branch only after all tests pass'); args=p.parse_args()
    root=Path(git('rev-parse','--show-toplevel')); print('Repository:',root)
    if git('branch','--show-current',cwd=root)!=BETA: raise RuntimeError('Start from the beta branch.')
    if git('status','--porcelain','--untracked-files=no',cwd=root): raise RuntimeError('Tracked local changes exist; stopping.')
    version=run('node','-p','process.versions.node',capture=True).strip()
    if not version.startswith('22.'): raise RuntimeError('Use Node 22 first.')
    remote=git('remote','get-url','origin',cwd=root)
    expected={'https://github.com/mschiavo/garmin-coaching-hub.git','https://github.com/mschiavo/garmin-coaching-hub','git@github.com:mschiavo/garmin-coaching-hub.git','ssh://git@github.com/mschiavo/garmin-coaching-hub.git'}
    if remote not in expected: raise RuntimeError('Unexpected origin; stopping without pushing.')
    git('fetch','origin','--tags',cwd=root)
    if git('rev-parse',f'origin/{BETA}',cwd=root)!=BASE or git('rev-parse','HEAD',cwd=root)!=BASE: raise RuntimeError('Beta moved from reviewed commit; stopping.')
    if git('branch','--list',BRANCH,cwd=root) or git('ls-remote','--heads','origin',BRANCH,cwd=root): raise RuntimeError('V3.2 branch already exists; do not overwrite.')
    existing=git('tag','--list',TAG,cwd=root)
    if existing and git('rev-list','-n','1',TAG,cwd=root)!=BASE: raise RuntimeError('Existing tag points elsewhere.')
    w=root.parent/'garmin-coaching-hub-v32'
    if w.exists(): raise RuntimeError(f'Worktree directory already exists: {w}')
    # The release tag refers only to the already validated beta, independent of V3.2.
    if not existing: run('git','tag','-a',TAG,BASE,'-m','Garmin Coaching Hub V3.1.5 Community Beta',cwd=root)
    if args.publish: run('git','push','origin',f'refs/tags/{TAG}:refs/tags/{TAG}',cwd=root)
    run('git','worktree','add','-b',BRANCH,w,BASE,cwd=root)
    print('Isolated worktree:',w,flush=True)
    prepare(w)
    d=w/'dashboard'; run(NPM,'ci','--no-audit','--no-fund',cwd=d)
    run(NPM,'run','test:load',cwd=d)
    # No personal environment or production URL is needed for this build.
    test_env={**os.environ,'VITE_SUPABASE_URL':'','VITE_SUPABASE_PUBLISHABLE_KEY':'','GITHUB_PAGES_BASE':'/'}
    run(NPM,'run','build',cwd=d,env=test_env)
    chunks=list((d/'dist/assets').glob('*.js'))
    if not chunks: raise RuntimeError('No JS build output')
    for f in chunks: print(f'{f.name}: {f.stat().st_size/1000:.2f} kB')
    if any(f.stat().st_size>500000 for f in chunks): raise RuntimeError('Bundle exceeds 500 kB; inspect splitting before publication.')
    run(NPX,'playwright','install','chromium',cwd=d); run(NPM,'run','test:charts',cwd=d)
    run(sys.executable,'-m','unittest','discover','-s','tests','-v',cwd=w)
    run(sys.executable,'-m','py_compile','sync_garmin.py','import_garmin_history.py',cwd=w)
    files=['dashboard/src/main.tsx','dashboard/src/charts.tsx','dashboard/package.json','dashboard/package-lock.json','dashboard/vite.config.ts','dashboard/tests','dashboard/playwright.config.ts','.gitattributes','.gitignore','.github/workflows/community-checks.yml','docs/V3_2_MIGRATION.md']
    run('git','add','--',*files,cwd=w); run('git','diff','--cached','--check',cwd=w); run('git','diff','--cached','--stat',cwd=w)
    if git('status','--porcelain',cwd=w).splitlines() and any(l.startswith('??') for l in git('status','--porcelain',cwd=w).splitlines()): raise RuntimeError('Unexpected untracked files; inspect worktree.')
    run('git','commit','-m','feat(v3.2): migrate Recharts and add chart regression tests',cwd=w)
    if args.publish: run('git','push','-u','origin',f'{BRANCH}:{BRANCH}',cwd=w)
    print('SUCCESS. V3.2 commit:',git('rev-parse','HEAD',cwd=w),'\nWorktree:',w,'\nOriginal beta unchanged. Remote CI and real-account testing remain separate.')
    if args.publish: print('Beta tag and V3.2 branch published; verify GitHub Actions before promotion.')

if __name__=='__main__':
    try: main()
    except Exception as exc:
        print('STOP:',exc,'\nNo automatic rollback or forced push. Inspect isolated worktree if created.',file=sys.stderr); sys.exit(1)

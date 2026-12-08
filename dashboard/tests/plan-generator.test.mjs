import {test} from 'node:test';
import assert from 'node:assert/strict';
import {generatePlan,parseGoalTime,validatePreparation,extractBaselineEvidence,PLAN_GENERATOR_VERSION} from '../src/analytics/planGenerator.ts';

const baseConfig=(count)=>({
  name:'Training block',goal:'general',startDate:'2026-01-05',mainRace:null,races:[],timezone:'Europe/Rome',
  sessionsPerWeek:count,availableDays:[1,2,3,4,5,6,7],preferredDays:[2,4,6],unavailableDays:[],unavailablePeriods:[],longRunDay:7,
  maxSessionMinutes:null,weeklyVolumeCapM:null,restrictions:'',
});
const evidence=(patch={})=>({weeklyDistanceM:24000,completeWeekCount:8,source:'verified_archive',
  recentLongestRunM:12000,recentLongestRunDays:5,recoveryCoverage:'complete',observedPerformance:null,...patch});

test('parses optional goal time without accepting malformed values',()=>{
  assert.equal(parseGoalTime('1:50'),6600);
  assert.equal(parseGoalTime('00:45:20'),2720);
  assert.equal(parseGoalTime(''),null);
  assert.equal(parseGoalTime('1:75'),null);
  assert.equal(parseGoalTime('1:20:75'),null);
});

test('generates stable fully scheduled plans for two through five weekly sessions',()=>{
  for(let n=2;n<=5;n++){
    const config=baseConfig(n); const plan=generatePlan(config,evidence(),'2026-01-01');
    assert.equal(plan.status,'ready',`n=${n}: ${plan.missing.join(';')} ${plan.warnings.join(';')}`);
    assert.equal(plan.algorithmVersion,PLAN_GENERATOR_VERSION);
    assert.ok(plan.proposalKey);
    assert.equal(plan.weeks.length,12);
    for(const week of plan.weeks){
      assert.equal(week.workouts.filter(w=>w.type!=='rest').length,n);
      assert.equal(week.workouts.length,7);
      assert.equal(week.workouts.filter(w=>w.type==='rest').length,7-n);
      assert.equal(new Set(week.workouts.map(w=>w.date)).size,7);
      assert.equal(week.workouts.filter(w=>w.type==='long').length,1);
      assert.ok(week.workouts.filter(w=>w.type!=='rest').every(w=>w.intensity.includes('non prescritti')));
      assert.ok(week.workouts.filter(w=>w.type!=='rest').every(w=>w.durationMinutes===null));
      assert.ok(week.workouts.every(w=>w.distanceM===null || w.distanceM<=13200));
    }
  }
});

test('is deterministic and keys the same proposal idempotently',()=>{
  const config=baseConfig(3); const a=generatePlan(config,evidence(),'2026-01-01'); const b=generatePlan(config,evidence(),'2026-01-01');
  assert.deepEqual(a,b);
  const changed=generatePlan({...config,preferredDays:[1,4,6]},evidence(),'2026-01-01');
  assert.notEqual(a.proposalKey,changed.proposalKey);
});

test('requires athlete input when archive baseline is too short or long run is unknown',()=>{
  const short=generatePlan(baseConfig(3),evidence({completeWeekCount:2}),'2026-01-01');
  assert.equal(short.status,'needs_input');
  assert.match(short.missing.join(' '),/tre settimane complete/);
  const noLong=generatePlan(baseConfig(3),evidence({recentLongestRunM:null}),'2026-01-01');
  assert.equal(noLong.status,'needs_input');
  assert.match(noLong.missing.join(' '),/lungo/);
});

test('limits a planned single session against recent observed distance and fails closed',()=>{
  const plan=generatePlan(baseConfig(2),evidence({weeklyDistanceM:30000,recentLongestRunM:12000}),'2026-01-01');
  assert.equal(plan.status,'needs_input');
  assert.match(plan.warnings.join(' '),/distanza massima osservata/);
  assert.match(plan.missing.join(' '),/giorni di allenamento/);
});

test('supports race goal and intermediate races while flagging taper for review without inventing a formula or paces',()=>{
  const config={...baseConfig(3),goal:'10k',startDate:'2026-01-05',mainRace:{id:'main',name:'Goal race',date:'2026-04-05',distance:'10k',priority:'primary',targetTimeSeconds:3000},races:[{id:'prep',name:'Tune-up',date:'2026-02-20',distance:'5k',priority:'test',targetTimeSeconds:null}]};
  const plan=generatePlan(config,evidence({observedPerformance:{distanceM:10000,durationS:3100,source:'verified same-distance activity'},continuity:'established',recentRunFrequencyPerWeek:3,recentLongRunDays:5,recentLongRunVolumeShare:0.45,completeWeekCount:10}),'2026-01-01');
  assert.equal(plan.status,'ready');
  assert.match(plan.goalAssessment,/più ambizioso/);
  const taperWeeks=plan.weeks.filter(w=>w.phase.includes('taper personalizzato'));
  assert.equal(taperWeeks.length,2);
  assert.ok(taperWeeks.every(w=>w.targetDistanceM!==null&&/60% della baseline personale/.test(w.note)));
  assert.equal(taperWeeks.flatMap(w=>w.workouts).filter(w=>w.type==='race').length,1);
  assert.ok(plan.weeks.some(w=>w.phase==='Sviluppo ancorato allo storico'));
  assert.ok(plan.weeks.some(w=>w.phase==='Preparazione specifica'));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).some(w=>w.type==='race'&&w.title==='Test gara'));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).every(w=>!w.intensity.match(/min\/km|bpm|zone [0-9]/i)));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).some(w=>w.type==='race'&&w.distanceM===10000));
  const recovery=plan.weeks.at(-1);
  assert.equal(recovery.phase,'Recupero post-gara · rivalutazione atleta');
  assert.equal(recovery.targetSessions,0);
  assert.ok(recovery.workouts.every(workout=>workout.type==='rest'&&/dopo la gara/.test(workout.purpose)));
  assert.ok(recovery.start>config.mainRace.date&&plan.endDate===recovery.end);
});

test('does not extrapolate performance from a different event distance',()=>{
  const config={...baseConfig(3),goal:'half_marathon',mainRace:{id:'main',name:'Half',date:'2026-04-05',distance:'half_marathon',priority:'primary',targetTimeSeconds:6000}};
  const plan=generatePlan(config,evidence({observedPerformance:{distanceM:10000,durationS:2800,source:'verified 10k'}}),'2026-01-01');
  assert.match(plan.goalAssessment,/distanze differenti/);
});

test('rejects incoherent availability, race chronology, and duplicate event dates',()=>{
  const days=baseConfig(4); days.availableDays=[1,2,3];
  assert.ok(validatePreparation(days).some(x=>x.code==='SESSIONS_EXCEED_DAYS'));
  const before={...baseConfig(3),goal:'5k',mainRace:{id:'main',name:'Race',date:'2026-01-04',distance:'5k',priority:'primary',targetTimeSeconds:null}};
  assert.ok(validatePreparation(before).some(x=>x.code==='RACE_BEFORE_START'));
  assert.equal(generatePlan({...before,mainRace:{...before.mainRace,date:'not-a-date'}},evidence(),'2026-01-01').status,'invalid');
  const duplicate={...baseConfig(3),goal:'5k',mainRace:{id:'main',name:'Race',date:'2026-02-01',distance:'5k',priority:'primary',targetTimeSeconds:null},races:[{id:'test',name:'Other',date:'2026-02-01',distance:'5k',priority:'test',targetTimeSeconds:null}]};
  assert.ok(validatePreparation(duplicate).some(x=>x.code==='RACE_DATE_DUPLICATE'));
  const mismatch={...before,mainRace:{...before.mainRace,date:'2026-02-01',distance:'10k'}};
  assert.ok(validatePreparation(mismatch).some(x=>x.code==='MAIN_RACE_MISMATCH'));
});

test('records explicit rest days and blocks sessions during athlete unavailability',()=>{
  const config={...baseConfig(3),unavailablePeriods:[{startDate:'2026-01-07',endDate:'2026-01-10'}]};
  const plan=generatePlan(config,evidence(),'2026-01-01');
  assert.equal(plan.status,'ready');
  const unavailable=plan.weeks.flatMap(w=>w.workouts).filter(w=>w.date>='2026-01-07'&&w.date<='2026-01-10');
  assert.ok(unavailable.every(w=>w.type==='rest'&&w.title==='Indisponibilità programmata'));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).some(w=>w.type==='rest'&&w.title==='Riposo'));
  assert.ok(validatePreparation({...config,unavailablePeriods:[{startDate:'2026-02-02',endDate:'2026-02-01'}]}).some(i=>i.code==='UNAVAILABLE_PERIOD_INVALID'));
});

test('keeps target pace absent when comparable evidence is unavailable',()=>{
  const config={...baseConfig(3),goal:'5k',mainRace:{id:'main',name:'Race',date:'2026-04-05',distance:'5k',priority:'primary',targetTimeSeconds:1500}};
  const plan=generatePlan(config,evidence(),'2026-01-01');
  assert.match(plan.goalAssessment,/Non ci sono prove comparabili/);
  assert.ok(plan.weeks.flatMap(w=>w.workouts).filter(w=>!['race','rest'].includes(w.type)).every(w=>/Facile.*ritmo o zona non prescritti/.test(w.intensity)));
});

test('only schedules structured quality from a stable, established profile at or below observed cadence',()=>{
  const config={...baseConfig(3),goal:'half_marathon',mainRace:{id:'main',name:'Race',date:'2026-04-05',distance:'half_marathon',priority:'primary',targetTimeSeconds:null}};
  const template={sourceActivityDate:'2025-12-01',distanceM:5000,durationS:1800,label:'TEMPO',blocks:[
    {type:'warmup',distanceM:1000,durationS:420},{type:'active',distanceM:1000,durationS:330},
    {type:'recovery',distanceM:250,durationS:150},{type:'active',distanceM:1000,durationS:330},
    {type:'cooldown',distanceM:1750,durationS:570},
  ]};
  const plan=generatePlan(config,evidence({qualityTemplate:template,qualitySessionsInWindow:2,qualityExposureCountInWindow:2,continuity:'established',recentRunFrequencyPerWeek:3,weeklyVolumeRangeM:{min:20000,max:28000},recentLongRunDays:5}),'2026-01-01');
  assert.equal(plan.status,'ready');
  const weeks=plan.weeks.filter(week=>week.workouts.some(workout=>workout.type==='quality'));
  assert.deepEqual(weeks.map(week=>week.number),[4,8,12]);
  const quality=weeks.flatMap(week=>week.workouts).find(workout=>workout.type==='quality');
  assert.deepEqual(quality.structuredBlocks,template.blocks);
  assert.equal(quality.distanceM,template.distanceM);
  assert.equal(quality.durationMinutes,30);
  assert.match(quality.intensity,/Classificazione Garmin: TEMPO/);
  assert.ok(plan.weeks.every(week=>week.workouts.filter(workout=>workout.type==='quality').length<=1));
});

test('does not create quality from a Garmin label without a recent ordered workout template',()=>{
  const plan=generatePlan(baseConfig(3),evidence({qualityTemplate:null,qualitySessionsInWindow:0}),'2026-01-01');
  assert.equal(plan.status,'ready');
  assert.equal(plan.weeks.flatMap(week=>week.workouts).some(workout=>workout.type==='quality'),false);
  assert.ok(plan.warnings.some(warning=>/Seduta strutturata esclusa/.test(warning)));
});

test('generates a low-dose structured talk-test session from stable established history without inventing pace',()=>{
  const plan=generatePlan(baseConfig(3),evidence({qualityTemplate:null,qualitySessionsInWindow:0,qualityExposureCountInWindow:4,continuity:'established',recentRunFrequencyPerWeek:3,weeklyVolumeRangeM:{min:20000,max:28000},recentLongestRunDays:5}),'2026-01-01');
  const quality=plan.weeks.flatMap(week=>week.workouts).filter(workout=>workout.type==='quality');
  assert.equal(quality.length,6);
  assert.ok(quality.every(workout=>workout.source==='derived'&&workout.structuredBlocks?.length===5));
  assert.ok(quality.every(workout=>/frasi brevi/.test(workout.intensity)&&/talk test/.test(workout.main)));
  assert.ok(quality.every(workout=>workout.durationMinutes===null));
  assert.ok(plan.warnings.some(warning=>/nessun ritmo o soglia è dedotto/.test(warning)));
  const unknownRecovery=generatePlan(baseConfig(3),evidence({qualityTemplate:null,qualitySessionsInWindow:0,qualityExposureCountInWindow:4,continuity:'established',recentRunFrequencyPerWeek:3,weeklyVolumeRangeM:{min:20000,max:28000},recentLongestRunDays:5,recoveryCoverage:'unknown'}),'2026-01-01');
  assert.ok(unknownRecovery.weeks.flatMap(week=>week.workouts).some(workout=>workout.type==='quality'));
  assert.ok(unknownRecovery.warnings.some(warning=>/Recovery senza copertura verificabile/.test(warning)));
  const partialRecovery=generatePlan(baseConfig(3),evidence({qualityTemplate:null,qualitySessionsInWindow:0,qualityExposureCountInWindow:4,continuity:'established',recentRunFrequencyPerWeek:3,weeklyVolumeRangeM:{min:20000,max:28000},recentLongestRunDays:5,recoveryCoverage:'partial'}),'2026-01-01');
  assert.equal(partialRecovery.weeks.flatMap(week=>week.workouts).some(workout=>workout.type==='quality'),false);
  const twoSessions=generatePlan(baseConfig(2),evidence({qualityTemplate:null,qualitySessionsInWindow:0,qualityExposureCountInWindow:4,continuity:'established',recentRunFrequencyPerWeek:3,weeklyVolumeRangeM:{min:20000,max:28000},recentLongestRunDays:5}),'2026-01-01');
  assert.equal(twoSessions.weeks.flatMap(week=>week.workouts).some(workout=>workout.type==='quality'),false);
  const returning=generatePlan(baseConfig(3),evidence({qualityTemplate:null,qualityExposureCountInWindow:4,continuity:'returning_after_inactivity',recentRunFrequencyPerWeek:0,weeklyVolumeRangeM:{min:0,max:24000},recentLongestRunDays:45}),'2026-01-01');
  assert.equal(returning.weeks.flatMap(week=>week.workouts).some(workout=>workout.type==='quality'),false);
  assert.ok(returning.warnings.some(warning=>/interruzione/.test(warning)));
});

test('race plausibility uses only Garmin activities explicitly classified as races',()=>{
  const activities=[{id:'100',date:'2026-06-20',type:'running',name:'normal run',distance_m:21000,duration_s:7000,average_hr:null,event_type:'training'}];
  const coverage=[];
  for(let offset=7;offset<=91;offset++){
    const date=new Date(Date.parse('2026-06-30T12:00:00Z')-offset*86400000).toISOString().slice(0,10);
    coverage.push({date,source:'activities',attempt_state:'success_empty'});
  }
  const archive={activities,daily:[],updated_at:null,metadata:null,coverage,requested:null,acquired:null};
  const noRace=extractBaselineEvidence(archive,'2026-06-30');
  assert.equal(noRace.observedPerformance,null);
  const raced=extractBaselineEvidence({...archive,activities:[{...activities[0],event_type:'race'}]},'2026-06-30');
  assert.equal(raced.observedPerformance.distanceM,21000);
  assert.equal(raced.observedRacePerformances.length,1);
  assert.match(raced.observedPerformance.source,/attività Garmin classificata gara/);
  const config={...baseConfig(3),goal:'half_marathon',mainRace:{id:'half',name:'Half',date:'2026-08-01',distance:'half_marathon',priority:'primary',targetTimeSeconds:7200}};
  const raceRows=[{...activities[0],id:'short-race',date:'2026-06-25',distance_m:10000,duration_s:3000,event_type:'race'},
    {...activities[0],id:'half-race',date:'2026-06-20',distance_m:21097.5,duration_s:7600,event_type:'race'}];
  const raceEvidence=extractBaselineEvidence({...archive,activities:raceRows},'2026-06-30');
  assert.match(generatePlan(config,evidence({...raceEvidence,weeklyDistanceM:24000,completeWeekCount:8,source:'verified_archive',recentLongestRunM:12000,recentLongestRunDays:5}),'2026-06-30').goalAssessment,/più ambizioso/);
});


test('derives baseline only from complete activity-coverage weeks and preserves unknown data',()=>{
  const activities=[]; const coverage=[];
  for(let offset=7;offset<=49;offset++){
    const day=new Date(Date.parse('2026-06-30T12:00:00Z')-offset*86400000).toISOString().slice(0,10);
    coverage.push({date:day,source:'activities',attempt_state:'success_empty'});
  }
  const complete=extractBaselineEvidence({activities,daily:[],updated_at:null,metadata:null,coverage,requested:null,acquired:null},'2026-06-30');
  assert.equal(complete.completeWeekCount,5);
  assert.equal(complete.weeklyDistanceM,0);
  assert.equal(complete.source,'verified_archive');
  const incomplete=extractBaselineEvidence({activities,daily:[],updated_at:null,metadata:null,coverage:coverage.filter(row=>row.date>='2026-06-08'),requested:null,acquired:null},'2026-06-30');
  assert.equal(incomplete.completeWeekCount,2);
  assert.equal(incomplete.weeklyDistanceM,null);
  assert.equal(incomplete.source,'missing');
  assert.equal(incomplete.recoveryCoverage,'unknown');
});

test('counts recent Garmin effort labels only when all eight weeks are covered and continuity is established',()=>{
  const today='2026-06-30'; const coverage=[];
  for(let offset=1;offset<=91;offset++){
    const date=new Date(Date.parse(`${today}T12:00:00Z`)-offset*86400000).toISOString().slice(0,10);
    coverage.push({date,source:'activities',attempt_state:'success_empty'});
  }
  const rows=[
    {id:'quality-a',date:'2026-06-20',type:'running',distance_m:7000,duration_s:2400,training_effect_label:'VO2MAX',event_type:'training',workout_splits:null},
    {id:'quality-b',date:'2026-06-25',type:'running',distance_m:8000,duration_s:2700,training_effect_label:'TEMPO',event_type:'training',workout_splits:null},
    {id:'easy-a',date:'2026-06-10',type:'running',distance_m:6000,duration_s:2200,training_effect_label:'AEROBIC_BASE',event_type:'training',workout_splits:null},
    {id:'easy-b',date:'2026-06-15',type:'running',distance_m:6500,duration_s:2300,training_effect_label:'AEROBIC_BASE',event_type:'training',workout_splits:null},
  ];
  const archive={activities:rows,daily:[],updated_at:null,metadata:null,coverage,requested:null,acquired:null};
  const result=extractBaselineEvidence(archive,today);
  assert.equal(result.qualityExposureCountInWindow,2);
  assert.equal(result.qualityTemplate,null);
  assert.equal(extractBaselineEvidence({...archive,coverage:coverage.filter(row=>row.date<'2026-05-06')},today).qualityExposureCountInWindow,0);
});

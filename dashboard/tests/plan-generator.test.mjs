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
  const plan=generatePlan(config,evidence({observedPerformance:{distanceM:10000,durationS:3100,source:'verified same-distance activity'}}),'2026-01-01');
  assert.equal(plan.status,'ready');
  assert.match(plan.goalAssessment,/più ambizioso/);
  assert.ok(plan.weeks.some(w=>w.phase.startsWith('Taper')));
  const taperWeeks=plan.weeks.filter(w=>w.phase.startsWith('Taper'));
  assert.ok(taperWeeks.every(w=>w.targetDistanceM!==null&&/nessuna riduzione standard/.test(w.note)), 'the draft does not claim an unsupported taper percentage');
  assert.ok(plan.warnings.some(w=>/taper richiede revisione/.test(w)));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).some(w=>w.type==='race'&&w.title==='Test gara'));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).every(w=>!w.intensity.match(/min\/km|bpm|zone [0-9]/i)));
  assert.ok(plan.weeks.flatMap(w=>w.workouts).some(w=>w.type==='race'&&w.distanceM===10000));
});

test('does not extrapolate performance from a different event distance',()=>{
  const config={...baseConfig(3),goal:'half_marathon',mainRace:{id:'main',name:'Half',date:'2026-04-05',distance:'half_marathon',priority:'primary',targetTimeSeconds:6000}};
  const plan=generatePlan(config,evidence({observedPerformance:{distanceM:10000,durationS:2800,source:'verified 10k'}}),'2026-01-01');
  assert.match(plan.goalAssessment,/altra distanza/);
});

test('rejects incoherent availability, race chronology, and duplicate event dates',()=>{
  const days=baseConfig(4); days.availableDays=[1,2,3];
  assert.ok(validatePreparation(days).some(x=>x.code==='SESSIONS_EXCEED_DAYS'));
  const before={...baseConfig(3),goal:'5k',mainRace:{id:'main',name:'Race',date:'2026-01-04',distance:'5k',priority:'primary',targetTimeSeconds:null}};
  assert.ok(validatePreparation(before).some(x=>x.code==='RACE_BEFORE_START'));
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

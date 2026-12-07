import React from 'react';
import {createRoot} from 'react-dom/client';
import {shift} from '../src/analytics/dates.ts';
import {PlanningWorkspace} from '../src/components/v4/PlanningWorkspace.tsx';
import type {PlanningRpc} from '../src/planning/client.ts';
import '../src/style.css';
import '../src/components/v4/v4-components.css';

const today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Europe/Rome'}).format(new Date());
const cycleId = 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c201';
const sessionId = 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c202';
const cycle = {id: cycleId, name: 'Ciclo fixture', start_date: shift(today, -28), end_date: shift(today, 28), timezone: 'Europe/Rome', status: 'active', revision: '1'};
const sessions = [
  {id: sessionId, cycle_id: cycleId, week_start: shift(today, -7), session_date: shift(today, -3), sport: 'running', session_type: 'easy', title: 'Facile A', description: null, notes: null, target_distance_m: null, target_duration_s: null, status: 'planned', completion_kind: null, revision: '1'},
  {id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c203', cycle_id: cycleId, week_start: shift(today, -7), session_date: shift(today, -2), sport: 'running', session_type: 'easy', title: 'Facile B', description: null, notes: null, target_distance_m: null, target_duration_s: null, status: 'planned', completion_kind: null, revision: '1'},
  {id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c204', cycle_id: cycleId, week_start: today, session_date: shift(today, 2), sport: 'running', session_type: 'quality', title: 'Qualità', description: null, notes: null, target_distance_m: null, target_duration_s: null, status: 'planned', completion_kind: null, revision: '1'},
];
const coverage = [shift(today, -3), shift(today, -2)].map(date => ({date, source: 'activities', attempt_state: 'success_empty', evidence: 'success_empty', attempted_at: `${date}T22:00:00Z`, succeeded_at: `${date}T22:00:00Z`, item_count: 0, quality: 'source_empty', error_code: null, reconciliation: 'verified', observed_count: 0, missing_count: 0}));
const archive = {
  activities: [], daily: [{date: shift(today, -1), sleep_h: 7.2, hrv: 48, resting_hr: null, stress: null, bb_charged: null, bb_drained: null, steps: null}], updated_at: null,
  metadata: {api_version: 2, schema_version: 34, reliability_version: 1, revision: '17', activities: {min: null, max: null, count: 0}, daily: {min: shift(today, -1), max: shift(today, -1), count: 1}, coverage: {min: shift(today, -3), max: shift(today, -2), count: 2}, coverage_status: 'available', anomalies: {activities: 0, daily: 0}, updated_at: null},
  coverage: [...coverage, ...['sleep', 'hrv'].map(source => ({date: shift(today, -1), source, attempt_state: 'success_with_data', evidence: 'success_with_data', attempted_at: `${shift(today, -1)}T22:00:00Z`, succeeded_at: `${shift(today, -1)}T22:00:00Z`, item_count: 1, quality: 'verified', error_code: null}))],
  requested: {start: shift(today, -28), end: today}, acquired: {start: shift(today, -28), end: today},
};
let apiRevision = '1';
const decisions: Record<string, unknown>[] = [];
let currentSessions = sessions;
const page = (rows: unknown[]) => ({revision: apiRevision, count: rows.length, has_more: false, next_cursor: null, rows});
const rpc: PlanningRpc = async (name, args) => {
  if (name === 'planning_list_cycles_v1') return {data: page([cycle]), error: null};
  if (name === 'planning_list_sessions_v1') return {data: page(currentSessions), error: null};
  if (name === 'planning_list_activity_links_v1') return {data: page([]), error: null};
  if (name === 'planning_list_activity_match_suggestions_v1') return {data: {revision: apiRevision, rows: []}, error: null};
  if (name === 'planning_list_cycle_goals_v1') return {data: {revision: apiRevision, rows: []}, error: null};
  if (name === 'planning_list_coach_decisions_v1') return {data: page(decisions), error: null};
  if (name === 'planning_record_coach_decision_v1') {
    apiRevision = '2';
    const decision = String(args.p_decision);
    if (decision === 'approved') currentSessions = currentSessions.map(item => item.id === args.p_session_id ? {...item, session_type: 'easy', title: String(args.p_change && (args.p_change as Record<string, unknown>).title), revision: '2'} : item);
    decisions.push({id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c299', proposal_id: args.p_proposal_id, cycle_id: args.p_cycle_id,
      session_id: args.p_session_id, decision, algorithm_version: args.p_algorithm_version, reference_date: args.p_reference_date,
      valid_until: args.p_valid_until, archive_revision: '17', expected_api_revision: '1', expected_cycle_revision: '1',
      expected_session_revision: args.p_expected_session_revision, session_type_before: decision === 'approved' ? 'quality' : null,
      session_type_after: decision === 'approved' ? 'easy' : null, session_title_before: decision === 'approved' ? 'Qualità' : null,
      session_title_after: decision === 'approved' ? String((args.p_change as Record<string, unknown>).title) : null, created_at: new Date().toISOString()});
    return {data: {decision_id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c299', proposal_id: args.p_proposal_id, decision, applied: decision === 'approved', idempotent: false, revision: apiRevision}, error: null};
  }
  return {data: null, error: {code: '42883'}};
};

createRoot(document.getElementById('root')!).render(<main className="v4-theme-root content" style={{padding: 20}}>
  <h1>Coach Center · fixture sintetica</h1>
  <PlanningWorkspace rpc={rpc} archive={archive} today={today} timezone="Europe/Rome" archiveLoading={false} coach/>
</main>);

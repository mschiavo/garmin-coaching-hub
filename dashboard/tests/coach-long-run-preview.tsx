import React from 'react';
import {createRoot} from 'react-dom/client';
import {shift} from '../src/analytics/dates.ts';
import {CoachOverview} from '../src/components/v4/CoachOverview.tsx';
import '../src/style.css';
import '../src/components/v4/v4-components.css';

const today = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Europe/Rome'}).format(new Date());
const recent = shift(today, -14);
const empty = shift(today, -7);
const next = shift(today, 2);
const cycle = {id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c201', name: 'Ciclo dimostrativo', start_date: shift(today, -28), end_date: shift(today, 28), timezone: 'Europe/Rome', status: 'active', revision: '1'};
const pastLong = {id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c202', cycle_id: cycle.id, week_start: shift(recent, -((new Date(`${recent}T12:00:00Z`).getUTCDay() + 6) % 7)), session_date: recent, sport: 'running', session_type: 'long', title: 'Lungo domenicale', description: null, notes: null, target_distance_m: '14000', target_duration_s: null, status: 'planned', completion_kind: null, revision: '1'};
const emptyLong = {...pastLong, id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c203', session_date: empty, title: 'Lungo senza attività registrata'};
const nextLong = {...pastLong, id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c204', session_date: next, title: 'Prossimo lungo', target_distance_m: '16000'};
const activityId = '9010000000000001';
const coverage = (date: string, count: number) => ({date, source: 'activities', attempt_state: count ? 'success_with_data' : 'success_empty', evidence: count ? 'success_with_data' : 'success_empty', attempted_at: `${date}T22:00:00Z`, succeeded_at: `${date}T22:00:00Z`, item_count: count, quality: 'verified', error_code: null, reconciliation: 'verified', observed_count: count, missing_count: 0});
const activity = {id: activityId, date: recent, type: 'running', name: 'Corsa lunga sintetica', distance_m: 13700, duration_s: 5200, average_hr: null};
const archive = {
  activities: [activity], daily: [{date: recent, sleep_h: 7.4, hrv: 51, resting_hr: null, stress: null, bb_charged: null, bb_drained: null, steps: null}], updated_at: null,
  metadata: {api_version: 2, schema_version: 34, reliability_version: 1, revision: '1', activities: {min: recent, max: recent, count: 1}, daily: {min: recent, max: recent, count: 1}, coverage: {min: empty, max: recent, count: 2}, coverage_status: 'available', anomalies: {activities: 0, daily: 0}, updated_at: null},
  coverage: [coverage(recent, 1), coverage(empty, 0)], requested: {start: shift(today, -28), end: today}, acquired: {start: shift(today, -28), end: today},
};
const link = {id: 'a98e4552-8c7b-4bb5-9f0c-9aa3bf31c299', session_id: pastLong.id, activity_id: activityId, link_source: 'manual', verification_state: 'verified', linked_at: `${recent}T12:00:00Z`, revision: '1'};
const snapshot = {revision: '1', cycles: [cycle], cycleId: cycle.id, sessions: [pastLong, emptyLong, nextLong], links: [link], globalLinks: [link], decisions: []};

createRoot(document.getElementById('root')!).render(<main className="v4-theme-root content" style={{padding: 20}}>
  <h1>Coach Center · fixture sintetica</h1>
  <CoachOverview archive={archive} loading={false} snapshot={snapshot} cycle={cycle} today={today} day={today} timezone="Europe/Rome"/>
</main>);

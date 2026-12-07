import {planningDayEvidence} from './planningAdapter.ts';
import {inside, monday, shift, validDate} from './dates.ts';
import type {CoachProposal, EvidenceStatus} from './coaching.ts';
import type {Archive} from '../dataApi.ts';
import type {Cycle} from '../planning/client.ts';
import type {PlanningSnapshot} from '../planning/usePlanningSnapshot.ts';

export function decisionBlockReason({proposal, cycle, snapshot, archive, timezone, today, referenceDate, utcToday, unavailable, assessmentStatus}: {
  proposal?: CoachProposal; cycle: Cycle | null; snapshot: PlanningSnapshot | null; archive: Archive | null;
  timezone: string; today: string; referenceDate: string; utcToday: string; unavailable: boolean; assessmentStatus?: EvidenceStatus;
}) {
  if (referenceDate !== today) return 'Report storico in sola lettura.';
  if (unavailable || !snapshot || !archive?.metadata || !proposal || !cycle) return 'Attendi uno snapshot completo.';
  if (assessmentStatus === 'invalid') return 'Evidenze pertinenti discordanti: decisioni sospese.';
  if (cycle.timezone !== timezone) return 'Fusi del ciclo e dell’archivio diversi: decisioni sospese.';
  if (!['draft', 'active'].includes(cycle.status)) return 'Il ciclo non accetta decisioni.';
  if (!validDate(utcToday) || today < shift(utcToday, -1) || today > shift(utcToday, 1) ||
      proposal.validUntil !== shift(today, 7) || proposal.validUntil < utcToday) return 'Data della proposta fuori dal contratto server.';
  if (snapshot.decisions.some(row => row.cycle_id === cycle.id && row.proposal_id === proposal.id)) {
    return 'Esiste già una decisione condivisa per questa proposta. Consulta la cronologia.';
  }
  return null;
}

export function coachCalendar(snapshot: PlanningSnapshot, archive: Archive | null, day: string, today: string) {
  const start = monday(day);
  const end = shift(start, 6);
  const stored = new Map(archive?.activities.map(row => [String(row.id), row]));
  const global = new Map<string, typeof snapshot.globalLinks>();
  for (const link of snapshot.globalLinks) {
    const bucket = global.get(link.activity_id) ?? [];
    bucket.push(link);
    global.set(link.activity_id, bucket);
  }
  const cycleIds = new Set(snapshot.sessions.map(session => session.id));
  const linksBySession = new Map<string, typeof snapshot.links>();
  for (const link of snapshot.links) {
    const links = linksBySession.get(link.session_id) ?? [];
    links.push(link);
    linksBySession.set(link.session_id, links);
  }
  const sessions = snapshot.sessions.slice().sort((a, b) => a.session_date.localeCompare(b.session_date) || a.id.localeCompare(b.id));
  const days = Array.from({length: 7}, (_, index) => {
    const date = shift(start, index);
    const activities = archive?.activities.filter(row => row.date === date) ?? [];
    const {state: status, reason} = planningDayEvidence(archive, date, today);
    const planned = sessions.filter(row => row.session_date === date).map(session => {
      const links = linksBySession.get(session.id) ?? [];
      const activity = links.length === 1 ? stored.get(links[0].activity_id) : undefined;
      let state = 'Non valutabile';
      if (session.sport === 'rest' || session.session_type === 'rest') state = session.title.toLowerCase().includes('indisponibilità') ? 'Indisponibilità programmata' : 'Riposo previsto';
      else if (session.status === 'cancelled' || session.status === 'skipped') state = session.status === 'cancelled' ? 'Annullata' : 'Saltata';
      else if (links.length > 1) state = 'Associazioni multiple';
      else if (links.length && links[0].verification_state !== 'verified') state = 'Associazione non verificata';
      else if (links.length && (!activity || status === 'conflict')) state = 'Associazione con dati discordanti o non caricati';
      else if (activity) state = 'Associata';
      else if (session.completion_kind === 'manual') state = 'Completamento manuale';
      else if (session.status === 'completed') state = 'Completamento dichiarato · link non verificato';
      else if (date >= today && session.status === 'planned') state = 'Pianificata';
      else if (status === 'conflict') state = 'Copertura discordante';
      else if (status === 'verified' && session.status === 'planned' && activities.length === 0) state = 'Nessuna attività rilevata · copertura verificata';
      else if (status === 'verified' && activities.length > 0) state = 'Attività presenti · nessuna associazione a questa seduta';
      else if (status === 'partial' || status === 'historical') state = 'Non valutabile · copertura parziale o storica';
      return {session, links, activity, state};
    });
    const observed = activities.map(activity => {
      const links = global.get(String(activity.id)) ?? [];
      const association = links.length > 1 ? 'Associazioni discordanti' : !links.length ? 'Senza associazione' : links[0].verification_state !== 'verified' ? 'Associazione non verificata' : cycleIds.has(links[0].session_id) ? 'Associata a questo ciclo' : 'Associata fuori da questo ciclo';
      return {activity, association};
    });
    return {date, planned, observed, status, reason};
  });
  return {start, end, days, next: sessions.find(row => row.sport !== 'rest' && row.session_type !== 'rest' && row.status === 'planned' && row.session_date >= day),
    comparable: inside(day, archive?.acquired ?? {start: '', end: ''})};
}

export function coachWeekFacts(calendar: ReturnType<typeof coachCalendar>, today: string) {
  const days = calendar.days;
  const sessions = days.flatMap(day => day.planned).filter(row => row.session.sport !== 'rest' && row.session.session_type !== 'rest');
  const observed = days.flatMap(day => day.observed);
  const sessionState = (state: string) => sessions.filter(row => row.state === state).length;
  return {
    planned: sessionState('Pianificata'),
    linked: sessionState('Associata'),
    manual: sessionState('Completamento manuale'),
    completedUnverified: sessionState('Completamento dichiarato · link non verificato'),
    unlinkedSameDay: sessionState('Attività presenti · nessuna associazione a questa seduta'),
    noActivityVerifiedDays: days.filter(day => day.status === 'verified' && day.observed.length === 0).length,
    unknownCoverageDays: days.filter(day => day.date <= today && ['unknown', 'historical', 'partial', 'conflict'].includes(day.status)).length,
    sessionConflicts: sessions.filter(row => /discordant|multip|non caricat/i.test(row.state)).length,
    sessionUncertain: sessions.filter(row => ['Associazione non verificata', 'Completamento dichiarato · link non verificato', 'Attività presenti · nessuna associazione a questa seduta', 'Non valutabile', 'Non valutabile · copertura parziale o storica'].includes(row.state)).length,
    unlinkedActivities: observed.filter(row => row.association === 'Senza associazione').length,
    outsideCycleActivities: observed.filter(row => row.association === 'Associata fuori da questo ciclo').length,
    unverifiedActivities: observed.filter(row => row.association === 'Associazione non verificata').length,
    conflictingActivities: observed.filter(row => row.association === 'Associazioni discordanti').length,
  };
}

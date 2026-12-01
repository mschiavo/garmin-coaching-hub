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
  const global = new Map(snapshot.globalLinks.map(link => [link.activity_id, link]));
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
      if (session.status === 'cancelled' || session.status === 'skipped') state = session.status === 'cancelled' ? 'Annullata' : 'Saltata';
      else if (links.length > 1) state = 'Associazioni multiple';
      else if (links.length && (!activity || links[0].verification_state !== 'verified' || status === 'conflict')) state = 'Evidenze discordanti o incomplete';
      else if (activity) state = 'Associata';
      else if (session.completion_kind === 'manual') state = 'Completamento manuale';
      else if (status === 'conflict') state = 'Dati discordanti';
      else if (date >= today && session.status === 'planned') state = 'Pianificata';
      else if (status === 'verified' && session.status === 'planned') state = 'Non associata · copertura verificata';
      return {session, links, activity, state};
    });
    const observed = activities.map(activity => {
      const link = global.get(String(activity.id));
      return {activity, association: !link ? 'Senza associazione' : cycleIds.has(link.session_id) ? 'Associata a questo ciclo' : 'Associata fuori da questo ciclo'};
    });
    return {date, planned, observed, status, reason};
  });
  return {start, end, days, next: sessions.find(row => row.status === 'planned' && row.session_date >= day),
    comparable: inside(day, archive?.acquired ?? {start: '', end: ''})};
}

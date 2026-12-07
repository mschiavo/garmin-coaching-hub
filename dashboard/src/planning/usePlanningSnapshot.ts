import {useCallback, useEffect, useRef, useState} from 'react';
import {createPlanningClient, PlanningError, type ActivityLink, type Cycle, type CycleGoal, type DecisionRow, type MatchSuggestion, type PlanningRpc, type Session} from './client.ts';

export type PlanningSnapshot = {
  revision: string;
  cycles: Cycle[];
  cycleId: string;
  sessions: Session[];
  links: ActivityLink[];
  globalLinks: ActivityLink[];
  decisions: DecisionRow[];
  matchSuggestions: MatchSuggestion[];
  goals: CycleGoal[];
};

export function usePlanningSnapshot(rpc: PlanningRpc) {
  const request = useRef<AbortController | null>(null);
  const selected = useRef('');
  const pending = useRef(false);
  const [snapshot, setSnapshot] = useState<PlanningSnapshot | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  const run = useCallback(async (mutation?: (api: ReturnType<typeof createPlanningClient>) => Promise<unknown>, success = '') => {
    if (mutation && pending.current) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const {signal} = controller;
    const api = createPlanningClient(rpc, signal);
    pending.current = true;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      if (mutation) {
        await mutation(api);
        signal.throwIfAborted();
        setMessage(success);
      }
      const cycles = await api.listCycles();
      const cycleId = cycles.rows.find(cycle => cycle.id === selected.current)?.id ?? cycles.rows[0]?.id ?? '';
      const sessions = cycleId ? await api.listSessions({p_cycle_id: cycleId}) : null;
      const globalLinks = await api.listLinks(null, cycles.revision);
      const decisions = await api.listDecisions(cycles.revision);
      const suggestions = await api.listMatchSuggestions(cycles.revision);
      const goals = await api.listCycleGoals(cycleId || null, cycles.revision);
      if ((sessions && (sessions.revision !== cycles.revision || sessions.rows.some(row => row.cycle_id !== cycleId))) ||
          globalLinks.revision !== cycles.revision || decisions.revision !== cycles.revision || suggestions.revision !== cycles.revision || goals.revision !== cycles.revision) {
        throw new PlanningError('conflict', 'Il piano è cambiato durante il caricamento. Ricaricalo.');
      }
      const sessionIds = new Set(sessions?.rows.map(row => row.id));
      signal.throwIfAborted();
      selected.current = cycleId;
      setSnapshot({
        revision: cycles.revision, cycles: cycles.rows, cycleId, sessions: sessions?.rows ?? [],
        links: globalLinks.rows.filter(row => sessionIds.has(row.session_id)), globalLinks: globalLinks.rows, decisions: decisions.rows, matchSuggestions:suggestions.rows, goals:goals.rows,
      });
    } catch (reason) {
      if (!signal.aborted) {
        setSnapshot(null);
        setError(reason instanceof PlanningError ? reason.message : 'Operazione Planning non riuscita.');
      }
    } finally {
      if (!signal.aborted) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [rpc]);

  useEffect(() => {
    void run();
    return () => request.current?.abort();
  }, [run]);

  return {
    snapshot, busy, error, message,
    reload: () => run(),
    select: (id: string) => {
      selected.current = id;
      void run();
    },
    transact: run,
  };
}

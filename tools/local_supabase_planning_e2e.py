"""Exercise V4.1 Planning RPCs against an isolated local Supabase stack."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta
import json
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import traceback
from urllib.parse import unquote, urlsplit
from zoneinfo import ZoneInfo

import psycopg
from psycopg.conninfo import make_conninfo
import requests

from tools.local_supabase_e2e import LocalTargetError, read_cli_env
from tools.planning_anon_rpc import anonymous_rpc_result
from tools.planning_decision_diagnostic import decision_replay_result
from tools.staging_fixture import fixture_sql


ROOT = Path(__file__).resolve().parents[1]
API_URL_EXPECTED = "http://127.0.0.1:54331"
DB_PORT_EXPECTED = 54332
SYSTEM_ID_RE = re.compile(r"[1-9][0-9]{0,19}")
RPC_FILES = (
    "supabase/bootstrap.sql",
    "supabase/dashboard.sql",
    "supabase/migrations/0034_data_intelligence.sql",
    "supabase/migrations/0035_staging_reliability.sql",
    "supabase/migrations/0036_v41_planning.sql",
    "supabase/migrations/0037_v41_planning_rpc.sql",
    "supabase/migrations/0038_v42_coach_persistence.sql",
    "supabase/migrations/0039_v46_autonomous_coach.sql",
    "supabase/migrations/0040_v46_garmin_matching.sql",
)


def _credentials() -> tuple[dict[str, str], str]:
    if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true":
        expected_id = os.environ.get("GCH_E2E_EXPECTED_SYSTEM_ID", "")
        project_id = os.environ.get("GCH_E2E_INTERNAL_PROJECT_ID", "gch-v41-planning-rpc-e2e")
        db_password = os.environ.get("GCH_E2E_DB_PASSWORD", "")
        rest_url = os.environ.get("GCH_E2E_REST_URL", "")
        auth_url = os.environ.get("GCH_E2E_AUTH_URL", "")
        anon_key = os.environ.get("GCH_E2E_ANON_KEY", "")
        if project_id not in ("gch-v41-planning-rpc-e2e", "gch-v46-coach-e2e", "gch-v46-coach-clean", "gch-v46-coach-final", "gch-v46-coach-final2", "gch-v46-coach-final3", "gch-v46-coach-final4", "gch-v46-coach-final5"):
            raise LocalTargetError("Project id Docker effimero non autorizzato")
        expected_rest = f"http://supabase_rest_{project_id}:3000"
        expected_auth = f"http://supabase_auth_{project_id}:9999"
        if (not SYSTEM_ID_RE.fullmatch(expected_id) or int(expected_id) > 2**64-1
                or rest_url != expected_rest
                or auth_url != expected_auth
                or not db_password or not anon_key or "\n" in anon_key):
            raise LocalTargetError("Target Docker effimero non identificabile")
        options = {"host":f"supabase_db_{project_id}","port":5432,"dbname":"postgres",
                   "user":"postgres","password":db_password,"connect_timeout":10}
        with psycopg.connect(make_conninfo(**options)) as conn:
            actual = conn.execute("SELECT system_identifier::text FROM pg_catalog.pg_control_system()").fetchone()[0]
            if actual != expected_id:
                raise LocalTargetError("Identità cluster effimero non corrispondente")
            installed = conn.execute("SELECT pg_catalog.to_regclass('planning_private.generated_plan_proposals')").fetchone()[0]
            if installed is None:
                for relative in RPC_FILES:
                    conn.execute((ROOT / relative).read_text(encoding="utf-8"), prepare=False)
            elif conn.execute("SELECT pg_catalog.to_regprocedure('public.planning_list_activity_match_suggestions_v1(integer,text)')").fetchone()[0] is None:
                conn.execute((ROOT / "supabase/migrations/0040_v46_garmin_matching.sql").read_text(encoding="utf-8"), prepare=False)
            reference = datetime.now(ZoneInfo("Europe/Rome")).date()
            counts = conn.execute("SELECT (SELECT count(*) FROM coaching.garmin_activities),"
                                  "(SELECT count(*) FROM coaching.garmin_daily_metrics),"
                                  "(SELECT count(*) FROM coaching.import_coverage)").fetchone()
            if counts == (0,0,0):
                conn.execute(fixture_sql(reference, False, database="postgres", system_id=expected_id,
                                         local_supabase=True), prepare=False)
            elif counts != (10,8,6):
                synthetic_matches=conn.execute("SELECT count(*) FROM coaching.garmin_activities WHERE activity_id BETWEEN 9020000000000000 AND 9020000000999999").fetchone()[0]
                if counts[0] != 10+synthetic_matches or counts[1:] != (8,6) or synthetic_matches>1000:
                    raise LocalTargetError("Archivio effimero con inventario inatteso")
        return {"API_URL":rest_url,"AUTH_URL":auth_url,"ANON_KEY":anon_key}, expected_id
    project_dir = Path(os.environ.get("GCH_SUPABASE_DIR", ""))
    expected_id = os.environ.get("GCH_E2E_EXPECTED_SYSTEM_ID", "")
    if (not project_dir.is_absolute()
            or project_dir != Path(os.environ.get("RUNNER_TEMP", "")) / "gch-v41-planning-rpc"
            or not (project_dir / "supabase" / "config.toml").is_file()
            or not SYSTEM_ID_RE.fullmatch(expected_id)
            or int(expected_id) > 2**64 - 1):
        raise LocalTargetError("Target effimero non identificabile")
    status = subprocess.run(["supabase", "status", "--output", "env"], cwd=project_dir,
                            capture_output=True, text=True, timeout=90, check=False)
    if status.returncode:
        raise LocalTargetError("Stack Supabase locale non disponibile")
    env = read_cli_env(status.stdout)
    api = urlsplit(env["API_URL"])
    dsn = urlsplit(env["DB_URL"])
    if (env["API_URL"] != API_URL_EXPECTED
            or (api.scheme, api.hostname, api.port, api.path, api.query, api.fragment) !=
            ("http", "127.0.0.1", 54331, "", "", "")
            or dsn.scheme not in ("postgres", "postgresql")
            or dsn.hostname != "127.0.0.1" or dsn.port != DB_PORT_EXPECTED
            or dsn.path != "/postgres" or dsn.username != "postgres"
            or not dsn.password or dsn.query or dsn.fragment):
        raise LocalTargetError("Target locale fuori dai binding attesi")
    if not env["ANON_KEY"] or "\n" in env["ANON_KEY"]:
        raise LocalTargetError("Chiave locale publishable non disponibile")
    options = {
        "host": "127.0.0.1", "port": DB_PORT_EXPECTED, "dbname": "postgres",
        "user": "postgres", "password": unquote(dsn.password), "connect_timeout": 10,
    }
    with psycopg.connect(make_conninfo(**options)) as conn:
        actual = conn.execute("SELECT system_identifier::text FROM pg_catalog.pg_control_system()").fetchone()[0]
        if actual != expected_id:
            raise LocalTargetError("Identità cluster non corrispondente")
        installed = conn.execute("SELECT pg_catalog.to_regclass('planning_private.generated_plan_proposals')").fetchone()[0]
        if installed is None:
            for relative in RPC_FILES:
                conn.execute((ROOT / relative).read_text(encoding="utf-8"), prepare=False)
        reference = datetime.now(ZoneInfo("Europe/Rome")).date()
        counts = conn.execute("SELECT (SELECT count(*) FROM coaching.garmin_activities),"
                              "(SELECT count(*) FROM coaching.garmin_daily_metrics),"
                              "(SELECT count(*) FROM coaching.import_coverage)").fetchone()
        if counts == (0,0,0):
            conn.execute(fixture_sql(reference, False, database="postgres", system_id=expected_id,
                                     local_supabase=True), prepare=False)
        elif counts != (10,8,6):
            raise LocalTargetError("Archivio effimero con inventario inatteso")
    return env, expected_id


def _post(session: requests.Session, base: str, key: str, path: str, payload: dict,
          token: str | None = None) -> requests.Response:
    headers = {"apikey": key, "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return session.post(base + path, headers=headers, json=payload, timeout=20,
                        allow_redirects=False)


def _login(session: requests.Session, base: str, key: str, email: str, password: str) -> str:
    path = "/token?grant_type=password" if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true" else "/auth/v1/token?grant_type=password"
    response = _post(session, base, key, path,
                     {"email": email, "password": password})
    if response.status_code != 200:
        raise LocalTargetError("Login sintetico rifiutato")
    token = response.json().get("access_token")
    if not isinstance(token, str) or not token:
        raise LocalTargetError("Sessione sintetica incompleta")
    return token


def _rpc(session: requests.Session, base: str, key: str, name: str, payload: dict,
         token: str | None = None) -> requests.Response:
    path = f"/rpc/{name}" if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true" else f"/rest/v1/rpc/{name}"
    return _post(session, base, key, path, payload, token)


def run() -> None:
    env, system_id = _credentials()
    base, key = env["API_URL"], env["ANON_KEY"]
    auth_base = env.get("AUTH_URL", base)
    auth_path = lambda path: path if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true" else "/auth/v1" + path
    allowed_email = f"planning-allowed-{secrets.token_hex(8)}@example.invalid"
    second_allowed_email = f"planning-allowed-second-{secrets.token_hex(8)}@example.invalid"
    denied_email = f"planning-denied-{secrets.token_hex(8)}@example.invalid"
    allowed_password = secrets.token_urlsafe(30)
    second_allowed_password = secrets.token_urlsafe(30)
    denied_password = secrets.token_urlsafe(30)
    with requests.Session() as http:
        http.trust_env = False
        accounts = []
        for email, password in ((allowed_email, allowed_password), (second_allowed_email, second_allowed_password),
                                (denied_email, denied_password)):
            created = _post(http, auth_base, key, auth_path("/signup"), {"email": email, "password": password})
            if created.status_code not in (200, 201):
                raise LocalTargetError("Creazione utente Auth sintetico non riuscita")
            body = created.json()
            value = body.get("user", body) if isinstance(body, dict) else {}
            user_id = value.get("id") if isinstance(value, dict) else None
            if not isinstance(user_id, str):
                raise LocalTargetError("Utente Auth sintetico senza id")
            accounts.append(user_id)

        if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true":
            project_id = os.environ.get("GCH_E2E_INTERNAL_PROJECT_ID", "gch-v41-planning-rpc-e2e")
            db_options = {"host":f"supabase_db_{project_id}","port":5432,"dbname":"postgres",
                          "user":"postgres","password":os.environ["GCH_E2E_DB_PASSWORD"],"connect_timeout":10}
        else:
            dsn = urlsplit(env["DB_URL"])
            db_options = {"host":"127.0.0.1","port":DB_PORT_EXPECTED,"dbname":"postgres",
                          "user":"postgres","password":unquote(dsn.password),"connect_timeout":10}
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            current = conn.execute("SELECT system_identifier::text FROM pg_catalog.pg_control_system()").fetchone()[0]
            if current != system_id:
                raise LocalTargetError("Identità PostgreSQL cambiata durante il test")
            conn.execute("INSERT INTO dashboard_private.allowed_users(user_id) VALUES (%s),(%s)",
                         (accounts[0], accounts[1]))

        anonymous = _rpc(http, base, key, "planning_list_cycles_v1", {})
        anonymous_denied, anonymous_code, private_data = anonymous_rpc_result(anonymous)
        anonymous_status = anonymous.status_code if isinstance(anonymous.status_code, int) else "invalid"
        print(f"category=anonymous_rpc_check status={anonymous_status} error_code={anonymous_code} private_data_returned={str(private_data).lower()}")
        if not anonymous_denied:
            raise LocalTargetError("Risposta RPC anonima fuori dal contratto di diniego")

        allowed_token = _login(http, auth_base, key, allowed_email, allowed_password)
        snapshot_before_proposal = _rpc(http, base, key, "planning_list_cycles_v1", {"p_limit": 100}, allowed_token)
        if snapshot_before_proposal.status_code != 200:
            raise LocalTargetError("Snapshot Planning per la proposta non disponibile")
        proposal_revision = snapshot_before_proposal.json().get("revision")
        today_local = datetime.now(ZoneInfo("Europe/Rome")).date()
        first_monday = today_local + timedelta(days=(7-today_local.weekday())%7)
        week_end = first_monday + timedelta(days=6)
        proposal_key = f"gch-plan/0.2.0:{secrets.token_hex(12)}"
        proposal_config = {"name":"Synthetic generated plan","goal":"half_marathon","timezone":"Europe/Rome",
                          "availability":{"sessionsPerWeek":2},
                          "mainRace":{"name":"Synthetic event","date":week_end.isoformat(),"targetTimeSeconds":7200}}
        proposal_evidence = {"source":"synthetic_fixture","completeWeeks":8}
        proposal_plan = {"status":"ready","algorithmVersion":"gch-plan/0.2.0","proposalKey":proposal_key,
          "startDate":first_monday.isoformat(),"endDate":week_end.isoformat(),"goal":"half_marathon",
          "goalAssessment":"Synthetic evidence only.","warnings":[],"missing":[],"issues":[],"weeks":[{
            "number":1,"start":first_monday.isoformat(),"end":week_end.isoformat(),"phase":"Base",
            "targetDistanceM":5500,"targetSessions":2,"note":"Synthetic E2E plan.","workouts":[
              {"id":"synthetic-easy","date":(first_monday+timedelta(days=1)).isoformat(),"weekStart":first_monday.isoformat(),"type":"easy","title":"Synthetic easy","purpose":"Fixture","distanceM":3000,"durationMinutes":None,"intensity":"Easy; no pace prescribed","warmup":None,"main":"Synthetic","cooldown":None,"notes":"","source":"derived"},
              {"id":"synthetic-long","date":(first_monday+timedelta(days=4)).isoformat(),"weekStart":first_monday.isoformat(),"type":"long","title":"Synthetic long","purpose":"Fixture","distanceM":2500,"durationMinutes":None,"intensity":"Easy; no pace prescribed","warmup":None,"main":"Synthetic","cooldown":None,"notes":"","source":"derived"}
            ]}]}
        proposal_args={"p_proposal_key":proposal_key,"p_expected_api_revision":proposal_revision,
                       "p_config":proposal_config,"p_evidence":proposal_evidence,"p_plan":proposal_plan}
        proposal_saved=_rpc(http,base,key,"planning_save_generated_plan_v1",proposal_args,allowed_token)
        if proposal_saved.status_code!=200 or proposal_saved.json().get("status")!="pending" or proposal_saved.json().get("idempotent") is not False:
            body=proposal_saved.json() if proposal_saved.headers.get("content-type","").startswith("application/json") else {}
            code=body.get("code") if isinstance(body,dict) else None
            safe_code=code if isinstance(code,str) and re.fullmatch(r"[0-9A-Z]{5}",code) else "unknown"
            raise LocalTargetError(f"Salvataggio proposta coach non riuscito (http={proposal_saved.status_code}, sqlstate={safe_code})")
        proposal_id=proposal_saved.json().get("proposal_id")
        replay=_rpc(http,base,key,"planning_save_generated_plan_v1",proposal_args,allowed_token)
        if replay.status_code!=200 or replay.json().get("proposal_id")!=proposal_id or replay.json().get("idempotent") is not True:
            raise LocalTargetError("Replay della proposta non è idempotente")
        altered_args={**proposal_args,"p_config":{**proposal_config,"name":"different"}}
        altered=_rpc(http,base,key,"planning_save_generated_plan_v1",altered_args,allowed_token)
        if altered.status_code not in (409,500) or altered.json().get("code")!="23505":
            raise LocalTargetError("Riutilizzo della chiave proposta con contenuto diverso non rifiutato")
        approved=_rpc(http,base,key,"planning_approve_generated_plan_v1",{"p_proposal_id":proposal_id,"p_expected_revision":"1"},allowed_token)
        if approved.status_code!=200 or approved.json().get("status")!="approved" or approved.json().get("idempotent") is not False:
            raise LocalTargetError("Approvazione proposta generata non riuscita")
        generated_cycle_id=approved.json().get("cycle_id")
        approval_replay=_rpc(http,base,key,"planning_approve_generated_plan_v1",{"p_proposal_id":proposal_id,"p_expected_revision":"1"},allowed_token)
        if approval_replay.status_code!=200 or approval_replay.json().get("cycle_id")!=generated_cycle_id or approval_replay.json().get("idempotent") is not True:
            raise LocalTargetError("Replay approvazione non idempotente")
        generated_cycle=_rpc(http,base,key,"planning_get_cycle_v1",{"p_id":generated_cycle_id},allowed_token)
        if generated_cycle.status_code!=200 or len(generated_cycle.json().get("weeks",[]))!=1 or len(generated_cycle.json().get("sessions",[]))!=2:
            raise LocalTargetError("Ciclo o sedute generate non persistiti")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            generated_goal=conn.execute("SELECT scope,metric,target::numeric,unit,direction,event_name FROM planning_private.training_goals WHERE cycle_id=%s",(generated_cycle_id,)).fetchone()
        if generated_goal is None or generated_goal[:2]!=("race","race_time") or generated_goal[3:5]!=("s","lower_is_better") or generated_goal[5]!="Synthetic event" or float(generated_goal[2])!=7200:
            raise LocalTargetError("Obiettivo strutturato non persistito con ciclo approvato")
        # Writer-trigger matching only considers recent running rows with
        # distance/duration evidence. Strong unique matches link automatically;
        # multi-candidate rows remain explicit athlete decisions.
        generated_sessions=generated_cycle.json().get("sessions",[])
        easy_session=next((row for row in generated_sessions if row.get("title")=="Synthetic easy"),None)
        if not isinstance(easy_session,dict): raise LocalTargetError("Seduta sintetica per matching non trovata")
        ambiguous_date=first_monday.isoformat()
        match_id_base=9020000000000000+secrets.randbelow(999999)
        for ordinal,target in ((2,4000),(3,4200)):
            created_match_session=_rpc(http,base,key,"planning_create_session_v1",{
              "p_session_date":ambiguous_date,"p_sport":"running","p_session_type":"easy","p_title":f"Synthetic match candidate {ordinal}",
              "p_cycle_id":generated_cycle_id,"p_week_start":first_monday.isoformat(),"p_ordinal":ordinal,"p_target_distance_m":target},allowed_token)
            if created_match_session.status_code!=200: raise LocalTargetError("Seduta candidata sintetica non creata")
        def insert_synthetic_activity(activity_id:int, day:date, summary:dict) -> None:
            with psycopg.connect(make_conninfo(**db_options)) as conn:
                conn.execute("INSERT INTO coaching.garmin_activities(activity_id,activity_date,activity_type,raw_data) VALUES (%s,%s,'running',%s) ON CONFLICT(activity_id) DO UPDATE SET raw_data=EXCLUDED.raw_data",
                             (activity_id,day,json.dumps({"summary":summary})))
        auto_activity_id=match_id_base+1; ambiguous_activity_id=match_id_base+2
        no_distance_activity_id=match_id_base+3; historical_activity_id=match_id_base+4
        insert_synthetic_activity(auto_activity_id,first_monday+timedelta(days=1),{"distance":3000,"duration":1800})
        insert_synthetic_activity(auto_activity_id,first_monday+timedelta(days=1),{"distance":3000,"duration":1800})
        insert_synthetic_activity(ambiguous_activity_id,first_monday,{"distance":4100,"duration":2400})
        insert_synthetic_activity(no_distance_activity_id,first_monday,{"duration":2400})
        insert_synthetic_activity(historical_activity_id,first_monday-timedelta(days=30),{"distance":3000,"duration":1800})
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            automatic=conn.execute("SELECT count(*)::int,min(link_source),min(verification_state) FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(auto_activity_id,)).fetchone()
            duplicate_count=conn.execute("SELECT count(*)::int FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(auto_activity_id,)).fetchone()[0]
            false_positive_count=conn.execute("SELECT count(*)::int FROM planning_private.session_activity_links WHERE activity_id IN (%s,%s) AND unlinked_at IS NULL",(no_distance_activity_id,historical_activity_id)).fetchone()[0]
            suggestion_count=conn.execute("SELECT count(*)::int FROM planning_private.activity_match_suggestions WHERE activity_id=%s AND status='pending'",(ambiguous_activity_id,)).fetchone()[0]
        if automatic!=(1,"garmin_match","verified") or duplicate_count!=1 or false_positive_count!=0 or suggestion_count!=2:
            raise LocalTargetError(f"Matching synth non conforme (auto={automatic[0]}:{automatic[1]}:{automatic[2]}, duplicate={duplicate_count}, ambiguous={suggestion_count}, false_positive={false_positive_count})")
        suggested=_rpc(http,base,key,"planning_list_activity_match_suggestions_v1",{"p_limit":50,"p_expected_revision":None},allowed_token)
        candidate_rows=[row for row in suggested.json().get("rows",[]) if row.get("activity_id")==str(ambiguous_activity_id)] if suggested.status_code==200 else []
        if len(candidate_rows)!=2: raise LocalTargetError("Le associazioni ambigue non sono state presentate all'atleta")
        accepted_candidate=candidate_rows[0]
        confirmed=_rpc(http,base,key,"planning_resolve_activity_match_v1",{"p_suggestion_id":accepted_candidate["id"],"p_decision":"accepted","p_expected_revision":suggested.json().get("revision")},allowed_token)
        if confirmed.status_code!=200 or confirmed.json().get("status")!="accepted": raise LocalTargetError("Conferma esplicita candidata non riuscita")
        confirmed_replay=_rpc(http,base,key,"planning_resolve_activity_match_v1",{"p_suggestion_id":accepted_candidate["id"],"p_decision":"accepted","p_expected_revision":suggested.json().get("revision")},allowed_token)
        if confirmed_replay.status_code!=200 or confirmed_replay.json().get("idempotent") is not True: raise LocalTargetError("Replay della conferma candidata non idempotente")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            confirmed_link=conn.execute("SELECT count(*)::int,min(link_source) FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(ambiguous_activity_id,)).fetchone()
            decision_states=conn.execute("SELECT count(*) FILTER(WHERE status='accepted')::int,count(*) FILTER(WHERE status='resolved_elsewhere')::int FROM planning_private.activity_match_suggestions WHERE activity_id=%s",(ambiguous_activity_id,)).fetchone()
        if confirmed_link!=(1,"manual") or decision_states!=(1,1): raise LocalTargetError("Decisione di match non persistita o non atomica")
        print("category=garmin_match auto=passed ambiguous_review=passed explicit_confirmation=passed replay=passed historical_guard=passed")
        stored_proposals=_rpc(http,base,key,"planning_list_generated_plans_v1",{"p_limit":20},allowed_token)
        if stored_proposals.status_code!=200 or not any(row.get("id")==proposal_id and row.get("status")=="approved" for row in stored_proposals.json().get("rows",[])):
            raise LocalTargetError("Cronologia della proposta non persistita")
        persisted_goals=_rpc(http,base,key,"planning_list_cycle_goals_v1",{"p_cycle_id":generated_cycle_id,"p_expected_api_revision":None},allowed_token)
        persisted_goal_rows=persisted_goals.json().get("rows",[]) if persisted_goals.status_code==200 else []
        if persisted_goals.status_code!=200 or persisted_goals.json().get("revision") is None or not any(row.get("metric")=="race_time" and row.get("event_name")=="Synthetic event" for row in persisted_goal_rows):
            raise LocalTargetError("RPC obiettivi atleta non restituisce la configurazione approvata")
        proposal_snapshot=_rpc(http,base,key,"planning_list_cycles_v1",{"p_limit":100},allowed_token)
        if proposal_snapshot.status_code!=200 or not proposal_snapshot.json().get("revision"):
            raise LocalTargetError("Snapshot Planning non disponibile per la nuova proposta")
        reject_key=f"gch-plan/0.2.0:{secrets.token_hex(12)}"
        reject_args={**proposal_args,"p_proposal_key":reject_key,"p_expected_api_revision":proposal_snapshot.json()["revision"],"p_plan":{**proposal_plan,"proposalKey":reject_key}}
        rejected_save=_rpc(http,base,key,"planning_save_generated_plan_v1",reject_args,allowed_token)
        rejected_id=rejected_save.json().get("proposal_id") if rejected_save.status_code==200 else None
        if rejected_id is None:
            body=rejected_save.json() if rejected_save.headers.get("content-type","").startswith("application/json") else {}
            code=body.get("code") if isinstance(body,dict) else None
            safe_code=code if isinstance(code,str) and re.fullmatch(r"[0-9A-Z]{5}",code) else "unknown"
            raise LocalTargetError(f"Salvataggio proposta da rifiutare non riuscito (http={rejected_save.status_code}, sqlstate={safe_code})")
        rejected=_rpc(http,base,key,"planning_reject_generated_plan_v1",{"p_proposal_id":rejected_id,"p_expected_revision":"1"},allowed_token) if rejected_id else None
        rejected_replay=_rpc(http,base,key,"planning_reject_generated_plan_v1",{"p_proposal_id":rejected_id,"p_expected_revision":"1"},allowed_token) if rejected_id else None
        if not rejected or rejected.status_code!=200 or rejected.json().get("status")!="rejected" or rejected.json().get("idempotent") is not False or not rejected_replay or rejected_replay.status_code!=200 or rejected_replay.json().get("idempotent") is not True:
            codes=[]
            for response in (rejected,rejected_replay):
                if response is None: codes.append("not_called"); continue
                body=response.json() if response.headers.get("content-type","").startswith("application/json") else {}
                code=body.get("code") if isinstance(body,dict) else None
                codes.append(f"{response.status_code}:{code if isinstance(code,str) and re.fullmatch(r'[0-9A-Z]{5}',code) else 'unknown'}")
            raise LocalTargetError("Rifiuto proposta o replay non idempotente ("+",".join(codes)+")")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            rejection_events=conn.execute("SELECT count(*)::int FROM planning_private.generated_plan_events WHERE proposal_id=%s AND event_kind='rejected'",(rejected_id,)).fetchone()[0]
        if rejection_events!=1: raise LocalTargetError("Decisione di rifiuto non append-only o duplicata")
        successor_key=f"gch-plan/0.2.0:{secrets.token_hex(12)}"
        successor_args={**proposal_args,"p_proposal_key":successor_key,"p_expected_api_revision":proposal_snapshot.json()["revision"],
                        "p_config":{**proposal_config,"name":"Synthetic successor plan"},
                        "p_plan":{**proposal_plan,"proposalKey":successor_key}}
        successor_save=_rpc(http,base,key,"planning_save_generated_plan_v1",successor_args,allowed_token)
        successor_id=successor_save.json().get("proposal_id") if successor_save.status_code==200 else None
        successor_approval=_rpc(http,base,key,"planning_approve_generated_plan_v1",{"p_proposal_id":successor_id,"p_expected_revision":"1"},allowed_token) if successor_id else None
        successor_cycle=successor_approval.json().get("cycle_id") if successor_approval and successor_approval.status_code==200 else None
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            cycle_states=conn.execute("SELECT id::text,status FROM planning_private.plan_cycles WHERE id IN (%s::uuid,%s::uuid) ORDER BY id",(generated_cycle_id,successor_cycle)).fetchall() if successor_cycle else []
        if not successor_cycle or len(cycle_states)!=2 or (generated_cycle_id,"archived") not in cycle_states or (successor_cycle,"active") not in cycle_states:
            raise LocalTargetError("La revisione approvata non ha archiviato atomicamente il ciclo precedente")
        print("category=generated_plan_persistence save=passed approval=passed rejection=passed replay=passed goal=passed sessions=2 supersession=passed")

        # Planning records and proposal history are owned by the account, even
        # though the existing allowlist permits both synthetic accounts.
        logout=_post(http,auth_base,key,auth_path("/logout"),{},allowed_token)
        if logout.status_code not in (200,204): raise LocalTargetError("Logout primo account sintetico non riuscito")
        second_token=_login(http,auth_base,key,second_allowed_email,second_allowed_password)
        isolated_plan=_rpc(http,base,key,"planning_list_generated_plans_v1",{"p_limit":20},second_token)
        isolated_cycles=_rpc(http,base,key,"planning_list_cycles_v1",{"p_limit":100},second_token)
        if isolated_plan.status_code!=200 or isolated_plan.json().get("rows")!=[] or isolated_cycles.status_code!=200 or generated_cycle_id in [r.get("id") for r in isolated_cycles.json().get("rows",[])]:
            raise LocalTargetError("Isolamento account Planning V4.6 non rispettato")
        cross_owner_goals=_rpc(http,base,key,"planning_list_cycle_goals_v1",{"p_cycle_id":generated_cycle_id,"p_expected_api_revision":None},second_token)
        if cross_owner_goals.status_code not in (409,500) or cross_owner_goals.json().get("code")!="23503":
            raise LocalTargetError("RPC obiettivi ha rivelato o accettato un ciclo di un altro account")
        logout=_post(http,auth_base,key,auth_path("/logout"),{},second_token)
        if logout.status_code not in (200,204): raise LocalTargetError("Logout secondo account sintetico non riuscito")
        allowed_token=_login(http,auth_base,key,allowed_email,allowed_password)

        cycle_response = _rpc(http, base, key, "planning_create_cycle_v1", {
            "p_name": "Synthetic API plan", "p_start_date": "2026-08-03", "p_end_date": "2026-08-30",
            "p_timezone": "Europe/Rome", "p_status": "draft",
        }, allowed_token)
        if cycle_response.status_code != 200:
            body = cycle_response.json() if cycle_response.headers.get("content-type", "").startswith("application/json") else {}
            code = body.get("code") if isinstance(body, dict) else None
            safe_code = code if isinstance(code, str) and re.fullmatch(r"[0-9A-Z]{5}", code) else "unknown"
            message = body.get("message", "") if isinstance(body, dict) else ""
            category = ("planning_allowlist" if message == "Planning access denied" else
                        "rls_policy" if "row-level security" in str(message).lower() else
                        "database_grant" if "permission denied" in str(message).lower() else "rpc_rejected")
            denied = re.search(r"permission denied for (schema|table|sequence|function) ([A-Za-z0-9_.]+)", str(message), re.I)
            object_name = f" object={denied.group(1)}:{denied.group(2)}" if denied else ""
            raise LocalTargetError(f"Creazione ciclo RPC non riuscita (http={cycle_response.status_code}, sqlstate={safe_code}, category={category}{object_name})")
        cycle = cycle_response.json().get("cycle", {})
        cycle_id = cycle.get("id")
        revision = cycle.get("revision")
        if not isinstance(cycle_id, str) or revision != "1":
            raise LocalTargetError("Risposta ciclo RPC incompleta")

        session_response = _rpc(http, base, key, "planning_create_session_v1", {
            "p_session_date": "2026-08-05", "p_sport": "running", "p_session_type": "easy",
            "p_title": "Synthetic session", "p_cycle_id": cycle_id, "p_week_start": "2026-08-03",
            "p_target_distance_m": 5000,
        }, allowed_token)
        if session_response.status_code != 200:
            raise LocalTargetError("Creazione seduta RPC non riuscita")
        session_id = session_response.json().get("session", {}).get("id")
        if not isinstance(session_id, str):
            raise LocalTargetError("Risposta seduta RPC incompleta")

        page = _rpc(http, base, key, "planning_list_cycles_v1", {"p_status": "draft", "p_limit": 10}, allowed_token)
        if page.status_code != 200 or cycle_id not in [row.get("id") for row in page.json().get("rows", [])]:
            raise LocalTargetError("Lettura/persistenza ciclo RPC non riuscita")
        update = _rpc(http, base, key, "planning_update_cycle_v1", {
            "p_id": cycle_id, "p_expected_revision": "1", "p_patch": {"name": "Synthetic plan updated"},
        }, allowed_token)
        if update.status_code != 200 or update.json().get("cycle", {}).get("revision") != "2":
            raise LocalTargetError("Aggiornamento ciclo o revisione non riusciti")
        conflict = _rpc(http, base, key, "planning_update_cycle_v1", {
            "p_id": cycle_id, "p_expected_revision": "1", "p_patch": {"name": "stale write"},
        }, allowed_token)
        # PostgREST 16 maps SQLSTATE class 40 (transaction rollback) to HTTP 500;
        # the stable contract is the PostgreSQL code 40001 in the response body.
        if conflict.status_code != 500 or conflict.json().get("code") != "40001":
            raise LocalTargetError("Conflitto di revisione non rilevato")

        session_update = _rpc(http, base, key, "planning_update_session_v1", {
            "p_id": session_id, "p_expected_revision": "1", "p_patch": {"title": "Updated synthetic session"},
        }, allowed_token)
        if session_update.status_code != 200:
            raise LocalTargetError("Aggiornamento seduta RPC non riuscito")
        rescheduled = _rpc(http, base, key, "planning_reschedule_session_v1", {
            "p_id": session_id, "p_expected_revision": "2", "p_session_date": "2026-08-06",
        }, allowed_token)
        if rescheduled.status_code != 200:
            raise LocalTargetError("Riprogrammazione seduta RPC non riuscita")
        cancelled = _rpc(http, base, key, "planning_set_session_status_v1", {
            "p_id": session_id, "p_expected_revision": "3", "p_status": "cancelled", "p_origin": "manual",
        }, allowed_token)
        if cancelled.status_code != 200 or cancelled.json().get("session", {}).get("status") != "cancelled":
            raise LocalTargetError("Annullamento logico seduta non riuscito")

        # Use real Auth logins to switch identity. The second account is valid in Auth,
        # but its RPC is denied by the database allowlist; the first account can log in
        # again and still read the persisted cycle after the switch.
        logout = _post(http, auth_base, key, auth_path("/logout"), {}, allowed_token)
        if logout.status_code not in (200, 204):
            raise LocalTargetError("Logout account autorizzato non riuscito")
        denied_token = _login(http, auth_base, key, denied_email, denied_password)
        user_check = http.get(auth_base + auth_path("/user"), headers={"apikey": key, "Authorization": f"Bearer {denied_token}"},
                              timeout=20, allow_redirects=False)
        if user_check.status_code != 200:
            raise LocalTargetError("Account escluso non mantiene una sessione Auth valida")
        denied_call = _rpc(http, base, key, "planning_get_cycle_v1", {"p_id": cycle_id}, denied_token)
        if denied_call.status_code != 403 or denied_call.json().get("code") != "42501":
            raise LocalTargetError("Allowlist non ha negato l'account escluso")
        denied_create = _rpc(http, base, key, "planning_create_cycle_v1", {
            "p_name": "Denied synthetic plan", "p_start_date": "2026-09-01", "p_end_date": "2026-09-07",
            "p_timezone": "UTC", "p_status": "draft",
        }, denied_token)
        if denied_create.status_code != 403 or denied_create.json().get("code") != "42501":
            raise LocalTargetError("Allowlist non ha negato la mutazione dell'account escluso")
        logout = _post(http, auth_base, key, auth_path("/logout"), {}, denied_token)
        if logout.status_code not in (200, 204):
            raise LocalTargetError("Logout account escluso non riuscito")
        allowed_token = _login(http, auth_base, key, allowed_email, allowed_password)
        persisted = _rpc(http, base, key, "planning_get_cycle_v1", {"p_id": cycle_id}, allowed_token)
        if (persisted.status_code != 200 or persisted.json().get("cycle", {}).get("revision") != "2"
                or persisted.json().get("sessions", [{}])[0].get("status") != "cancelled"):
            raise LocalTargetError("Persistenza dopo cambio account non verificata")
        final_page = _rpc(http, base, key, "planning_list_cycles_v1", {"p_limit": 100}, allowed_token)
        if (final_page.status_code != 200
                or any(row.get("name") == "Denied synthetic plan" for row in final_page.json().get("rows", []))):
            raise LocalTargetError("La mutazione rifiutata ha lasciato dati persistiti")

        private = http.get(base + ("/plan_cycles?select=id" if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true" else "/rest/v1/plan_cycles?select=id"),
                           headers={"apikey": key, "Authorization": f"Bearer {allowed_token}",
                                    "Accept-Profile": "planning_private"}, timeout=20, allow_redirects=False)
        if private.status_code != 406:
            raise LocalTargetError("Schema privato esposto da PostgREST")

        # V4.2 RPC regression: the activity id stays decimal text, manual linking
        # is explicit, and stale writes are rejected without automatic retry.
        manual_session = _rpc(http, base, key, "planning_create_session_v1", {
            "p_session_date": "2026-08-06", "p_sport": "running", "p_session_type": "easy",
            "p_title": "Synthetic manual-link session", "p_cycle_id": cycle_id,
            "p_week_start": "2026-08-03", "p_ordinal": 1,
        }, allowed_token)
        if manual_session.status_code != 200:
            raise LocalTargetError("Creazione seduta per link manuale non riuscita")
        manual_session_id = manual_session.json().get("session", {}).get("id")
        links_page = _rpc(http, base, key, "planning_list_activity_links_v1", {
            "p_session_id": None, "p_limit": 100, "p_after_id": None, "p_expected_revision": None,
        }, allowed_token)
        if links_page.status_code != 200:
            body = links_page.json() if links_page.headers.get("content-type", "").startswith("application/json") else {}
            code = body.get("code") if isinstance(body, dict) else None
            safe_code = code if isinstance(code, str) and re.fullmatch(r"[0-9A-Z]{5}", code) else "unknown"
            raise LocalTargetError(f"Lettura link non riuscita (http={links_page.status_code}, sqlstate={safe_code})")
        links_body = links_page.json()
        expected_revision = links_body.get("revision") if isinstance(links_body,dict) else None
        linked = _rpc(http, base, key, "planning_link_activity_v1", {
            "p_session_id": manual_session_id, "p_activity_id": "9010000000000001",
            "p_expected_revision": expected_revision, "p_confirm": True,
        }, allowed_token)
        if linked.status_code != 200 or linked.json().get("link", {}).get("activity_id") != "9010000000000001":
            body = linked.json() if linked.headers.get("content-type", "").startswith("application/json") else {}
            code = body.get("code") if isinstance(body, dict) else None
            safe_code = code if isinstance(code, str) and re.fullmatch(r"[0-9A-Z]{5}", code) else "unknown"
            message = body.get("message", "") if isinstance(body, dict) else ""
            category = ("planning_allowlist" if message == "Planning access denied" else
                        "rls_policy" if "row-level security" in str(message).lower() else
                        "database_grant" if "permission denied" in str(message).lower() else "rpc_rejected")
            message_kind = ("invalid_link" if message == "Invalid manual activity link" else
                            "revision_conflict" if message == "Planning revision conflict" else
                            "activity_missing" if message == "Activity unavailable for manual association" else "other")
            revision_valid = isinstance(expected_revision,str) and re.fullmatch(r"(0|[1-9][0-9]{0,18})",expected_revision) is not None
            revision_value = expected_revision if isinstance(expected_revision,(str,int)) and len(str(expected_revision))<=20 else "other"
            body_shape = ",".join(sorted(links_body.keys())) if isinstance(links_body,dict) else type(links_body).__name__
            raise LocalTargetError(f"Link manuale non riuscito (http={linked.status_code}, sqlstate={safe_code}, category={category}, message={message_kind}, expected_revision_valid={str(revision_valid).lower()}, expected_revision={revision_value}, links_shape={body_shape})")
        links = _rpc(http, base, key, "planning_list_activity_links_v1", {
            "p_session_id": manual_session_id, "p_limit": 100, "p_after_id": None, "p_expected_revision": None,
        }, allowed_token)
        active_link = links.json().get("rows", [{}])[0].get("id") if links.status_code == 200 else None
        if not isinstance(active_link, str):
            raise LocalTargetError("Persistenza del link manuale non verificata")
        stale_unlink = _rpc(http, base, key, "planning_unlink_activity_v1", {
            "p_link_id": active_link, "p_expected_revision": expected_revision,
        }, allowed_token)
        if stale_unlink.status_code != 500 or stale_unlink.json().get("code") != "40001":
            raise LocalTargetError("Scrittura link con revisione obsoleta non rifiutata")
        unlink_revision = links.json().get("revision")
        unlinked = _rpc(http, base, key, "planning_unlink_activity_v1", {
            "p_link_id": active_link, "p_expected_revision": unlink_revision,
        }, allowed_token)
        if unlinked.status_code != 200:
            raise LocalTargetError("Annullamento link manuale non riuscito")

        # Rejection is append-only and idempotent across a double click. The
        # second identical request returns the same decision rather than adding one.
        current = _rpc(http, base, key, "planning_list_cycles_v1", {"p_limit": 100}, allowed_token)
        snapshot = current.json().get("revision") if current.status_code == 200 else None
        archive_revision = None
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            archive_revision = str(conn.execute("SELECT revision FROM coaching.intelligence_state WHERE singleton").fetchone()[0])
        decision_date = datetime.now(ZoneInfo("Europe/Rome")).date()
        decision_args = {
            "p_proposal_id": f"gch-coach-rules/0.1.0:abstain:insufficient-plan:{cycle_id}",
            "p_cycle_id": cycle_id, "p_expected_cycle_revision": "2", "p_session_id": None,
            "p_expected_session_revision": None, "p_expected_api_revision": snapshot,
            "p_archive_revision": archive_revision, "p_algorithm_version": "gch-coach-rules/0.1.0",
            "p_reference_date": decision_date.isoformat(),
            "p_valid_until": (decision_date + timedelta(days=7)).isoformat(),
            "p_decision": "rejected", "p_change": None,
        }
        def record_rejection() -> requests.Response:
            with requests.Session() as concurrent_http:
                concurrent_http.trust_env = False
                return _rpc(concurrent_http, base, key, "planning_record_coach_decision_v1", decision_args, allowed_token)

        with ThreadPoolExecutor(max_workers=2) as executor:
            concurrent_results = [future.result(timeout=30) for future in
                                  (executor.submit(record_rejection), executor.submit(record_rejection))]
        repeated = _rpc(http, base, key, "planning_record_coach_decision_v1", decision_args, allowed_token)
        replay_ok, replay_diagnostic = decision_replay_result(
            concurrent_results[0], concurrent_results[1], repeated
        )
        print(replay_diagnostic)
        if not replay_ok:
            samples = concurrent_results + [repeated]
            safe_failures = []
            for response in samples:
                body = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
                message = str(body.get("message", "")).lower() if isinstance(body, dict) else ""
                code = body.get("code") if isinstance(body, dict) else None
                code = code if isinstance(code, str) and re.fullmatch(r"[0-9A-Z]{5}", code) else "unknown"
                category = ("rls_policy" if "row-level security" in message else
                            "database_grant" if "permission denied" in message else
                            "allowlist" if "access denied" in message else
                            "stale_revision" if "revision" in message else "rpc_rejected")
                denied = re.search(r"permission denied for (schema|table|sequence|function) ([A-Za-z0-9_.]+)",message,re.I)
                object_name = f":{denied.group(1)}:{denied.group(2)}" if denied else ""
                safe_failures.append(f"{response.status_code}:{code}:{category}{object_name}")
            raise LocalTargetError("Decision RPC non ha superato la concorrenza (" + ",".join(safe_failures) + ")")
        decisions = _rpc(http, base, key, "planning_list_coach_decisions_v1", {
            "p_limit": 100, "p_after_id": None, "p_expected_revision": None,
        }, allowed_token)
        if decisions.status_code != 200 or not any(row.get("decision") == "rejected" for row in decisions.json().get("rows", [])):
            raise LocalTargetError("Storico decisioni coach non leggibile")

        # The ephemeral Auth credentials are handed only to the following job
        # steps through GitHub's private per-job environment file, never stdout.
        github_env = os.environ.get("GITHUB_ENV")
        if github_env:
            values = {
                "VITE_SUPABASE_URL": base,
                "VITE_SUPABASE_PUBLISHABLE_KEY": key,
                "GCH_E2E_ALLOWED_EMAIL": allowed_email,
                "GCH_E2E_ALLOWED_PASSWORD": allowed_password,
                "GCH_E2E_DENIED_EMAIL": denied_email,
                "GCH_E2E_DENIED_PASSWORD": denied_password,
            }
            if any("\n" in value or "\r" in value for value in values.values()):
                raise LocalTargetError("Credenziali sintetiche non valide per il runner")
            with open(github_env, "a", encoding="utf-8") as output:
                for name, value in values.items():
                    output.write(f"{name}={value}\n")
        credential_file = os.environ.get("GCH_E2E_CREDENTIAL_FILE")
        if credential_file:
            target = Path(credential_file)
            if target != Path("/runner-output/auth.json") or not target.parent.is_dir() or target.is_symlink():
                raise LocalTargetError("Percorso di consegna credenziali sintetiche non autorizzato")
            values = {"email": allowed_email, "password": allowed_password,
                      "denied_email": denied_email, "denied_password": denied_password}
            if any("\n" in value or "\r" in value for value in values.values()):
                raise LocalTargetError("Credenziali sintetiche non valide per il runner")
            fd = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as output:
                json.dump(values, output)
                output.write("\n")
            os.chmod(target, 0o600)
    print("Planning RPC E2E: install SQL, Auth allowlist, CRUD, revisione, cambio account e cleanup readiness superati.")


def main() -> None:
    try:
        run()
    except LocalTargetError as exc:
        sys.exit(f"Planning RPC E2E non superato: {exc}.")
    except Exception as exc:
        # Report only a safe failure class/code. Never echo exception text, URLs,
        # request bodies, tokens, or database connection parameters.
        sqlstate = getattr(exc, "sqlstate", None)
        status = getattr(exc, "status_code", None)
        category = type(exc).__name__
        suffix = f" sqlstate={sqlstate}" if isinstance(sqlstate, str) and re.fullmatch(r"[0-9A-Z]{5}", sqlstate) else ""
        suffix += f" http_status={status}" if isinstance(status, int) and 100 <= status <= 599 else ""
        if isinstance(exc, KeyError) and exc.args and isinstance(exc.args[0], str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,40}", exc.args[0]):
            suffix += f" field={exc.args[0]}"
        frames = traceback.extract_tb(exc.__traceback__)
        if frames:
            suffix += f" at={frames[-1].name}:{frames[-1].lineno}"
        sys.exit(f"Planning RPC E2E non superato; category={category}{suffix}; payload redacted.")


if __name__ == "__main__":
    main()

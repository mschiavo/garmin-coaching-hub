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
from tools.coach_writer_test_harness import persist_synthetic_activity
from garmin_coverage import attest as attest_coverage, record as record_coverage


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
    "supabase/migrations/0041_v46_coach_evidence.sql",
    "supabase/migrations/0042_v46_reconciliation_safety.sql",
    "supabase/migrations/0043_v46_recovery_decisions.sql",
    "supabase/migrations/0044_v46_race_goal_deadline.sql",
)


def _local_port(name: str, default: int) -> int:
    value = os.environ.get(name, str(default))
    if not re.fullmatch(r"[0-9]{1,5}", value):
        raise LocalTargetError("Porta locale E2E non valida")
    port = int(value)
    if not 1024 <= port <= 65535:
        raise LocalTargetError("Porta locale E2E fuori intervallo")
    return port


def _seed_verified_empty_days(conn, reference: date) -> None:
    """Two synthetic, activity-free days support the authenticated missed-session E2E."""
    days=(reference-timedelta(days=10),reference-timedelta(days=9))
    if any(conn.execute("SELECT 1 FROM coaching.garmin_activities WHERE activity_date=%s AND activity_id>0 LIMIT 1",(day,)).fetchone() for day in days):
        raise LocalTargetError("La fixture di copertura vuota coincide con attività sintetiche")
    for day in days:
        # Migration 0035 intentionally clears attestations when attempts change.
        # Use the same writer helpers and re-attest after recording the attempt.
        record_coverage(conn,day,"activities","success_empty",count=0)
        attest_coverage(conn,day,"activities","verified",0,0)


def _attest_verified_empty_days(conn, days: list[date]) -> None:
    """Record writer-style verified absence only after an exact empty-day query."""
    for day in days:
        if conn.execute("SELECT 1 FROM coaching.garmin_activities WHERE activity_date=%s AND activity_id>0 LIMIT 1",(day,)).fetchone():
            raise LocalTargetError("La fixture di assenza verificata coincide con attività Garmin")
        record_coverage(conn,day,"activities","success_empty",count=0)
        attest_coverage(conn,day,"activities","verified",0,0)


def _insert_ui_link_fixture_activity(conn, reference: date) -> str:
    """Give each authenticated browser run its own synthetic activity to link."""
    activity_id = str(9030000000000000 + secrets.randbelow(999999999999))
    conn.execute("""INSERT INTO coaching.garmin_activities
      (activity_id,activity_date,activity_type,raw_data,synced_at)
      VALUES (%s,%s,'running',%s::jsonb,pg_catalog.clock_timestamp())""",
      (activity_id,reference-timedelta(days=8),json.dumps({"summary":{"activityName":"Synthetic linked activity",
        "distance":3000,"duration":1800,"averageHR":140,"elevationGain":0}})))
    return activity_id


def _generate_synthetic_plan(config: dict, evidence: dict, today: date) -> dict:
    """Use the production TypeScript generator for the persisted RPC E2E plan."""
    module_url = (ROOT / "dashboard/src/analytics/planGenerator.ts").as_uri()
    program = (
        "import { generatePlan } from " + json.dumps(module_url) + ";\n"
        "let input=''; for await (const chunk of process.stdin) input += chunk;\n"
        "const value=JSON.parse(input);\n"
        "process.stdout.write(JSON.stringify(generatePlan(value.config,value.evidence,value.today)));\n"
    )
    result = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", program],
        cwd=ROOT, input=json.dumps({"config":config,"evidence":evidence,"today":today.isoformat()}),
        capture_output=True, text=True, encoding="utf-8", timeout=30, check=False,
    )
    if result.returncode != 0:
        raise LocalTargetError("Generatore TypeScript reale non disponibile nell'E2E Planning")
    try:
        generated = json.loads(result.stdout)
    except (TypeError, json.JSONDecodeError) as exc:
        raise LocalTargetError("Output del generatore TypeScript non valido") from exc
    if not isinstance(generated, dict) or generated.get("status") != "ready" or not generated.get("weeks"):
        raise LocalTargetError("Il generatore TypeScript non ha prodotto un piano sintetico approvabile")
    return generated


def _assess_synthetic_execution(coaching_input: dict) -> dict:
    """Run the production Coach assessment on rows read back after writer persistence."""
    module_url = (ROOT / "dashboard/src/analytics/coaching.ts").as_uri()
    program = (
        "import { assessTraining } from " + json.dumps(module_url) + ";\n"
        "let input=''; for await (const chunk of process.stdin) input += chunk;\n"
        "process.stdout.write(JSON.stringify(assessTraining(JSON.parse(input))));\n"
    )
    result = subprocess.run(
        ["node", "--experimental-strip-types", "--input-type=module", "-e", program],
        cwd=ROOT, input=json.dumps(coaching_input), capture_output=True, text=True, encoding="utf-8", timeout=30, check=False,
    )
    if result.returncode != 0:
        raise LocalTargetError("Valutazione Coach TypeScript reale non disponibile nell'E2E")
    try:
        assessment = json.loads(result.stdout)
    except (TypeError, json.JSONDecodeError) as exc:
        raise LocalTargetError("Output della valutazione Coach non valido") from exc
    if not isinstance(assessment, dict) or not isinstance(assessment.get("proposals"), list):
        raise LocalTargetError("La valutazione Coach non ha prodotto proposte strutturate")
    return assessment


def _supabase_cli_args(*args: str) -> list[str]:
    """Resolve the local CLI explicitly; Windows npm installs expose a .cmd shim."""
    configured = os.environ.get("SUPABASE_CLI")
    if not configured:
        return ["supabase", *args]
    path = Path(configured)
    if not path.is_absolute() or any(ch in configured for ch in "\r\n\0"):
        raise LocalTargetError("Percorso CLI Supabase non valido")
    if os.name == "nt" and path.suffix.lower() in (".cmd", ".bat"):
        # subprocess cannot execute a Windows batch shim directly with shell=False.
        # The executable and arguments are quoted by list2cmdline; no user-supplied
        # command text is accepted through this setting.
        return [os.environ.get("COMSPEC", "cmd.exe"), "/d", "/c",
                subprocess.list2cmdline([str(path), *args])]
    return [str(path), *args]


def _credentials() -> tuple[dict[str, str], str]:
    if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true":
        expected_id = os.environ.get("GCH_E2E_EXPECTED_SYSTEM_ID", "")
        project_id = os.environ.get("GCH_E2E_INTERNAL_PROJECT_ID", "gch-v41-planning-rpc-e2e")
        gateway_mode = os.environ.get("GCH_E2E_INTERNAL_GATEWAY") == "true"
        db_password = os.environ.get("GCH_E2E_DB_PASSWORD", "")
        rest_url = os.environ.get("GCH_E2E_REST_URL", "")
        auth_url = os.environ.get("GCH_E2E_AUTH_URL", "")
        anon_key = os.environ.get("GCH_E2E_ANON_KEY", "")
        if project_id not in ("gch-v41-planning-rpc-e2e", "gch-v46-coach-e2e", "gch-v46-coach-clean", "gch-v46-coach-final", "gch-v46-coach-final2", "gch-v46-coach-final3", "gch-v46-coach-final4", "gch-v46-coach-final5", "gch-v46-coach-final6", "gch-v46-coach-final7", "gch-v46-coach-final8", "gch-v46-coach-final9", "gch-v46-coach-final10", "gch-v46-coach-final11", "gch-v46-coach-final12", "gch-v46-coach-final13", "gch-v46-coach-final14", "gch-v46-coach-final15", "gch-v46-coach-final16", "gch-v46-coach-final17", "gch-v46-coach-final18", "gch-v46-coach-final19", "gch-v46-coach-final20", "gch-v46-coach-final21", "gch-v46-coach-final22", "gch-v46-coach-final23", "gch-v46-coach-final24", "gch-v46-coach-final25"):
            raise LocalTargetError("Project id Docker effimero non autorizzato")
        expected_rest = (f"http://127.0.0.1:{_local_port('GCH_E2E_LOCAL_API_PORT', 55451)}"
                         if gateway_mode else f"http://supabase_rest_{project_id}:3000")
        expected_auth = expected_rest if gateway_mode else f"http://supabase_auth_{project_id}:9999"
        if (not SYSTEM_ID_RE.fullmatch(expected_id) or int(expected_id) > 2**64-1
                or rest_url != expected_rest
                or auth_url != expected_auth
                or not db_password or not anon_key or "\n" in anon_key):
            raise LocalTargetError("Target Docker effimero non identificabile")
        options = ({"host":"127.0.0.1","port":_local_port("GCH_E2E_LOCAL_DB_PORT", 55452)} if gateway_mode
                   else {"host":f"supabase_db_{project_id}","port":5432})
        options.update({"dbname":"postgres","user":"postgres","password":db_password,"connect_timeout":10})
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
            if conn.execute("SELECT pg_catalog.to_regclass('planning_private.garmin_match_errors')").fetchone()[0] is None:
                conn.execute((ROOT / "supabase/migrations/0042_v46_reconciliation_safety.sql").read_text(encoding="utf-8"), prepare=False)
            if conn.execute("SELECT pg_catalog.to_regprocedure('planning_private.recovery_deviation_v1(date)')").fetchone()[0] is None:
                conn.execute((ROOT / "supabase/migrations/0043_v46_recovery_decisions.sql").read_text(encoding="utf-8"), prepare=False)
            reference = datetime.now(ZoneInfo("Europe/Rome")).date()
            counts = conn.execute("SELECT (SELECT count(*) FROM coaching.garmin_activities),"
                                  "(SELECT count(*) FROM coaching.garmin_daily_metrics),"
                                  "(SELECT count(*) FROM coaching.import_coverage)").fetchone()
            if counts == (0,0,0):
                conn.execute(fixture_sql(reference, False, database="postgres", system_id=expected_id,
                                         local_supabase=True), prepare=False)
                _seed_verified_empty_days(conn, reference)
            elif counts != (10,8,8):
                synthetic_matches=conn.execute("SELECT count(*) FROM coaching.garmin_activities WHERE activity_id BETWEEN 9020000000000000 AND 9020000000999999").fetchone()[0]
                synthetic_ui=conn.execute("SELECT count(*) FROM coaching.garmin_activities WHERE activity_id BETWEEN 9030000000000000 AND 9030999999999999").fetchone()[0]
                unexpected=conn.execute("""SELECT count(*) FROM coaching.garmin_activities WHERE NOT (
                  activity_id BETWEEN 9007199254740993 AND 9007199254741000 OR
                  activity_id IN (9010000000000001,9010000000000002,-1) OR
                  activity_id BETWEEN 9020000000000000 AND 9020000000999999 OR
                  activity_id BETWEEN 9030000000000000 AND 9030999999999999)""").fetchone()[0]
                if (counts[0] != 10+synthetic_matches+synthetic_ui or unexpected != 0
                        or not 8 <= counts[1] <= 1000 or not 8 <= counts[2] <= 1000
                        or synthetic_matches>1000 or synthetic_ui>1000):
                    raise LocalTargetError("Archivio effimero con inventario inatteso")
            ui_link_activity_id=_insert_ui_link_fixture_activity(conn, reference)
        os.environ["GCH_E2E_LINK_ACTIVITY_ID"]=ui_link_activity_id
        return {"API_URL":rest_url,"AUTH_URL":auth_url,"ANON_KEY":anon_key}, expected_id
    project_dir = Path(os.environ.get("GCH_SUPABASE_DIR", ""))
    expected_id = os.environ.get("GCH_E2E_EXPECTED_SYSTEM_ID", "")
    if (not project_dir.is_absolute()
            or project_dir != Path(os.environ.get("RUNNER_TEMP", "")) / "gch-v41-planning-rpc"
            or not (project_dir / "supabase" / "config.toml").is_file()
            or not SYSTEM_ID_RE.fullmatch(expected_id)
            or int(expected_id) > 2**64 - 1):
        raise LocalTargetError("Target effimero non identificabile")
    status = subprocess.run(_supabase_cli_args("status", "--output", "env"), cwd=project_dir,
                            capture_output=True, text=True, timeout=90, check=False)
    if status.returncode:
        raise LocalTargetError("Stack Supabase locale non disponibile")
    env = read_cli_env(status.stdout)
    api = urlsplit(env["API_URL"])
    dsn = urlsplit(env["DB_URL"])
    api_port = _local_port("GCH_E2E_API_PORT", 54331)
    db_port = _local_port("GCH_E2E_DB_PORT", 54332)
    expected_api_url = f"http://127.0.0.1:{api_port}"
    if (env["API_URL"] != expected_api_url
            or (api.scheme, api.hostname, api.port, api.path, api.query, api.fragment) !=
            ("http", "127.0.0.1", api_port, "", "", "")
            or dsn.scheme not in ("postgres", "postgresql")
            or dsn.hostname != "127.0.0.1" or dsn.port != db_port
            or dsn.path != "/postgres" or dsn.username != "postgres"
            or not dsn.password or dsn.query or dsn.fragment):
        raise LocalTargetError("Target locale fuori dai binding attesi")
    if not env["ANON_KEY"] or "\n" in env["ANON_KEY"]:
        raise LocalTargetError("Chiave locale publishable non disponibile")
    options = {
        "host": "127.0.0.1", "port": db_port, "dbname": "postgres",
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
        elif conn.execute("SELECT pg_catalog.to_regclass('planning_private.garmin_match_errors')").fetchone()[0] is None:
            conn.execute((ROOT / "supabase/migrations/0042_v46_reconciliation_safety.sql").read_text(encoding="utf-8"), prepare=False)
        if conn.execute("SELECT pg_catalog.to_regprocedure('planning_private.recovery_deviation_v1(date)')").fetchone()[0] is None:
            conn.execute((ROOT / "supabase/migrations/0043_v46_recovery_decisions.sql").read_text(encoding="utf-8"), prepare=False)
        goal_definition=conn.execute("SELECT pg_catalog.pg_get_functiondef('public.planning_approve_generated_plan_v1(uuid,bigint)'::regprocedure)").fetchone()[0]
        proposal_acl=conn.execute("SELECT has_function_privilege('anon','public.planning_approve_generated_plan_v1(uuid,bigint)','EXECUTE'),has_function_privilege('authenticated','public.planning_approve_generated_plan_v1(uuid,bigint)','EXECUTE'),has_function_privilege('service_role','public.planning_approve_generated_plan_v1(uuid,bigint)','EXECUTE')").fetchone()
        if ("proposal.config->'mainRace'->>'date'" not in goal_definition
                or proposal_acl[0] is not False or proposal_acl[1] is not True or proposal_acl[2] is not True):
            conn.execute((ROOT / "supabase/migrations/0044_v46_race_goal_deadline.sql").read_text(encoding="utf-8"), prepare=False)
            proposal_acl=conn.execute("SELECT has_function_privilege('anon','public.planning_approve_generated_plan_v1(uuid,bigint)','EXECUTE'),has_function_privilege('authenticated','public.planning_approve_generated_plan_v1(uuid,bigint)','EXECUTE'),has_function_privilege('service_role','public.planning_approve_generated_plan_v1(uuid,bigint)','EXECUTE')").fetchone()
        if proposal_acl!=(False,True,True):
            raise LocalTargetError("ACL RPC approvazione piano non conformi dopo migration 0044")
        reference = datetime.now(ZoneInfo("Europe/Rome")).date()
        counts = conn.execute("SELECT (SELECT count(*) FROM coaching.garmin_activities),"
                              "(SELECT count(*) FROM coaching.garmin_daily_metrics),"
                              "(SELECT count(*) FROM coaching.import_coverage)").fetchone()
        if counts == (0,0,0):
            conn.execute(fixture_sql(reference, False, database="postgres", system_id=expected_id,
                                     local_supabase=True), prepare=False)
            _seed_verified_empty_days(conn, reference)
        elif counts != (10,8,8):
            synthetic_matches=conn.execute("SELECT count(*) FROM coaching.garmin_activities WHERE activity_id BETWEEN 9020000000000000 AND 9020000000999999").fetchone()[0]
            synthetic_ui=conn.execute("SELECT count(*) FROM coaching.garmin_activities WHERE activity_id BETWEEN 9030000000000000 AND 9030999999999999").fetchone()[0]
            unexpected=conn.execute("""SELECT count(*) FROM coaching.garmin_activities WHERE NOT (
              activity_id BETWEEN 9007199254740993 AND 9007199254741000 OR
              activity_id IN (9010000000000001,9010000000000002,-1) OR
              activity_id BETWEEN 9020000000000000 AND 9020000000999999 OR
              activity_id BETWEEN 9030000000000000 AND 9030999999999999)""").fetchone()[0]
            if (counts[0] != 10+synthetic_matches+synthetic_ui or unexpected != 0
                    or not 8 <= counts[1] <= 1000 or not 8 <= counts[2] <= 1000
                    or synthetic_matches>1000 or synthetic_ui>1000):
                raise LocalTargetError("Archivio effimero con inventario inatteso")
        ui_link_activity_id=_insert_ui_link_fixture_activity(conn, reference)
    os.environ["GCH_E2E_LINK_ACTIVITY_ID"]=ui_link_activity_id
    return env, expected_id


def _post(session: requests.Session, base: str, key: str, path: str, payload: dict,
          token: str | None = None) -> requests.Response:
    headers = {"apikey": key, "Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    return session.post(base + path, headers=headers, json=payload, timeout=20,
                        allow_redirects=False)


def _login(session: requests.Session, base: str, key: str, email: str, password: str) -> str:
    internal = os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true"
    gateway = internal and os.environ.get("GCH_E2E_INTERNAL_GATEWAY") == "true"
    path = ("/auth/v1/token?grant_type=password" if gateway else "/token?grant_type=password") if internal else "/auth/v1/token?grant_type=password"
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
    internal = os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true"
    path = f"/rest/v1/rpc/{name}" if not internal or os.environ.get("GCH_E2E_INTERNAL_GATEWAY") == "true" else f"/rpc/{name}"
    return _post(session, base, key, path, payload, token)


def _rest_table_path(path: str) -> str:
    """Use Kong's REST prefix in gateway mode, PostgREST's root otherwise."""
    if not path.startswith("/") or path.startswith("//") or "\r" in path or "\n" in path:
        raise LocalTargetError("Percorso REST locale non valido")
    direct_internal = (os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true"
                       and os.environ.get("GCH_E2E_INTERNAL_GATEWAY") != "true")
    return ("" if direct_internal else "/rest/v1") + path


def run() -> None:
    env, system_id = _credentials()
    base, key = env["API_URL"], env["ANON_KEY"]
    auth_base = env.get("AUTH_URL", base)
    auth_path = lambda path: ("/auth/v1" + path if os.environ.get("GCH_E2E_INTERNAL_GATEWAY") == "true"
                              else path) if os.environ.get("GCH_E2E_INTERNAL_DOCKER") == "true" else "/auth/v1" + path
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
            db_options = ({"host":"127.0.0.1","port":_local_port("GCH_E2E_LOCAL_DB_PORT", 55452)}
                          if os.environ.get("GCH_E2E_INTERNAL_GATEWAY") == "true"
                          else {"host":f"supabase_db_{project_id}","port":5432})
            db_options.update({"dbname":"postgres","user":"postgres","password":os.environ["GCH_E2E_DB_PASSWORD"],"connect_timeout":10})
        else:
            dsn = urlsplit(env["DB_URL"])
            db_options = {"host":"127.0.0.1","port":_local_port("GCH_E2E_DB_PORT", DB_PORT_EXPECTED),"dbname":"postgres",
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
        first_monday = today_local - timedelta(days=today_local.weekday())
        week_end = first_monday + timedelta(days=6)
        plan_start=first_monday-timedelta(days=14)
        race_date=plan_start+timedelta(days=111)
        proposal_config = {"name":"Synthetic generated plan","goal":"half_marathon","startDate":plan_start.isoformat(),
          "mainRace":{"id":"synthetic-main","name":"Synthetic event","date":race_date.isoformat(),"distance":"half_marathon","priority":"primary","targetTimeSeconds":7200},
          "races":[],"timezone":"Europe/Rome","sessionsPerWeek":3,"availableDays":[2,4,7],"preferredDays":[2,4,7],
          "unavailableDays":[],"unavailablePeriods":[],"longRunDay":7,"maxSessionMinutes":None,"weeklyVolumeCapM":None,"restrictions":""}
        proposal_evidence = {"weeklyDistanceM":18000,"completeWeekCount":8,"source":"verified_archive",
          "recentLongestRunM":8000,"recentLongestRunDays":4,"recentLongestRunSource":"verified_archive",
          "recoveryCoverage":"complete","observedPerformance":None,"recentRunFrequencyPerWeek":3,
          "weeklyVolumeRangeM":{"min":15000,"max":21000},"continuity":"established",
          "qualityTemplate":None,"qualitySessionsInWindow":0,"qualityExposureCountInWindow":4,"recentLongRunVolumeShare":0.4}
        proposal_plan=_generate_synthetic_plan(proposal_config,proposal_evidence,first_monday)
        proposal_key=proposal_plan.get("proposalKey")
        if not isinstance(proposal_key,str) or not proposal_key.startswith("gch-plan/0.3.0:"):
            raise LocalTargetError("Il generatore TypeScript non ha prodotto una chiave proposta valida")
        proposal_args={"p_proposal_key":proposal_key,"p_expected_api_revision":proposal_revision,
                       "p_config":proposal_config,"p_evidence":proposal_evidence,"p_plan":proposal_plan}
        invalid_plan=json.loads(json.dumps(proposal_plan))
        invalid_key=f"gch-plan/0.3.0:{secrets.token_hex(12)}"
        invalid_plan["proposalKey"]=invalid_key
        quality_workout=next((workout for week in invalid_plan["weeks"] for workout in week["workouts"] if workout.get("type")=="quality"),None)
        if not isinstance(quality_workout,dict) or not quality_workout.get("structuredBlocks"):
            raise LocalTargetError("Il generatore non ha prodotto la qualità strutturata prevista dal fixture E2E")
        quality_workout["structuredBlocks"][0].pop("durationS")
        invalid_saved=_rpc(http,base,key,"planning_save_generated_plan_v1",{
            **proposal_args,"p_proposal_key":invalid_key,"p_plan":invalid_plan},allowed_token)
        invalid_saved_body=invalid_saved.json() if invalid_saved.headers.get("content-type","").startswith("application/json") else {}
        invalid_proposal_id=invalid_saved_body.get("proposal_id") if invalid_saved.status_code==200 else None
        if not isinstance(invalid_proposal_id,str):
            raise LocalTargetError("Proposta sintetica malformata non persistita per il controllo di approvazione")
        invalid_structure=_rpc(http,base,key,"planning_approve_generated_plan_v1",{
            "p_proposal_id":invalid_proposal_id,"p_expected_revision":"1"},allowed_token)
        invalid_body=invalid_structure.json() if invalid_structure.headers.get("content-type","").startswith("application/json") else {}
        if invalid_structure.status_code!=400 or invalid_body.get("code")!="22023":
            invalid_code=invalid_body.get("code") if isinstance(invalid_body,dict) else None
            raise LocalTargetError(f"RPC non ha rifiutato il blocco workout incompleto (http={invalid_structure.status_code}, sqlstate={invalid_code if isinstance(invalid_code,str) else 'missing'})")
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
        generated_sessions=generated_cycle.json().get("sessions",[]) if generated_cycle.status_code==200 else []
        if generated_cycle.status_code!=200 or len(generated_cycle.json().get("weeks",[]))!=17 or len(generated_sessions)<40:
            raise LocalTargetError("Ciclo periodizzato o sedute generate non persistiti")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            generated_goal=conn.execute("SELECT scope,metric,target::numeric,unit,direction,event_name,end_date FROM planning_private.training_goals WHERE cycle_id=%s",(generated_cycle_id,)).fetchone()
            recovery_week=conn.execute("SELECT w.title,w.target_sessions,COUNT(*) FILTER(WHERE s.session_type<>'rest'),COUNT(*) FILTER(WHERE s.session_type='rest') FROM planning_private.plan_weeks w JOIN planning_private.planned_sessions s ON s.week_id=w.id AND s.cycle_id=w.cycle_id WHERE w.cycle_id=%s GROUP BY w.id,w.ordinal,w.title,w.target_sessions ORDER BY w.ordinal DESC LIMIT 1",(generated_cycle_id,)).fetchone()
            persisted_spec=conn.execute("SELECT workout_spec->>'version',jsonb_array_length(workout_spec->'blocks') FROM planning_private.planned_sessions WHERE cycle_id=%s AND session_type='quality'",(generated_cycle_id,)).fetchone()
        if generated_goal is None or generated_goal[:2]!=("race","race_time") or generated_goal[3:5]!=("s","lower_is_better") or generated_goal[5]!="Synthetic event" or float(generated_goal[2])!=7200 or generated_goal[6]!=race_date:
            raise LocalTargetError("Obiettivo strutturato non persistito con ciclo approvato")
        if recovery_week is None or recovery_week[0]!="Recupero post-gara · rivalutazione atleta" or recovery_week[1:3]!=(0,0) or recovery_week[3]!=7:
            raise LocalTargetError("Settimana di recupero post-gara non persistita senza corse")
        if persisted_spec != ("gch-workout-spec/1",5): raise LocalTargetError("Struttura workout non persistita nel Planning")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            softened=conn.execute("""UPDATE planning_private.planned_sessions
              SET session_type='easy',title=title||' · versione facile proposta'
              WHERE id=(SELECT id FROM planning_private.planned_sessions
                WHERE cycle_id=%s AND session_type='quality' ORDER BY session_date DESC,ordinal DESC LIMIT 1)
              RETURNING workout_spec,description""",(generated_cycle_id,)).fetchone()
        if softened is None or softened[0] is not None or "blocchi di qualità sono stati rimossi" not in softened[1]:
            raise LocalTargetError("La revisione quality→easy non ha rimosso la struttura di qualità persistita")
        # Writer-trigger matching only considers recent running rows with
        # distance/duration evidence. Strong unique matches link automatically;
        # multi-candidate rows remain explicit athlete decisions.
        easy_session=next((row for row in generated_sessions if row.get("session_type")=="easy" and row.get("session_date")== (first_monday+timedelta(days=1)).isoformat()),None)
        if not isinstance(easy_session,dict): raise LocalTargetError("Seduta sintetica per matching non trovata")
        # Keep matcher inputs off the previous-day archive fixture used by the
        # authenticated Planning/Coach browser flow; today is inside both the
        # writer's allowed import interval and the synthetic cycle.
        ambiguous_date=(first_monday-timedelta(days=1)).isoformat()
        auto_date=first_monday.isoformat()
        exact_match_session=_rpc(http,base,key,"planning_create_session_v1",{
          "p_session_date":auto_date,"p_sport":"running","p_session_type":"easy","p_title":"Synthetic exact writer match",
          "p_cycle_id":generated_cycle_id,"p_week_start":first_monday.isoformat(),"p_ordinal":6,
          "p_target_distance_m":3000,"p_target_duration_s":1800},allowed_token)
        if exact_match_session.status_code!=200: raise LocalTargetError("Seduta sintetica con durata verificabile non creata")
        second_exact_match_session=_rpc(http,base,key,"planning_create_session_v1",{
          "p_session_date":auto_date,"p_sport":"running","p_session_type":"long","p_title":"Synthetic second exact writer match",
          "p_cycle_id":generated_cycle_id,"p_week_start":first_monday.isoformat(),"p_ordinal":7,
          "p_target_distance_m":5000,"p_target_duration_s":3000},allowed_token)
        if second_exact_match_session.status_code!=200: raise LocalTargetError("Seconda seduta sintetica per analisi Coach non creata")
        match_id_base=9020000000000000+secrets.randbelow(999999)
        for ordinal,target in ((2,4000),(3,4200)):
            created_match_session=_rpc(http,base,key,"planning_create_session_v1",{
              "p_session_date":ambiguous_date,"p_sport":"running","p_session_type":"easy","p_title":f"Synthetic match candidate {ordinal}",
              "p_cycle_id":generated_cycle_id,"p_week_start":(first_monday-timedelta(days=7)).isoformat(),"p_ordinal":ordinal,"p_target_distance_m":target},allowed_token)
            if created_match_session.status_code!=200: raise LocalTargetError("Seduta candidata sintetica non creata")
        def insert_synthetic_activity(activity_id:int, day:date, summary:dict, timezone_name:str|None="Europe/Rome") -> None:
            if isinstance(day, str):
                day = date.fromisoformat(day)
            with psycopg.connect(make_conninfo(**db_options)) as conn:
                outcomes=persist_synthetic_activity(conn,activity_id,day,summary,timezone_name,today_local)
                if not isinstance(outcomes,dict) or day not in outcomes:
                    raise LocalTargetError("Il writer Garmin non ha restituito l'esito del giorno sintetico")
        auto_activity_id=match_id_base+1; ambiguous_activity_id=match_id_base+2; generated_plan_activity_id=match_id_base+8
        second_auto_activity_id=match_id_base+9
        no_distance_activity_id=match_id_base+3; historical_activity_id=match_id_base+4
        no_timezone_activity_id=match_id_base+5; wrong_timezone_activity_id=match_id_base+6
        failed_reconcile_activity_id=match_id_base+7
        insert_synthetic_activity(auto_activity_id,first_monday,{"distance":3000,"duration":1800,"trainingEffectLabel":"VO2MAX"})
        insert_synthetic_activity(auto_activity_id,first_monday,{"distance":3000,"duration":1800,"trainingEffectLabel":"VO2MAX"})
        insert_synthetic_activity(second_auto_activity_id,first_monday,{"distance":5000,"duration":3000,"trainingEffectLabel":"TEMPO"})
        insert_synthetic_activity(generated_plan_activity_id,first_monday+timedelta(days=1),{"distance":int(float(easy_session["target_distance_m"])),"duration":1800})
        insert_synthetic_activity(ambiguous_activity_id,date.fromisoformat(ambiguous_date),{"distance":4100,"duration":2400})
        insert_synthetic_activity(no_distance_activity_id,date.fromisoformat(ambiguous_date),{"duration":2400})
        insert_synthetic_activity(historical_activity_id,first_monday-timedelta(days=30),{"distance":int(float(easy_session["target_distance_m"])),"duration":int(float(easy_session["target_duration_s"] or 1800))})
        current_weekday=today_local.weekday()+1
        for ordinal,title in ((4,"Missing timezone candidate"),(5,"Mismatched timezone candidate")):
            created=_rpc(http,base,key,"planning_create_session_v1",{
              "p_session_date":(first_monday+timedelta(days=current_weekday-1)).isoformat(),"p_sport":"running","p_session_type":"easy","p_title":title,
              "p_cycle_id":generated_cycle_id,"p_week_start":first_monday.isoformat(),"p_ordinal":ordinal,"p_target_distance_m":3000,"p_target_duration_s":1800},allowed_token)
            if created.status_code!=200: raise LocalTargetError("Seduta sintetica di controllo timezone non creata")
        match_review_date=first_monday+timedelta(days=current_weekday-1)
        insert_synthetic_activity(no_timezone_activity_id,match_review_date,{"distance":3000,"duration":1800},None)
        insert_synthetic_activity(wrong_timezone_activity_id,match_review_date,{"distance":3000,"duration":1800},"UTC")
        # Inject a failure inside reconciliation, after the production writer
        # has begun its normal UPSERT. The trigger must preserve the Garmin row
        # and record only the SQLSTATE, never raw payload or credentials.
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            conn.execute(f"""
              CREATE FUNCTION planning_private.e2e_fail_match_suggestion() RETURNS trigger
              LANGUAGE plpgsql SET search_path='' AS $$ BEGIN
                IF NEW.activity_id={failed_reconcile_activity_id} THEN RAISE EXCEPTION 'synthetic matcher fault' USING ERRCODE='XX001'; END IF;
                RETURN NEW;
              END $$
            """)
            conn.execute("CREATE TRIGGER e2e_fail_match_suggestion BEFORE INSERT ON planning_private.activity_match_suggestions FOR EACH ROW EXECUTE FUNCTION planning_private.e2e_fail_match_suggestion()")
        insert_synthetic_activity(failed_reconcile_activity_id,date.fromisoformat(ambiguous_date),{"distance":4100,"duration":2400})
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            retained=conn.execute("SELECT count(*)::int FROM coaching.garmin_activities WHERE activity_id=%s",(failed_reconcile_activity_id,)).fetchone()[0]
            failure=conn.execute("SELECT sqlstate FROM planning_private.garmin_match_errors WHERE activity_id=%s",(failed_reconcile_activity_id,)).fetchone()
            conn.execute("DROP TRIGGER e2e_fail_match_suggestion ON planning_private.activity_match_suggestions")
            conn.execute("DROP FUNCTION planning_private.e2e_fail_match_suggestion()")
        if retained!=1 or failure!=('XX001',): raise LocalTargetError("Un errore di riconciliazione ha perso l'attività o non è stato registrato in modo sanitizzato")
        print("category=garmin_match writer_failure_containment=row_retained=passed sqlstate_log=passed")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            automatic=conn.execute("SELECT count(*)::int,min(link_source),min(verification_state) FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(auto_activity_id,)).fetchone()
            duplicate_count=conn.execute("SELECT count(*)::int FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(auto_activity_id,)).fetchone()[0]
            second_automatic=conn.execute("SELECT count(*)::int,min(link_source),min(verification_state) FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(second_auto_activity_id,)).fetchone()
            second_duplicate_count=conn.execute("SELECT count(*)::int FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(second_auto_activity_id,)).fetchone()[0]
            generated_suggestion_count=conn.execute("SELECT count(*)::int FROM planning_private.activity_match_suggestions WHERE activity_id=%s AND status='pending'",(generated_plan_activity_id,)).fetchone()[0]
            false_positive_count=conn.execute("SELECT count(*)::int FROM planning_private.session_activity_links WHERE activity_id IN (%s,%s,%s,%s) AND unlinked_at IS NULL",(no_distance_activity_id,historical_activity_id,no_timezone_activity_id,wrong_timezone_activity_id)).fetchone()[0]
            suggestion_count=conn.execute("SELECT count(*)::int FROM planning_private.activity_match_suggestions WHERE activity_id=%s AND status='pending'",(ambiguous_activity_id,)).fetchone()[0]
            timezone_suggestions=conn.execute("SELECT count(*)::int FROM planning_private.activity_match_suggestions WHERE activity_id IN (%s,%s) AND status='pending'",(no_timezone_activity_id,wrong_timezone_activity_id)).fetchone()[0]
        if automatic!=(1,"garmin_match","verified") or duplicate_count!=1 or second_automatic!=(1,"garmin_match","verified") or second_duplicate_count!=1 or false_positive_count!=0 or suggestion_count!=2 or timezone_suggestions!=4 or generated_suggestion_count!=1:
            raise LocalTargetError(f"Matching synth non conforme (auto={automatic[0]}:{automatic[1]}:{automatic[2]}, auto_second={second_automatic[0]}:{second_automatic[1]}:{second_automatic[2]}, generated_review={generated_suggestion_count}, duplicate={duplicate_count}/{second_duplicate_count}, ambiguous={suggestion_count}, timezone_review={timezone_suggestions}, false_positive={false_positive_count})")
        suggested=_rpc(http,base,key,"planning_list_activity_match_suggestions_v1",{"p_limit":50,"p_expected_revision":None},allowed_token)
        generated_rows=[row for row in suggested.json().get("rows",[]) if row.get("activity_id")==str(generated_plan_activity_id)] if suggested.status_code==200 else []
        if len(generated_rows)!=1 or generated_rows[0].get("session_id")!=easy_session.get("id"):
            raise LocalTargetError("Il writer non ha prodotto un suggerimento univoco collegato alla seduta generata")
        generated_confirmation=_rpc(http,base,key,"planning_resolve_activity_match_v1",{
          "p_suggestion_id":generated_rows[0]["id"],"p_decision":"accepted","p_expected_revision":suggested.json().get("revision")},allowed_token)
        generated_confirmation_replay=_rpc(http,base,key,"planning_resolve_activity_match_v1",{
          "p_suggestion_id":generated_rows[0]["id"],"p_decision":"accepted","p_expected_revision":suggested.json().get("revision")},allowed_token)
        if generated_confirmation.status_code!=200 or generated_confirmation.json().get("status")!="accepted" or generated_confirmation_replay.status_code!=200 or generated_confirmation_replay.json().get("idempotent") is not True:
            raise LocalTargetError("Conferma/ replay del matching dal piano generato non riusciti")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            generated_link=conn.execute("SELECT count(*)::int,min(link_source) FROM planning_private.session_activity_links WHERE activity_id=%s AND unlinked_at IS NULL",(generated_plan_activity_id,)).fetchone()
        if generated_link!=(1,"manual"):
            raise LocalTargetError("Collegamento del writer alla seduta generata non persistito")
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

        # Complete writer -> reconciliation -> production Coach assessment ->
        # authenticated approval using the persisted Garmin rows, not parallel
        # hand-built execution data. The existing decision RPC also requires
        # verified missed-session evidence, seeded only after checking empty days.
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            empty_dates=[row[0] for row in conn.execute("""SELECT d::date FROM generate_series(%s::date-14,%s::date-1,'1 day') d
              WHERE NOT EXISTS(SELECT 1 FROM coaching.garmin_activities a WHERE a.activity_date=d::date AND a.activity_id>0)
              ORDER BY d DESC LIMIT 2""",(today_local,today_local)).fetchall()]
        if len(empty_dates)!=2: raise LocalTargetError("Giornate sintetiche vuote non disponibili per il gate decisionale")
        for ordinal,empty_day in enumerate(empty_dates,8):
            created=_rpc(http,base,key,"planning_create_session_v1",{
              "p_session_date":empty_day.isoformat(),"p_sport":"running","p_session_type":"easy",
              "p_title":f"Synthetic verified empty {ordinal}","p_cycle_id":generated_cycle_id,
              "p_week_start":(empty_day-timedelta(days=empty_day.weekday())).isoformat(),"p_ordinal":ordinal,
              "p_target_distance_m":2000},allowed_token)
            if created.status_code!=200: raise LocalTargetError("Seduta sintetica di evidenza verificata non creata")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            _attest_verified_empty_days(conn,empty_dates)
            linked_rows=conn.execute("""SELECT s.id::text,s.session_date::text,s.title,s.session_type,
                s.target_distance_m,s.target_duration_s,s.status,a.activity_id::text,a.activity_date::text,
                a.activity_type,a.raw_data #>> '{summary,distance}',a.raw_data #>> '{summary,duration}',
                upper(a.raw_data #>> '{summary,trainingEffectLabel}')
              FROM planning_private.session_activity_links l
              JOIN planning_private.planned_sessions s ON s.id=l.session_id
              JOIN coaching.garmin_activities a ON a.activity_id=l.activity_id
              WHERE l.activity_id IN (%s,%s) AND l.link_source='garmin_match' AND l.verification_state='verified'
                AND l.unlinked_at IS NULL ORDER BY a.activity_id""",(auto_activity_id,second_auto_activity_id)).fetchall()
            future_target=conn.execute("""SELECT id::text,session_date FROM planning_private.planned_sessions
              WHERE cycle_id=%s AND session_date>%s AND session_date<=%s AND session_type='quality' AND status='planned'
              ORDER BY session_date,ordinal LIMIT 1""",(generated_cycle_id,today_local,today_local+timedelta(days=7))).fetchone()
            cycle_dates=conn.execute("SELECT start_date::text,end_date::text FROM planning_private.plan_cycles WHERE id=%s",(generated_cycle_id,)).fetchone()
        if len(linked_rows)!=2 or future_target is None or cycle_dates is None:
            raise LocalTargetError("Attività autocollegate o seduta qualità futura non disponibili per l'analisi")
        execution_session_ids=[row[0] for row in linked_rows]
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            future_row=conn.execute("""SELECT id::text,session_date::text,title,session_type,
                target_distance_m,target_duration_s,status FROM planning_private.planned_sessions WHERE id=%s""",(future_target[0],)).fetchone()
        if future_row is None: raise LocalTargetError("Seduta target della proposta di adattamento non trovata")
        assessment_workouts=[]
        for row in linked_rows:
            assessment_workouts.append({"id":row[0],"date":row[1],"title":row[2],"kind":row[3],
              "distanceM":int(row[4]) if row[4] is not None else None,
              "durationMinutes":int(row[5]/60) if row[5] is not None else None,
              "intensity":"easy" if row[3]=="easy" else "unspecified","status":row[6]})
        assessment_workouts.append({"id":future_row[0],"date":future_row[1],"title":future_row[2],"kind":future_row[3],
          "distanceM":int(future_row[4]) if future_row[4] is not None else None,
          "durationMinutes":int(future_row[5]/60) if future_row[5] is not None else None,
          "intensity":"hard","status":future_row[6]})
        assessment_activities=[]
        for row in linked_rows:
            assessment_activities.append({"id":row[7],"date":row[8],"type":row[9],"name":None,
              "distance_m":float(row[10]),"duration_s":float(row[11]),"average_hr":None,
              "training_effect_label":row[12],"plannedWorkoutId":row[0],"provenance":"synthetic Garmin writer"})
        assessment=_assess_synthetic_execution({"goal":None,"cycle":{"id":generated_cycle_id,"start":cycle_dates[0],"end":cycle_dates[1],"provenance":"synthetic approved plan"},
          "workouts":assessment_workouts,"activities":assessment_activities,"daily":[],"coverage":[],"recoveryCoverage":[],
          "referenceDate":today_local.isoformat()})
        execution_reviews=assessment.get("executionReviews",[])
        execution_proposal=next((item for item in assessment["proposals"] if item.get("decision")=="modify" and item.get("change")),None)
        if len(execution_reviews)!=2 or sum(item.get("reason_codes",[]).count("REPEATED_GARMIN_CLASSIFICATION_DIFFERENCE") for item in assessment["proposals"])<1 or execution_proposal is None or execution_proposal["change"]["before"]["id"]!=future_target[0]:
            raise LocalTargetError("Coach non ha derivato l'adattamento dalle due attività Garmin collegate")
        expected_execution_id=f"gch-coach-rules/0.1.0:modify:{future_target[0]}:{future_target[1].isoformat()}"
        execution_before=execution_proposal["change"]["before"]
        if (execution_proposal.get("id")!=expected_execution_id or execution_before.get("date")!=future_target[1].isoformat()
                or execution_proposal["change"]["after"].get("title")!=execution_before.get("title","")+" · versione facile proposta"
                or len(execution_proposal["change"]["after"].get("title",""))>160):
            raise LocalTargetError("Proposta Coach sintetica non corrisponde al contratto della RPC decisionale")
        cycle_before=_rpc(http,base,key,"planning_get_cycle_v1",{"p_id":generated_cycle_id},allowed_token)
        api_before=_rpc(http,base,key,"planning_list_cycles_v1",{"p_limit":100},allowed_token)
        if cycle_before.status_code!=200 or api_before.status_code!=200:
            raise LocalTargetError("Snapshot obiettivo per l'approvazione dell'adattamento non disponibile")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            archive_before=conn.execute("SELECT revision::text FROM coaching.intelligence_state WHERE singleton").fetchone()[0]
        execution_change=execution_proposal["change"]["after"]
        execution_args={"p_proposal_id":execution_proposal["id"],"p_cycle_id":generated_cycle_id,
          "p_expected_cycle_revision":cycle_before.json().get("cycle",{}).get("revision"),
          "p_session_id":future_target[0],"p_expected_session_revision":next(row.get("revision") for row in cycle_before.json()["sessions"] if row.get("id")==future_target[0]),
          "p_expected_api_revision":api_before.json().get("revision"),"p_archive_revision":archive_before,
          "p_algorithm_version":"gch-coach-rules/0.1.0","p_reference_date":today_local.isoformat(),
          "p_valid_until":execution_proposal["validUntil"],"p_decision":"approved",
          "p_change":{"session_type":"easy","title":execution_change["title"]}}
        execution_approval=_rpc(http,base,key,"planning_record_coach_decision_v1",execution_args,allowed_token)
        execution_replay=_rpc(http,base,key,"planning_record_coach_decision_v1",execution_args,allowed_token)
        if execution_approval.status_code!=200 or execution_approval.json().get("applied") is not True or execution_approval.json().get("idempotent") is not False or execution_replay.status_code!=200 or execution_replay.json().get("idempotent") is not True:
            body=execution_approval.json() if execution_approval.headers.get("content-type","").startswith("application/json") else {}
            code=body.get("code") if isinstance(body,dict) else None
            safe_code=code if isinstance(code,str) and re.fullmatch(r"[0-9A-Z]{5}",code) else "unknown"
            message=body.get("message","") if isinstance(body,dict) else ""
            category=("stale_snapshot" if "revision conflict" in str(message).lower() else
                      "insufficient_evidence" if "evidence is no longer sufficient" in str(message).lower() else
                      "not_applicable" if "no longer applicable" in str(message).lower() else
                      "invalid_decision" if "invalid coach" in str(message).lower() else "unclassified")
            raise LocalTargetError(f"Approvazione Auth/PostgREST dell'adattamento derivato dall'esecuzione non riuscita (http={execution_approval.status_code}, sqlstate={safe_code}, category={category})")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            execution_persisted=conn.execute("SELECT session_type,title,revision FROM planning_private.planned_sessions WHERE id=%s",(future_target[0],)).fetchone()
            execution_audit=conn.execute("SELECT count(*)::int FROM planning_private.coach_decisions WHERE proposal_id=%s AND decision='approved'",(execution_proposal["id"],)).fetchone()[0]
        if execution_persisted!=('easy',execution_change["title"],2) or execution_audit!=1:
            raise LocalTargetError("Adattamento derivato dalle attività non persistito o audit duplicato")
        print("category=writer_to_coach_adaptation production_import_path=passed automatic_link=2 execution_review=2 proposal=derived_from_repeated_labels auth_approval=passed planning_update=passed audit=passed replay=passed")
        print("category=garmin_match persistence=production_writer_import_activities auth_network=stubbed deterministic_plan_activity=unique_review_confirmed exact_explicit_session=automatic verified unique_auto_candidates=passed ambiguous_review=passed confirmation_replay=passed historical_guard=passed")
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
        reject_key=f"gch-plan/0.3.0:{secrets.token_hex(12)}"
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
        successor_key=f"gch-plan/0.3.0:{secrets.token_hex(12)}"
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

        # Exercise the production decision RPC's narrow quality-to-easy path
        # on the approved generated cycle, using its past planned runs and
        # verified-empty synthetic activity coverage.
        adaptation_cycle_id=successor_cycle
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            miss_dates=[row[0] for row in conn.execute("""SELECT s.session_date FROM planning_private.planned_sessions s
              WHERE s.cycle_id=%s AND s.session_date<%s AND s.session_type IN ('easy','long')
                AND NOT EXISTS (SELECT 1 FROM coaching.garmin_activities a WHERE a.activity_date=s.session_date AND a.activity_id>0)
              ORDER BY s.session_date DESC,s.ordinal DESC LIMIT 2""",(adaptation_cycle_id,today_local)).fetchall()]
        if len(miss_dates)!=2: raise LocalTargetError("Due giornate sintetiche libere per attestare l'assenza non disponibili")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            for miss_date in miss_dates:
                existing_activities=conn.execute("SELECT count(*)::int FROM coaching.garmin_activities WHERE activity_date=%s AND activity_id>0",(miss_date,)).fetchone()[0]
                if existing_activities!=0: raise LocalTargetError("La fixture di adattamento non è vuota nei giorni scelti")
                conn.execute("""INSERT INTO coaching.import_coverage
                  (day,source,attempt_state,attempted_at,evidence,succeeded_at,item_count,quality,error_code,reconciliation,observed_count,missing_count)
                  VALUES (%s,'activities','success_empty',pg_catalog.clock_timestamp(),'success_empty',pg_catalog.clock_timestamp(),0,'source_empty',NULL,'verified',0,0)
                  ON CONFLICT(day,source) DO UPDATE SET attempt_state='success_empty',attempted_at=EXCLUDED.attempted_at,
                    evidence='success_empty',succeeded_at=EXCLUDED.succeeded_at,item_count=0,quality='source_empty',error_code=NULL,
                    reconciliation='verified',observed_count=0,missing_count=0""",(miss_date,))
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            future_quality=conn.execute("""SELECT id::text,session_date FROM planning_private.planned_sessions
              WHERE cycle_id=%s AND session_date>%s AND session_type='quality' AND status='planned'
              ORDER BY session_date,ordinal LIMIT 1""",(adaptation_cycle_id,today_local)).fetchone()
        quality_session_id=future_quality[0] if future_quality else None
        future_quality_date=future_quality[1] if future_quality else None
        cycle_snapshot=_rpc(http,base,key,"planning_get_cycle_v1",{"p_id":adaptation_cycle_id},allowed_token)
        api_snapshot=_rpc(http,base,key,"planning_list_cycles_v1",{"p_limit":100},allowed_token)
        if not isinstance(quality_session_id,str) or cycle_snapshot.status_code!=200 or api_snapshot.status_code!=200:
            raise LocalTargetError("Snapshot del ciclo sintetico di adattamento non disponibile")
        quality_row=next((row for row in cycle_snapshot.json().get("sessions",[]) if row.get("id")==quality_session_id),None)
        session_revision=quality_row.get("revision") if isinstance(quality_row,dict) else None
        snapshot_revision=api_snapshot.json().get("revision")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            archive_revision=conn.execute("SELECT revision::text FROM coaching.intelligence_state WHERE singleton").fetchone()[0]
        change_title=f"{quality_row.get('title')} · versione facile proposta"
        adaptation_args={"p_proposal_id":f"gch-coach-rules/0.1.0:modify:{quality_session_id}:{future_quality_date.isoformat()}",
          "p_cycle_id":adaptation_cycle_id,"p_expected_cycle_revision":cycle_snapshot.json().get("cycle",{}).get("revision"),
          "p_session_id":quality_session_id,"p_expected_session_revision":session_revision,
          "p_expected_api_revision":snapshot_revision,"p_archive_revision":archive_revision,
          "p_algorithm_version":"gch-coach-rules/0.1.0","p_reference_date":today_local.isoformat(),
          "p_valid_until":(today_local+timedelta(days=7)).isoformat(),"p_decision":"approved",
          "p_change":{"session_type":"easy","title":change_title}}
        adaptation=_rpc(http,base,key,"planning_record_coach_decision_v1",adaptation_args,allowed_token)
        adaptation_replay=_rpc(http,base,key,"planning_record_coach_decision_v1",adaptation_args,allowed_token)
        if adaptation.status_code!=200 or adaptation.json().get("applied") is not True or adaptation.json().get("idempotent") is not False or adaptation.json().get("session",{}).get("session_type")!="easy":
            adaptation_body=adaptation.json() if adaptation.headers.get("content-type","").startswith("application/json") else {}
            adaptation_code=adaptation_body.get("code") if isinstance(adaptation_body,dict) else None
            adaptation_message=adaptation_body.get("message") if isinstance(adaptation_body,dict) else None
            safe_message=adaptation_message if isinstance(adaptation_message,str) and len(adaptation_message)<=120 else "unavailable"
            raise LocalTargetError(f"Approvazione sintetica dell'adattamento non riuscita (http={adaptation.status_code}, sqlstate={adaptation_code if isinstance(adaptation_code,str) else 'missing'}, message={safe_message})")
        if adaptation_replay.status_code!=200 or adaptation_replay.json().get("applied") is not True or adaptation_replay.json().get("idempotent") is not True:
            raise LocalTargetError("Replay dell'adattamento non idempotente")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            persisted_adaptation=conn.execute("SELECT session_type,title,revision FROM planning_private.planned_sessions WHERE id=%s",(quality_session_id,)).fetchone()
            audit_count=conn.execute("SELECT count(*)::int FROM planning_private.coach_decisions WHERE proposal_id=%s AND decision='approved'",(adaptation_args["p_proposal_id"],)).fetchone()[0]
        if persisted_adaptation!=('easy',change_title,2) or audit_count!=1:
            raise LocalTargetError("Adattamento non persistito atomicamente o cronologia duplicata")
        print("category=coach_adaptation auth_rpc=passed approval=passed planning_update=passed audit=passed replay=passed")

        # Exercise the new server-side persistent Recovery rule with synthetic
        # metrics only. The baseline has 28 complete, varied days; three of the
        # last five days contain multiple outlying signals. No clinical score is
        # produced, and the decision still requires an authenticated approval.
        metric_sources=("sleep","hrv","body_battery","stress","daily_summary")
        recovery_rows=[]
        for offset in range(33,0,-1):
            metric_day=today_local-timedelta(days=offset)
            index=33-offset
            adverse=offset in (5,3,1)
            recovery_rows.append((metric_day,
              json.dumps({"hrvSummary":{"lastNightAvg":30 if adverse else 50+(index%6)}}),
              json.dumps({"sleepTimeSeconds":14400 if adverse else (7+(index%5)/10)*3600}),
              json.dumps([{"charged":20 if adverse else 70+(index%6)}]),
              json.dumps([{"values":{"overallStressLevel":80 if adverse else 18+(index%7)}}]),
              json.dumps({"data":[{"heartRate":{"restingValue":80 if adverse else 52+(index%6)}}]})))
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            for row in recovery_rows:
                conn.execute("""INSERT INTO coaching.garmin_daily_metrics
                    (metric_date,hrv_data,sleep_data,body_battery_data,stress_data,daily_summary)
                    VALUES (%s,%s::jsonb,%s::jsonb,%s::jsonb,%s::jsonb,%s::jsonb)
                    ON CONFLICT(metric_date) DO UPDATE SET hrv_data=EXCLUDED.hrv_data,
                      sleep_data=EXCLUDED.sleep_data,body_battery_data=EXCLUDED.body_battery_data,
                      stress_data=EXCLUDED.stress_data,daily_summary=EXCLUDED.daily_summary""",row)
                for source in metric_sources:
                    conn.execute("""INSERT INTO coaching.import_coverage
                      (day,source,attempt_state,attempted_at,evidence,succeeded_at,item_count,quality,
                       error_code,reconciliation,observed_count,missing_count)
                      VALUES (%s,%s,'success_with_data',pg_catalog.clock_timestamp(),'success_with_data',
                        pg_catalog.clock_timestamp(),1,'validated',NULL,'verified',1,0)
                      ON CONFLICT(day,source) DO UPDATE SET attempt_state='success_with_data',
                        attempted_at=EXCLUDED.attempted_at,evidence='success_with_data',
                        succeeded_at=EXCLUDED.succeeded_at,item_count=1,quality='validated',error_code=NULL,
                        reconciliation='verified',observed_count=1,missing_count=0""",(row[0],source))
            if conn.execute("SELECT planning_private.recovery_deviation_v1(%s)",(today_local,)).fetchone()[0] is not True:
                raise LocalTargetError("Recovery sintetico con baseline completa non ha superato la regola persistente")
            helper_acl=conn.execute("""SELECT has_function_privilege('anon',
                  'planning_private.recovery_deviation_v1(date)','EXECUTE'),
                has_function_privilege('authenticated','planning_private.recovery_deviation_v1(date)','EXECUTE'),
                has_function_privilege('gch_planning_api','planning_private.recovery_deviation_v1(date)','EXECUTE')""").fetchone()
        if helper_acl!=(False,False,True):
            raise LocalTargetError("ACL della funzione privata Recovery non conforme")

        recovery_date=today_local+timedelta(days=2)
        recovery_session=_rpc(http,base,key,"planning_create_session_v1",{
          "p_session_date":recovery_date.isoformat(),"p_sport":"running","p_session_type":"quality",
          "p_title":"Synthetic recovery quality","p_cycle_id":adaptation_cycle_id,
          "p_week_start":(recovery_date-timedelta(days=recovery_date.weekday())).isoformat(),
          "p_ordinal":4,"p_target_distance_m":5000},allowed_token)
        recovery_session_id=recovery_session.json().get("session",{}).get("id") if recovery_session.status_code==200 else None
        recovery_cycle=_rpc(http,base,key,"planning_get_cycle_v1",{"p_id":adaptation_cycle_id},allowed_token)
        recovery_api=_rpc(http,base,key,"planning_list_cycles_v1",{"p_limit":100},allowed_token)
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            recovery_archive_revision=conn.execute("SELECT revision::text FROM coaching.intelligence_state WHERE singleton").fetchone()[0]
        recovery_row=next((row for row in recovery_cycle.json().get("sessions",[]) if row.get("id")==recovery_session_id),None) if recovery_cycle.status_code==200 else None
        recovery_args={"p_proposal_id":f"gch-coach-recovery/0.1.0:modify:{recovery_session_id}:{recovery_date.isoformat()}",
          "p_cycle_id":adaptation_cycle_id,"p_expected_cycle_revision":recovery_cycle.json().get("cycle",{}).get("revision") if recovery_cycle.status_code==200 else None,
          "p_session_id":recovery_session_id,"p_expected_session_revision":recovery_row.get("revision") if recovery_row else None,
          "p_expected_api_revision":recovery_api.json().get("revision") if recovery_api.status_code==200 else None,
          "p_archive_revision":recovery_archive_revision,"p_algorithm_version":"gch-coach-rules/0.1.0",
          "p_reference_date":today_local.isoformat(),"p_valid_until":(today_local+timedelta(days=7)).isoformat(),
          "p_decision":"approved","p_change":{"session_type":"easy","title":"Synthetic recovery quality · versione facile proposta"}}
        if not recovery_session_id or not recovery_row or recovery_api.status_code!=200:
            raise LocalTargetError("Snapshot della proposta Recovery non disponibile")
        recovery_approval=_rpc(http,base,key,"planning_record_coach_decision_v1",recovery_args,allowed_token)
        recovery_replay=_rpc(http,base,key,"planning_record_coach_decision_v1",recovery_args,allowed_token)
        if recovery_approval.status_code!=200 or recovery_approval.json().get("applied") is not True or recovery_approval.json().get("idempotent") is not False:
            raise LocalTargetError("Approvazione Auth/PostgREST della proposta Recovery non riuscita")
        if recovery_replay.status_code!=200 or recovery_replay.json().get("idempotent") is not True:
            raise LocalTargetError("Replay della decisione Recovery non idempotente")
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            conn.execute("DELETE FROM coaching.import_coverage WHERE day IN (%s,%s) AND source='sleep'",
                         (today_local-timedelta(days=1),today_local-timedelta(days=2)))
            insufficient_evidence=conn.execute("SELECT planning_private.recovery_deviation_v1(%s)",(today_local,)).fetchone()[0]
        if insufficient_evidence is not False:
            raise LocalTargetError("Recovery ha accettato copertura incompleta")
        denied_recovery_date=today_local+timedelta(days=3)
        denied_session=_rpc(http,base,key,"planning_create_session_v1",{
          "p_session_date":denied_recovery_date.isoformat(),"p_sport":"running","p_session_type":"quality",
          "p_title":"Synthetic recovery evidence denied","p_cycle_id":adaptation_cycle_id,
          "p_week_start":(denied_recovery_date-timedelta(days=denied_recovery_date.weekday())).isoformat(),
          "p_ordinal":5,"p_target_distance_m":5000},allowed_token)
        denied_session_id=denied_session.json().get("session",{}).get("id") if denied_session.status_code==200 else None
        if not denied_session_id:
            denied_body=denied_session.json() if denied_session.headers.get("content-type","").startswith("application/json") else {}
            denied_create_code=denied_body.get("code") if isinstance(denied_body,dict) else None
            safe_denied_code=denied_create_code if isinstance(denied_create_code,str) and re.fullmatch(r"[0-9A-Z]{5}",denied_create_code) else "unknown"
            raise LocalTargetError(f"Seduta sintetica di controllo Recovery non creata (http={denied_session.status_code}, sqlstate={safe_denied_code})")
        denied_cycle=_rpc(http,base,key,"planning_get_cycle_v1",{"p_id":adaptation_cycle_id},allowed_token)
        denied_api=_rpc(http,base,key,"planning_list_cycles_v1",{"p_limit":100},allowed_token)
        denied_row=next((row for row in denied_cycle.json().get("sessions",[]) if row.get("id")==denied_session_id),None) if denied_cycle.status_code==200 else None
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            denied_archive_revision=conn.execute("SELECT revision::text FROM coaching.intelligence_state WHERE singleton").fetchone()[0]
        denied_args={"p_proposal_id":f"gch-coach-recovery/0.1.0:modify:{denied_session_id}:{denied_recovery_date.isoformat()}",
          "p_cycle_id":adaptation_cycle_id,"p_expected_cycle_revision":denied_cycle.json().get("cycle",{}).get("revision") if denied_cycle.status_code==200 else None,
          "p_session_id":denied_session_id,"p_expected_session_revision":denied_row.get("revision") if denied_row else None,
          "p_expected_api_revision":denied_api.json().get("revision") if denied_api.status_code==200 else None,
          "p_archive_revision":denied_archive_revision,"p_algorithm_version":"gch-coach-rules/0.1.0",
          "p_reference_date":today_local.isoformat(),"p_valid_until":(today_local+timedelta(days=7)).isoformat(),
          "p_decision":"approved","p_change":{"session_type":"easy","title":"Synthetic recovery evidence denied · versione facile proposta"}}
        if not denied_row or denied_api.status_code!=200:
            raise LocalTargetError(f"Snapshot della decisione Recovery incompleto (cycle_http={denied_cycle.status_code}, api_http={denied_api.status_code}, session_found={str(bool(denied_row)).lower()})")
        denied_approval=_rpc(http,base,key,"planning_record_coach_decision_v1",denied_args,allowed_token)
        denied_code=denied_approval.json().get("code") if denied_approval is not None and denied_approval.headers.get("content-type","").startswith("application/json") else None
        if denied_approval is None or denied_approval.status_code not in (400,409,500) or denied_code!="40001":
            safe_status=denied_approval.status_code if denied_approval is not None else "not_called"
            safe_sqlstate=denied_code if isinstance(denied_code,str) and re.fullmatch(r"[0-9A-Z]{5}",denied_code) else "unknown"
            raise LocalTargetError(f"RPC decisione Recovery non ha negato la copertura incompleta (http={safe_status}, sqlstate={safe_sqlstate})")
        print("category=recovery_adaptation synthetic_metrics=passed complete_coverage=passed helper_acl=passed authenticated_approval=passed planning_update=passed replay=passed insufficient_coverage=denied")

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

        private = http.get(base + _rest_table_path("/plan_cycles?select=id"),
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

        # A previous synthetic writer phase can mark an empty day partial while
        # recording its first attempt. Reconcile only the two UI fixture dates,
        # after confirming that no activity exists on either day.
        with psycopg.connect(make_conninfo(**db_options)) as conn:
            _seed_verified_empty_days(conn,today_local)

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
                "GCH_E2E_LINK_ACTIVITY_ID": os.environ["GCH_E2E_LINK_ACTIVITY_ID"],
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
            safe_trace = ">".join(
                f"{frame.name}:{frame.lineno}" for frame in frames[-8:]
                if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]{0,80}", frame.name)
            )
            if safe_trace:
                suffix += f" trace={safe_trace}"
        sys.exit(f"Planning RPC E2E non superato; category={category}{suffix}; payload redacted.")


if __name__ == "__main__":
    main()

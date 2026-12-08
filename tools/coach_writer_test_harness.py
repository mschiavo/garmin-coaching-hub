"""Deterministic adapter through the production Garmin activity persistence path.

No Garmin client is instantiated or contacted. The synthetic client only feeds
the exact fetch/details/transaction code called by the scheduled writer.
"""
from __future__ import annotations

from datetime import date
import sys
import types

# The writer module imports these classes at module load. Stub only the unused
# authentication/network boundary; import_activities itself remains production code.
_api = types.ModuleType("garmin_personal_api")
_api.GarminPersonalApiClient = type("GarminPersonalApiClient", (), {})
_api.PersonalApiAuthenticator = type("PersonalApiAuthenticator", (), {})
sys.modules.setdefault("garmin_personal_api", _api)

from sync_garmin import import_activities  # noqa: E402


class SyntheticGarminClient:
    def __init__(self, activity: dict):
        self.activity = activity

    def search_activities(self, *, start: int, limit: int, start_date: str, end_date: str):
        if start != 0 or limit != 50:
            return []
        if not start_date <= self.activity["startTimeLocal"][:10] <= end_date:
            return []
        return [self.activity]

    def get_activity(self, activity_id: int):
        if str(activity_id) != str(self.activity["activityId"]):
            return None
        return {"activityId": self.activity["activityId"],
                "timeZoneUnitDTO": self.activity.get("_detail_timezone")}


def persist_synthetic_activity(conn, activity_id: int, activity_day: date,
                               summary: dict, timezone_name: str | None, today: date):
    """Run fetch, validation, UPSERT transaction and the real database trigger."""
    if isinstance(activity_day, str):
        activity_day = date.fromisoformat(activity_day)
    if not isinstance(activity_day, date) or not isinstance(today, date):
        raise ValueError("synthetic writer dates must be ISO dates")
    activity = {
        "activityId": activity_id,
        "startTimeLocal": f"{activity_day.isoformat()} 06:00:00",
        "activityType": {"typeKey": "running"},
        **summary,
        "_detail_timezone": {"timeZone": timezone_name} if timezone_name else None,
    }
    client = SyntheticGarminClient(activity)
    return import_activities(conn, 34, client, activity_day, activity_day, today)

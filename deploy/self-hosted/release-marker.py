"""Fail-closed classifier for recovery of the NAS shared blocked marker."""
from __future__ import annotations

import argparse
import sys


def classify(*, marker: bool, lock_owned: bool, active_job: bool, age_seconds: int,
             baseline: str, rollback: str, report: str) -> str:
    if not marker:
        return "no_marker"
    if not lock_owned or active_job:
        return "operation_active"
    if age_seconds < 120:
        return "marker_too_recent"
    if report == "rollback_failed":
        return "rollback_required" if rollback == "valid" else "state_uncertain"
    if report == "completed":
        return "already_completed" if baseline == "candidate" else "state_uncertain"
    if rollback == "invalid":
        return "state_uncertain"
    if rollback == "valid":
        return "rollback_required"
    if baseline == "verified":
        return "stale_marker"
    return "state_uncertain"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--marker", choices=("yes", "no"), required=True)
    parser.add_argument("--lock", choices=("owned", "busy"), required=True)
    parser.add_argument("--active-job", choices=("yes", "no"), required=True)
    parser.add_argument("--age-seconds", type=int, required=True)
    parser.add_argument("--baseline", choices=("verified", "candidate", "unknown"), required=True)
    parser.add_argument("--rollback", choices=("valid", "missing", "invalid"), required=True)
    parser.add_argument("--report", choices=("completed", "rollback_failed", "incomplete", "unknown"), required=True)
    args = parser.parse_args()
    result = classify(
        marker=args.marker == "yes",
        lock_owned=args.lock == "owned",
        active_job=args.active_job == "yes",
        age_seconds=args.age_seconds,
        baseline=args.baseline,
        rollback=args.rollback,
        report=args.report,
    )
    print(result)
    return 0 if result in {"no_marker", "stale_marker", "rollback_required", "already_completed"} else 1


if __name__ == "__main__":
    raise SystemExit(main())
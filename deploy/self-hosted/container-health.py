"""Classify one Docker inspect state without treating startup as healthy."""
import argparse
import sys


def classify(name, running, oom, health, exit_code):
    state = f"container={name} running={running} health={health} oom={oom} exit={exit_code}"
    if oom.lower() == "true":
        return 1, state + " reason=oom-killed"
    if running.lower() == "true":
        if health in ("healthy", "none"):
            return 0, state + " result=healthy"
        if health == "starting":
            return 2, state + " reason=health-starting"
        return 1, state + " reason=unhealthy-or-unknown-health"
    return 1, state + (" reason=exited-zero" if exit_code == "0" else " reason=exited-nonzero")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("name")
    parser.add_argument("running")
    parser.add_argument("oom")
    parser.add_argument("health")
    parser.add_argument("exit_code")
    args = parser.parse_args()
    code, message = classify(args.name, args.running, args.oom, args.health, args.exit_code)
    print(message)
    return code


if __name__ == "__main__":
    sys.exit(main())

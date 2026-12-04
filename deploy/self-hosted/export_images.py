"""Export tested amd64 container images for a low-memory NAS without rebuilding."""

import argparse
import gzip
from pathlib import Path
import subprocess


IMAGES = (
    "garmin-v43-db:latest",
    "garmin-v43-writer:latest",
    "garmin-v43-web:nas",
    "supabase/gotrue:v2.199.0",
    "postgrest/postgrest:v14.18",
    "envoyproxy/envoy:v1.39.6",
)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    if args.output.exists():
        raise SystemExit("Refusing to overwrite image archive")
    process = subprocess.Popen(["docker", "save", *IMAGES], stdout=subprocess.PIPE,
                               stderr=subprocess.PIPE)
    with gzip.open(args.output, "wb", compresslevel=1) as output:
        for chunk in iter(lambda: process.stdout.read(1024 * 1024), b""):
            output.write(chunk)
    if process.wait() != 0:
        raise SystemExit("Docker image export failed: " +
                         process.stderr.read().decode("utf-8", "replace").strip())
    process.stderr.close()
    print("Tested container images exported")


if __name__ == "__main__":
    main()

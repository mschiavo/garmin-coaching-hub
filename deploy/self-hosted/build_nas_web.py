"""Build the LAN-specific frontend image on the PC, keeping the PC fallback tag."""

import argparse
from pathlib import Path
import subprocess


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("stack", type=Path)
    parser.add_argument("url")
    args = parser.parse_args()
    if not args.url.startswith("http://") or not args.url.endswith(":8782"):
        raise SystemExit("Expected private LAN URL on port 8782")
    stack = args.stack.resolve(strict=True)
    fields = dict(line.split("=", 1) for line in (stack / ".env").read_text().splitlines()
                  if "=" in line)
    command = ["docker", "build", "--quiet", "-t", "garmin-v43-web:nas",
               "-f", str(stack / "source/deploy/self-hosted/web.Dockerfile"),
               "--build-arg", "VITE_SUPABASE_URL=" + args.url,
               "--build-arg", "VITE_SUPABASE_PUBLISHABLE_KEY=" +
               fields["VITE_SUPABASE_PUBLISHABLE_KEY"], str(stack / "source")]
    # The key is publishable, but command output still stays generic.
    process = subprocess.run(command, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    if process.returncode:
        raise SystemExit("Frontend image build failed")
    print("LAN-specific frontend image built; PC fallback image tag preserved")


if __name__ == "__main__":
    main()

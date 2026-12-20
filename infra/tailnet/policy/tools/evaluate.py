#!/usr/bin/env python3
import argparse
import datetime
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import tailnet_policy as tp  # noqa: E402

DEFAULT_ACCESS = Path(__file__).resolve().parents[2] / "access.yml"


def main(argv=None):
    parser = argparse.ArgumentParser(description="Evaluate access.yml against its own policy tests.")
    parser.add_argument("--access", default=str(DEFAULT_ACCESS))
    parser.add_argument("--stage", choices=("1", "2", "both"), default="both")
    parser.add_argument("--today", help="ISO date used to expire exceptions (default: today, UTC)")
    parser.add_argument("--members", help="JSON map of group to members, only used to warn about overlap")
    args = parser.parse_args(argv)

    try:
        access = tp.load_access(args.access)
        today = datetime.date.fromisoformat(args.today) if args.today else datetime.datetime.now(datetime.timezone.utc).date()
    except (OSError, ValueError, tp.yaml.YAMLError) as exc:
        print(f"cannot read input: {exc}", file=sys.stderr)
        return 2

    stages = tp.STAGES if args.stage == "both" else (int(args.stage),)
    findings, notes, counts = tp.evaluate(access, stages, today)

    for f in findings:
        print(f"ERROR [{f.code}] {f.message}")
    for note in notes:
        print(f"NOTE {note}")
    if args.members and not findings:
        try:
            members = json.loads(Path(args.members).read_text())
        except (OSError, ValueError) as exc:
            print(f"cannot read members: {exc}", file=sys.stderr)
            return 2
        shared = tp.group_overlap(members)
        if shared:
            print(f"WARN {shared} member(s) are in both group:operators and group:admins; group-based deny tests may not hold")
    for stage, c in sorted(counts.items()):
        total = sum(c.values())
        print(
            f"stage {stage}: {total} policy tests "
            f"(accept {c['accept']}, deny {c['deny']}, ssh_accept {c['ssh_accept']}, ssh_deny {c['ssh_deny']})"
        )
    print(f"{len(findings)} error(s)")
    return 1 if findings else 0


if __name__ == "__main__":
    sys.exit(main())

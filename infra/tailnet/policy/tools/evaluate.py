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
    parser.add_argument("--hosts", help="hosts.yml for the stage 2 readiness note (default: hosts.yml beside the access file)")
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
    if 2 in stages and not any(f.code == "schema" for f in findings):
        hosts_path = args.hosts or str(Path(args.access).resolve().parent / "hosts.yml")
        try:
            hosts = tp.load_hosts(hosts_path)
        except (OSError, ValueError, tp.yaml.YAMLError) as exc:
            print(f"READINESS hosts.yml could not be read ({exc}); check by hand that every managed host was retagged before stage 2")
            hosts = None
        if hosts is not None:
            not_ready = tp.stage2_readiness(access, hosts)
            if not_ready:
                listing = "; ".join(f"{name} carries {', '.join(tags)}" for name, tags in not_ready)
                print(
                    "READINESS stage 2 is NOT ready: it renders no rule that reaches a host carrying only a legacy or "
                    f"uncatalogued tag. {listing}. Apply stage 2 only after every managed host was retagged to its "
                    "production or agent tag and the peer checks passed."
                )
            else:
                print("READINESS every managed host in hosts.yml carries only non-legacy catalogued tags")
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

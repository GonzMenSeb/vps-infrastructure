#!/usr/bin/env python3
import argparse
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import tailnet_policy as tp  # noqa: E402

DEFAULT_ACCESS = Path(__file__).resolve().parents[2] / "access.yml"


def main(argv=None):
    parser = argparse.ArgumentParser(description="Print the policy JSON generated from access.yml.")
    parser.add_argument("--access", default=str(DEFAULT_ACCESS))
    parser.add_argument("--stage", choices=("1", "2"), default="1")
    parser.add_argument("--members", help="JSON map of group to member list (private input)")
    parser.add_argument("--indent", type=int)
    args = parser.parse_args(argv)

    try:
        access = tp.load_access(args.access)
        members = json.loads(Path(args.members).read_text()) if args.members else {}
    except (OSError, ValueError, tp.yaml.YAMLError) as exc:
        print(f"cannot read input: {exc}", file=sys.stderr)
        return 2
    findings = tp.check_shape(access)
    if findings:
        for f in findings:
            print(f"ERROR [{f.code}] {f.message}", file=sys.stderr)
        return 2
    unknown = [g for g in members if g not in access["groups"]]
    if unknown:
        print(f"members name a group access.yml does not declare: {', '.join(sorted(unknown))}", file=sys.stderr)
        return 2
    try:
        policy = tp.render_policy(access, int(args.stage), members, os.getenv("TF_VAR_isolated_login"))
    except ValueError as exc:
        print(exc, file=sys.stderr)
        return 2
    print(tp.dump_json(policy, args.indent))
    return 0


if __name__ == "__main__":
    sys.exit(main())

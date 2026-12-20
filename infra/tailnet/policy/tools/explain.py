#!/usr/bin/env python3
import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import tailnet_policy as tp  # noqa: E402

DEFAULT_ACCESS = Path(__file__).resolve().parents[2] / "access.yml"
DEFAULT_HOSTS = Path(__file__).resolve().parents[2] / "hosts.yml"


def load_hosts(path):
    if not path or not Path(path).is_file():
        return {}
    data = tp.yaml.safe_load(Path(path).read_text()) or {}
    return {name: list((h or {}).get("tags") or []) for name, h in (data.get("hosts") or {}).items()}


def main(argv=None):
    parser = argparse.ArgumentParser(description="Explain which rules permit a connection.")
    parser.add_argument("--access", default=str(DEFAULT_ACCESS))
    parser.add_argument("--hosts", default=str(DEFAULT_HOSTS))
    parser.add_argument("--stage", choices=("1", "2"), default="1")
    parser.add_argument("--src", required=True)
    parser.add_argument("--dst", required=True)
    parser.add_argument("--proto", default="tcp", choices=("tcp", "udp", "icmp"))
    parser.add_argument("--port", required=True, type=int)
    parser.add_argument("--user")
    args = parser.parse_args(argv)

    try:
        access = tp.load_access(args.access)
        hosts = load_hosts(args.hosts)
    except (OSError, ValueError, tp.yaml.YAMLError) as exc:
        print(f"cannot read input: {exc}", file=sys.stderr)
        return 2
    findings = tp.check_shape(access)
    if findings:
        for f in findings:
            print(f"ERROR [{f.code}] {f.message}", file=sys.stderr)
        return 2
    result = tp.explain(access, int(args.stage), args.src, args.dst, args.proto, args.port, args.user, hosts)
    print(json.dumps(result, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())

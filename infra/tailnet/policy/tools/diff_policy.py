#!/usr/bin/env python3
import difflib
import hashlib
import json
import sys
from pathlib import Path


def mask(policy):
    out = dict(policy)
    groups = out.get("groups")
    if isinstance(groups, dict):
        masked = {}
        for name, members in groups.items():
            members = members if isinstance(members, list) else []
            digest = hashlib.sha256("\n".join(sorted(str(m) for m in members)).encode()).hexdigest()[:8]
            masked[name] = [f"<{len(members)} members, sha256:{digest}>"]
        out["groups"] = masked
    return out


def render(path):
    policy = json.loads(Path(path).read_text())
    return json.dumps(mask(policy), indent=2, sort_keys=True).splitlines(keepends=True)


def main(argv):
    if len(argv) != 3:
        print("usage: diff_policy.py LIVE.json DESIRED.json", file=sys.stderr)
        return 2
    try:
        live, desired = render(argv[1]), render(argv[2])
    except (OSError, ValueError) as exc:
        print(f"cannot read input: {exc}", file=sys.stderr)
        return 2
    diff = list(difflib.unified_diff(live, desired, "live", "desired"))
    if not diff:
        print("no difference between the live policy and the desired one")
        return 0
    sys.stdout.writelines(line if line.endswith("\n") else line + "\n" for line in diff)
    return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))

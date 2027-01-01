#!/usr/bin/env python3
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
POLICY = HERE.parent
FIXTURES = POLICY.parents[2] / "tests" / "fixtures" / "tailnet-policy"
sys.path.insert(0, str(POLICY / "tools"))

import tailnet_policy as tp  # noqa: E402

CASES = [
    ("access.yml", POLICY.parent / "access.yml", FIXTURES / "members-access.json"),
    ("minimal-valid fixture", FIXTURES / "minimal-valid.yml", FIXTURES / "members.json"),
    ("exception fixture", FIXTURES / "exception-licenses-flow.yml", FIXTURES / "members.json"),
    ("nonroot fixture", FIXTURES / "nonroot-valid.yml", FIXTURES / "members.json"),
]


def terraform_policy(env, access, members, stage):
    cmd = [
        "terraform",
        f"-chdir={POLICY}",
        "console",
        "-var",
        f"rollout_stage={stage}",
        "-var",
        "isolated_login=fixture_user",
        "-var",
        f"access_file={access}",
        "-var",
        "group_members=" + json.dumps(json.loads(Path(members).read_text())),
        "-var",
        "adopted_live_policy_file=",
        "-var",
        "rollback_policy_file=",
    ]
    proc = subprocess.run(
        cmd, input="nonsensitive(local.policy_json)\n", capture_output=True, text=True, env=env, check=False
    )
    if proc.returncode != 0:
        raise RuntimeError(proc.stderr.strip() or proc.stdout.strip())
    return json.loads(json.loads(proc.stdout.strip()))


def main():
    if not shutil.which("terraform"):
        print("terraform is not installed", file=sys.stderr)
        return 2
    work = Path(tempfile.mkdtemp(prefix="tailnet-parity."))
    env = dict(os.environ, TF_DATA_DIR=str(work / "data"), TF_IN_AUTOMATION="1")
    try:
        init = subprocess.run(
            ["terraform", f"-chdir={POLICY}", "init", "-input=false", f"-backend-config=path={work / 'state.tfstate'}"],
            capture_output=True,
            text=True,
            env=env,
            check=False,
        )
        if init.returncode != 0:
            print(init.stdout + init.stderr, file=sys.stderr)
            return 2
        bad = 0
        for label, access_path, members_path in CASES:
            access = tp.load_access(access_path)
            members = json.loads(Path(members_path).read_text())
            for stage in tp.STAGES:
                python_policy = tp.render_policy(access, stage, members, "fixture_user")
                tf_policy = terraform_policy(env, access_path, members_path, stage)
                diff = sorted(k for k in set(python_policy) | set(tf_policy) if python_policy.get(k) != tf_policy.get(k))
                if diff:
                    bad += 1
                    print(f"FAIL {label}, stage {stage}: sections differ: {', '.join(diff)}")
                else:
                    sizes = ", ".join(f"{k} {len(python_policy[k])}" for k in ("grants", "ssh", "tests", "sshTests"))
                    print(f"PASS {label}, stage {stage}: terraform and python agree ({sizes})")
        return 1 if bad else 0
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())

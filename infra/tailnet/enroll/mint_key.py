#!/usr/bin/env python3
"""Mint one single-use, non-ephemeral Tailscale auth key for one enrollment tag and print only the key.

    mint_key.py --tag tag:candidate --expiry-seconds 600 [--dry-run] [--no-preauthorized]

It is what tailscale-enroll-playbook.yml runs on the controller. The OAuth client comes from
TAILNET_ENROLL_CLIENT_ID and TAILNET_ENROLL_CLIENT_SECRET_FILE (or TAILNET_ENROLL_CLIENT_SECRET_FD); the
secret never appears in argv, stdout or an error. Refused, with a one-line reason and exit status 2 and no
network call: a TTL above 3600 seconds, a tag outside allowed-tags, more than one tag, a reusable or
ephemeral key, a secret file that group or others can read, a CI environment, and (unless
--yes-i-am-the-operator) no terminal. Never run by CI, vps-deploy, the panel or a role.
"""
import argparse
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tailnet_api as api  # noqa: E402

ALLOWED_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "allowed-tags")


class Refused(Exception):
    pass


def load_allowed(path):
    try:
        with open(path) as handle:
            lines = [line.strip() for line in handle if line.strip() and not line.lstrip().startswith("#")]
    except OSError:
        raise Refused("the tag allow-list cannot be read") from None
    if not lines or any(not api.TAG_SHAPE.match(line) for line in lines):
        raise Refused("the tag allow-list is empty or malformed")
    return lines


class Parser(argparse.ArgumentParser):
    def error(self, message):
        raise Refused(message)


def parse(argv):
    parser = Parser(prog="mint_key.py", add_help=True, allow_abbrev=False)
    parser.add_argument("--tag", action="append", default=[])
    parser.add_argument("--expiry-seconds", dest="ttl", default=None)
    parser.add_argument("--reusable", action="store_true")
    parser.add_argument("--ephemeral", action="store_true")
    parser.add_argument("--no-preauthorized", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--yes-i-am-the-operator", action="store_true")
    return parser.parse_args(argv)


def validate(args, allowed):
    if args.reusable:
        raise Refused("reusable keys are never minted")
    if args.ephemeral:
        raise Refused("ephemeral keys are never minted")
    if len(args.tag) != 1:
        raise Refused("exactly one --tag is required" if not args.tag else "more than one tag is refused")
    tag = args.tag[0]
    if tag not in allowed:
        raise Refused("the tag is not in the enrollment allow-list (%s)" % ", ".join(allowed))
    if args.ttl is None or not str(args.ttl).isdigit():
        raise Refused("--expiry-seconds must be a whole number of seconds")
    ttl = int(args.ttl)
    if ttl < 1 or ttl > api.MAX_KEY_TTL:
        raise Refused("--expiry-seconds must be between 1 and %d" % api.MAX_KEY_TTL)
    return tag, ttl


def mint(args, env, allowed, terminal, out, client_factory):
    tag, ttl = validate(args, allowed)
    reason = api.operator_refusal(env, args.yes_i_am_the_operator, terminal)
    if reason:
        raise Refused(reason)
    try:
        client_id, secret = api.read_credentials(env)
    except api.ApiError as exc:
        raise Refused(str(exc)) from None
    if args.dry_run:
        out.write("would mint one single-use key: tag=%s expiry_seconds=%d reusable=false ephemeral=false preauthorized=%s\n" % (tag, ttl, str(not args.no_preauthorized).lower()))
        return 0
    client = client_factory(client_id, secret, env)
    try:
        made = client.mint_auth_key(tag, ttl, preauthorized=not args.no_preauthorized)
        create = ((made["capabilities"].get("devices") or {}).get("create")) or {}
        if create.get("reusable") or create.get("ephemeral") or (create.get("tags") is not None and sorted(create["tags"]) != [tag]):
            if made["id"]:
                try:
                    client.revoke_key(made["id"])
                except api.ApiError:
                    pass
            raise Refused("the API returned a key that is not single-use, non-ephemeral and limited to the requested tag; it was not printed")
    except api.ApiError as exc:
        raise Refused(client.redact(str(exc))) from None
    out.write(made["key"] + "\n")
    out.flush()
    return 0


def main(argv=None, env=None, allowed_path=None, terminal=None, out=None, err=None, client_factory=None):
    argv = sys.argv[1:] if argv is None else argv
    env = dict(os.environ) if env is None else env
    out = out or sys.stdout
    err = err or sys.stderr
    client_factory = client_factory or (lambda client_id, secret, environ: api.Client(client_id, secret, env=environ))
    try:
        args = parse(argv)
        allowed = load_allowed(allowed_path or ALLOWED_FILE)
        return mint(args, env, allowed, terminal, out, client_factory)
    except Refused as exc:
        err.write("mint_key: refused: %s\n" % exc)
        return 2
    except SystemExit as exc:
        return exc.code if isinstance(exc.code, int) else 2
    except BrokenPipeError:
        return 1


if __name__ == "__main__":
    sys.exit(main())

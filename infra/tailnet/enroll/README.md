# Enrollment and host replacement

Run by hand from the operator's controller. Nothing here is called by CI, `vps-deploy`, a role, the panel or a Jenkins job, and `tests/tailnet-enroll-gate.sh` fails if one starts to be. The panel shows the state of a replacement and the next safe command; it never runs them.

| File | What it is |
| --- | --- |
| `mint_key.py` | prints one single-use, non-ephemeral Tailscale auth key for one enrollment tag. What `tailscale-enroll-playbook.yml` runs when no key file is given |
| `allowed-tags` | the tags a key may be minted for: `tag:candidate`, `tag:production`, `tag:agent`, `tag:ci` |
| `tailnet_api.py` | the Tailscale API v2 client both tools use (standard library only) |
| `replace.py` | the replacement workflow as a resumable state machine: `plan`, `candidate`, `verify-candidate`, `retire`, `promote`, `verify-canonical`, `abort`, `recover`, `status` |
| `replace_drivers.py`, `replace_hosts.py`, `replace_state.py` | the control-plane drivers (real API; Headscale for the lab), runners/peer view/playbooks, the private state store |
| `promote-playbook.yml` | the one-host play `promote` runs to adopt the promoted host through `roles/tailscale` |
| `tests/tailnet-enroll-gate.sh`, `tests/tailnet-replace-lab.sh`, `tests/files/tailnet-replace-lab/` | the offline gate, the by-hand Headscale rehearsal and its fixtures (including `lab-api.py`, a loopback stand-in for the Tailscale API in front of Headscale) |

## Rules

* The repo is public. No device name, address, tailnet name, account or credential belongs in anything here. Pins are hashes; the OAuth client lives in the controller's private environment.
* A secret (OAuth client secret, access token, minted key) is never in argv, never in the environment, never in a log, an error, an artifact, git or a state file. The secret is read from a mode 0600 file (or an inherited descriptor), tokens live in memory for one process, keys travel on stdin to the host, and every message that leaves the tools is redacted. Tests scan outputs, state files and the fake server's request log for the secret.
* Every command that changes something asks for a typed confirmation, supports `--dry-run` (prints the exact plan, changes nothing), and refuses when `CI`, `JENKINS_URL`, `BUILD_ID` or `GITHUB_ACTIONS` is set (always, even with the operator flag) and when there is no terminal, unless `--yes-i-am-the-operator` is given (lab runs). `mint_key.py` has the same guard; it checks the terminal of its ancestors too, because Ansible runs commands in a session of its own.

## The enrollment OAuth client

Create it once, in the admin console under Settings, Trust credentials, Credential, OAuth. Give it the minimum:

| Scope (as the docs name it) | Access | Needed for |
| --- | --- | --- |
| `auth_keys` | Write | `POST /api/v2/tailnet/-/keys` (mint a key; revoke one that came back wrong with `DELETE .../keys/{id}`) |
| `devices:core:read` | included in `devices:core` | `GET /api/v2/tailnet/-/devices`, `GET /api/v2/device/{id}` |
| `devices:core` | Write | `POST /api/v2/device/{id}/name`, `/tags`, `/expire`, `/authorized`, `DELETE /api/v2/device/{id}` |

Tags: both `auth_keys` and `devices:core` require tags when the credential is created (if a host you replace carries `tag:agent-capable` in `hosts.yml`, add that tag to the credential too: promotion sets every tag the file lists, and `allowed-tags` stays the minting list only). Select `tag:candidate`, `tag:production`, `tag:agent` and `tag:ci`, and also `tag:retired` (the tag `retire` and `recover` apply; it must exist in the policy catalog with no grants, so a device carrying it reaches and is reached by nothing). `mint_key.py` still refuses `tag:retired` and anything not in `allowed-tags`, so a key can only be minted for the four enrollment tags even though the credential could name more.

Never grant `policy_file`, `all`, `all:read`, `oauth_keys`, `api_access_tokens` or `users`. Policy has its own credential in its own private environment (`infra/tailnet/policy/`). While legacy tags still exist (`legacy: true` in `access.yml`, for example the tag `s1` carries today), a replacement also needs that tag on the credential, because retiring a device removes it; drop it from the credential after rollout stage 2.

What the docs say and do not say: tags on a credential constrain which tags an auth key it mints may have ("exact tags, or tags owned by the credential's tags"). They do not say that the tags fence which devices `devices:core` may rename, retag, expire or delete. Treat `devices:core` as able to act on any device in the tailnet and the secret as high value. The tools request every access token narrowed with the OAuth token endpoint's `scope` and `tags` parameters (`auth_keys` plus the one tag for a key; `devices:core:read` for reads; `devices:core` for writes), which limits what a stolen token can do for the hour it lives, not what a stolen client secret can do.

Rotation: an OAuth client secret does not expire by itself. Rotate every 90 days: create a new client, put its id and secret in the files below, run `mint_key.py --dry-run` and `replace.py status` with it, then delete the old client in the console. Rotate at once if the controller is lost or the secret file was ever readable by another user.

## Controller setup

```
mkdir -p -m 700 ~/.config/tailnet
umask 077
printf '%s\n' '<client secret>' > ~/.config/tailnet/enroll-client-secret     # mode 0600, the secret and nothing else
cat > ~/.config/tailnet/enroll.env <<'EOF'
TAILNET_ENROLL_CLIENT_ID=<client id>
TAILNET_ENROLL_CLIENT_SECRET_FILE=$HOME/.config/tailnet/enroll-client-secret
EOF
```

Before each session: `set -a; . ~/.config/tailnet/enroll.env; set +a`. That puts a client id and a path in the environment, never the secret. The tools refuse a secret file that group or others can read, that is not yours, or that is empty. Instead of a file you may inherit a descriptor: `TAILNET_ENROLL_CLIENT_SECRET_FD=3 mint_key.py ... 3< ~/.config/tailnet/enroll-client-secret` (not forwarded through Ansible; use the file there). `TAILNET_API_BASE` exists for tests and accepts `https` anywhere and `http` only on loopback; it does not follow redirects.

Lab-only: `--yes-i-am-the-operator` (and its environment form `TAILNET_OPERATOR_ACK=1`, which `replace.py` sets for the playbooks it starts when given the flag) skips the terminal requirement, never the CI refusal. `--driver headscale --headscale-container <name>` swaps the real API for a Headscale server in a container, and `--control-url` points the playbooks' `tailscale up` at it; neither is ever needed against Tailscale.

Optional, never in the repo: `TAILNET_PRIVATE_INVENTORY=<file>` with one line per consumer of a fixed tailnet address (`label: free text`). `plan` prints the count and the labels and nothing else of a line.

## Enrolling a new host (w1, or any single new host)

The playbook mints or reads one single-use key and hands it to the host on stdin. `tailscale_enroll_key_tag` must be one of `allowed-tags`; the lifetime defaults to 600 seconds and may not exceed 3600.

```
ansible-playbook tailscale-enroll-playbook.yml -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll w1'" -e tailscale_enroll_key_tag=tag:agent --check
ansible-playbook tailscale-enroll-playbook.yml -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll w1'" -e tailscale_enroll_key_tag=tag:agent
```

Check mode mints nothing and makes no OAuth request; it says what the real run will mint. To use a key somebody else minted, pass `-e tailscale_enroll_key_file=<0600 file>` instead of the tag. `mint_key.py` refuses (one line, exit status 2, and no network call): a lifetime above 3600 seconds or below one, a tag outside `allowed-tags`, more than one tag, `--reusable`, `--ephemeral`, a CI environment, no terminal, a secret file others can read. If the API ever answers with a key that is reusable, ephemeral or tagged otherwise, it is revoked and not printed. Keys are non-reusable, non-ephemeral and pre-authorized (`--no-preauthorized` switches that off; the host then waits in `pending_approval`). The playbook mints before it knows whether the host still needs a key, so running it against an already enrolled host does nothing to the host but leaves one unused key that expires on its own (600 seconds by default); run `--check` first, which mints nothing.

## Replacing a host

`s1` is the example. The new machine must be provisioned and reachable by public SSH with the `tailscale` package installed and no node state (`new_host`), and it needs an inventory name that is not in `hosts.yml` (call it `s1-new`); `replace.py` writes a private derived desired-state file for it (a verbatim copy of `s1`'s entry under that name), so `hosts.yml` never changes.

Inputs, all given once to `plan` and kept in the run's state:

* `--host s1` and the pin: `--old-fingerprint` is the first 8 hex characters of the pinned device hash, as `device=` in the role's output or `tailnet_observe.py` prints it.
* `--peer`, `--old-runner`, `--candidate-runner`: how to run commands on three machines: `docker://<container>` (lab), `ssh://<user@host[:port]>`, or `ssh+sudo://<user@host[:port]>` (runs each command through `sudo -n`; the host runners need root because the role's observer reads `tailscale debug prefs`). The peer is an established tailnet device that policy lets reach both the old host and the candidate (your laptop, or `w1`); only `tailscale status --json` and `tailscale ip` run there.
* `--peer-probe-host`: an inventory host that may reach the promoted device over the tailnet (`localhost` when the controller is itself a tailnet device). `roles/tailscale` makes it open a TCP connection to the host's tailnet name (`--peer-probe-port`, default 22; `--peer-probe-target` overrides the name) before it disarms its dead-man rollback (`tailnet_peer_probe.py`). `promote` passes `tailscale_unlocked_settings=["hostname"]` and refuses without this host, because the hostname is a lockout-prone setting.

```
R=infra/tailnet/enroll/replace.py
$R plan --host s1 --mode reachable --candidate-host s1-new --old-fingerprint <8 hex> \
    --peer ssh://operator@peer-host --old-runner ssh+sudo://ubuntu@s1-public --candidate-runner ssh+sudo://ubuntu@s1-new-public \
    --peer-probe-host localhost
```

Each command prints the exact next command and the phrase it will ask you to type. The state file is `${XDG_STATE_HOME:-~/.local/state}/tailnet-replace/<run-id>.json` (mode 0600, directory 0700, written atomically before and after every API call). It holds device IDs, names, tags, step results and timestamps and never a key or a token, so it is private: do not commit, paste or share it. `status` prints it redacted (fingerprints only).

| Step | Does | Typed confirmation |
| --- | --- | --- |
| `plan` | read-only preflight: finds the old device by canonical name and checks its fingerprint against the pin (any mismatch, a name held by another identity, a pinned device under another name, or no device is refused); the peer must exist and see the old device; the candidate must be `new_host`; reachable: the old host must be reachable and healthy with the pinned identity; lost: the old host must be silent. Snapshots the old device (ID, name, tags) and names the candidate, retired and failed names. Counts fixed-IP consumers | none |
| `candidate` | mints one single-use key for `tag:candidate` and enrolls the candidate through the real `tailscale-enroll-playbook.yml` under `<name>-cand-<4 hex>`; a fresh identity, no node state copied; checks only `tag:candidate` and healthy on its host | `enroll s1-candidate` |
| `verify-candidate` | from the peer, the candidate name resolves to the recorded device ID with only `tag:candidate`; the old device is unchanged and still healthy (reachable) or still silent (lost); records fingerprints | none |
| `retire` | the point of no easy return. Through the control plane only: the old device gets `tag:retired` and is renamed `<name>-retired-<yyyymmdd>`, releasing the canonical name. Never a delete or a logout. Lost mode also expires its key. Verifies from the peer that the name is free and the old ID has no production tag | `retire s1` |
| `promote` | the candidate gets the tags from `hosts.yml` and the canonical name through the control plane, then the role runs on it in adopt mode (hostname unlocked, pinned to the new device, peer-confirmed) and must report it healthy | `promote s1` |
| `verify-canonical` | from the peer the canonical name resolves to the NEW device ID with its tags; the old ID answers to no production name or tag; the new host is `healthy`. Prints the new pin and the checklist | none |
| `abort` | before `retire` only: deletes the candidate device (only if it is still the unmodified candidate), checks the old device is unchanged | `abort s1` |
| `recover` | after a failed or regretted cutover (reachable only): demotes the candidate (`tag:retired`, `<name>-failed-<4 hex>`), restores the old device's name and tags from the snapshot, verifies the canonical name reaches the OLD ID and the old host is healthy. Deletes nothing | `recover s1` |
| `status` | the run, redacted, and what to run next; with no `--run-id`, the runs | none |

Every step is idempotent and resumable: it reads live state first, does only what is missing, and re-running a completed step re-verifies and changes nothing. A crash mid-step leaves a state from which `status` says what was interrupted and what to run; the fault-injection tests kill the process before and after every mutating call and re-run to the same end state.

### Reachable source

`plan`, `candidate`, `verify-candidate` while the old host still serves; `retire`, `promote`, `verify-canonical` are the cutover. Between `retire` and `verify-canonical` the canonical name points at nothing or at the candidate, so do it in a window, from a second login path that does not use the tailnet (public SSH). The old host is never touched: its daemon, node key and state stay, which is what makes `recover` possible. After `verify-canonical`, keep the retired device and the old machine until you are sure; remove them by hand.

### Lost source

Use it only when the machine is gone. `plan --mode lost` refuses unless every signal agrees: the control plane shows the device offline, the peer sees it offline, it has been quiet for `--lost-quiet-seconds` (default 600), and the old runner, if you gave one, does not answer. A flapping device is never lost. Everything else is the same except `retire` also expires the old key, and there is no way back: `recover` refuses and says so. The way forward is `promote` (or a new `plan`).

### When to abort, recover, or go forward

| Situation | Do |
| --- | --- |
| anything goes wrong before `retire`: the candidate will not enroll or verify, the old host looks unwell, you change your mind | `abort` (deletes only the candidate). Wipe or re-enroll the candidate machine before reusing it |
| after `retire`, before the canonical name is verified: `promote` or `verify-canonical` fails | `recover`, then fix the cause and make a new `plan` |
| the cutover verified but you regret it | `recover` while the old device and host still exist |
| lost source, at any point after `retire` | forward only: re-run `promote` and `verify-canonical`, or rebuild with a new `plan` |
| a step failed or was interrupted | run the same step again |

### Fixed-IP exceptions

The new device has a new tailnet address and the same name. Anything that used the old address (a firewall rule, a client config, a monitoring target) breaks silently. List such consumers in the private inventory before `plan`; it prints the count and labels, and `verify-canonical` repeats the reminder. Re-point each one after `verify-canonical`, and prefer the MagicDNS name wherever the consumer allows it.

### After `verify-canonical`

1. Put the printed hash in `vault.yml` as `vault_tailscale_<host>_node_id_sha256` (a hash, not a secret).
2. Re-point the fixed-IP exceptions.
3. If `tailnet-check-record` exists on the controller, record the result for the panel.
4. Delete the retired device in the admin console only when you no longer need the way back.

## What the lab proves and what still needs a live step

`bash tests/tailnet-replace-lab.sh` (by hand, docker) runs the real `replace.py`, the real enrollment and promote playbooks and the real `roles/tailscale` against a throwaway Headscale and real `tailscaled` containers. `bash tests/tailnet-enroll-gate.sh` is offline.

| Claim | Offline gate | Lab | Needs a live step |
| --- | --- | --- | --- |
| Refusals, typed confirmations, dry runs, CI and terminal guard, state modes, resume after a fault at every call, abort/recover rules | yes (fake control plane, hosts and playbooks) | yes (real daemons) | no |
| Key minting shape, scopes asked, TTL/tag/reuse/permission refusals, secret never in output, state or request log except the token exchange | yes (fake API on loopback) | yes, through the real client, `mint_key.py`, the playbook and `TailscaleApiDriver` against a stand-in API that executes the calls on Headscale (plumbing and scopes, not Tailscale's behavior) | the real `/oauth/token`, `/keys` and device calls |
| A candidate with a fresh identity and no copied node state; old device never logged out or deleted in reachable mode; name released and re-pointed; the canonical name resolves to the new device ID from a peer; failed cutover and regret recover to the OLD ID; lost source completes forward | no | yes (Headscale) | repeat once on a disposable tailnet VPS |
| Real Tailscale API semantics: the request and response shapes were taken from the public OpenAPI document, not from a live call; `scope`/`tags` narrowing of tokens, setting `tag:retired` and changing tags of a device with a legacy tag with a tag-restricted client, whether `devices:core` tags fence devices, `authorized`, key expiry, single-use consumption and TTL enforcement, MagicDNS rename latency and name suffixing | no | no | yes: nothing here contacts a real tailnet |
| SSH runners (`ssh://`, `ssh+sudo://`) and the peer probe through a real inventory host | argv only | docker runners; the probe host is a container | yes |
| The policy side: `tag:candidate` and `tag:retired` in the catalog, the peer allowed to reach candidate and production, `tag:retired` with no grants | the allow-list is cross-checked against `access.yml` when it exists | a lab policy | `evaluate.py` and a real apply |

## Tests

* `tests/tailnet-enroll-api-test.py`: the client, `mint_key.py` and the terminal guard against a fake API on loopback.
* `tests/tailnet-enroll-replace-test.py`: `replace.py`, the drivers, the runners and the hosts reader against a fake world, with fault injection.
* `tests/tailnet-enroll-gate.sh`: both, plus syntax and lint of the two playbooks, standard-library-only tools, secret and isolation greps. `tests/tailnet-gate.sh` runs it.
* `tests/tailnet-replace-lab.sh`: the Headscale rehearsal (reachable then regret, lost, failed cutover, abort, enrollment through `mint_key.py`, and a whole replacement through the Tailscale API driver against the stand-in API). About four minutes; needs docker, `ansible-playbook` with `community.docker`, and network access to pull the images.

## For the runbook

Text blocks for `tailnet-runbook.md` and `CLAUDE.md`, to merge as the parent sees fit.

**Runbook section 6, one-time setup and key minting (replace the first paragraph's last sentence and the T2 comment):**

> One-time setup on the controller: an OAuth client with `auth_keys` (write) and `devices:core` (write) restricted to `tag:candidate`, `tag:production`, `tag:agent`, `tag:ci` and `tag:retired`, never `policy_file`; its id and the path of a mode 0600 secret file in `~/.config/tailnet/enroll.env`, the secret in `~/.config/tailnet/enroll-client-secret`; rotate it every 90 days. The exact steps and the reasoning are in `infra/tailnet/enroll/README.md`. T2 mints one single-use key (`-e tailscale_enroll_key_tag=tag:agent`, lifetime 600 s, at most 3600) through `infra/tailnet/enroll/mint_key.py` and passes it to the host on stdin; check mode mints nothing.

**Runbook section 7, the commands:**

> `replace.py plan --host s1 --mode reachable|lost --candidate-host <inventory name> --old-fingerprint <8 hex> --peer <runner> --old-runner <runner> --candidate-runner <runner> --peer-probe-host <inventory host>`, then `candidate` (type `enroll s1-candidate`), `verify-candidate`, `retire` (type `retire s1`), `promote` (type `promote s1`), `verify-canonical`. `abort` (type `abort s1`) is available until `retire` starts; `recover` (type `recover s1`) after it, for a reachable source only. A lost source can only go forward. Every command prints the next one; re-run a step that failed or was interrupted. The run state is private: `${XDG_STATE_HOME:-~/.local/state}/tailnet-replace/`. The old device is never deleted or logged out by any step.

**Runbook section 11, replacement row:** `replace.py abort` before `retire` deletes only the candidate; `replace.py recover` after it restores the old device's name and tags from the snapshot and retires the candidate; neither deletes the old device; a lost source cannot be recovered.

**CLAUDE.md, a paragraph for the tailnet section:** `infra/tailnet/enroll/` holds the only code that mints Tailscale keys or changes device tags and names: `mint_key.py` (what `tailscale-enroll-playbook.yml` runs when no key file is given) and `replace.py` (the replacement workflow). Both are by-hand, refuse in CI (`CI`, `JENKINS_URL`, `BUILD_ID`, `GITHUB_ACTIONS`) and without a terminal, read the OAuth client secret from a 0600 file outside the repo, and never put a secret in argv, output or the state file. No Jenkinsfile, JCasC job, panel path, playbook run by `vps-deploy` or role may reference them; `tests/tailnet-enroll-gate.sh` (run by `tests/tailnet-gate.sh`) checks that, and `tests/tailnet-replace-lab.sh` is the by-hand rehearsal.

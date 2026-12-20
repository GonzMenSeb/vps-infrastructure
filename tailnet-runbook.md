# Tailnet runbook: s1 and w1

How private access to `s1` (production) and `w1` (the agent host) is declared, observed, enrolled, replaced and recovered. Everything here is generic: the repo is public, so real names, addresses, the tailnet name and account identifiers live only in `vault.yml`, in the controller's private files and in the operator's head. The map of the pieces is `infra/tailnet/README.md`; the rules a future change must keep are in `CLAUDE.md` ("Tailscale").

## 1. What a routine deploy does to Tailscale

`playbook.yml` runs `roles/tailscale` right after `base`. For `s1`, `infra/tailnet/hosts.yml` says `apply: observe`, so the role only reads: it runs the observer, prints one line and goes on.

```
tailscale: state=healthy reason=ok next_action=none mode=observe device=<8 hex> key=ok drift=[] warnings=[...]
```

| `state` | Meaning | Next safe action | A deploy changes anything? |
| --- | --- | --- | --- |
| `healthy` | enrolled, running, name, tags and owned preferences as declared | none | no |
| `drift` | an owned setting differs (the line lists which) | `fix_drift`: edit `hosts.yml` or adopt (section 4) | only owned preferences, only `apply: adopt` |
| `not_installed` | no `tailscale` binary | `install_package` | only with `tailscale_install` |
| `daemon_down` | binary present, daemon not answering | `restore_daemon`: `systemctl status tailscaled` | no |
| `new_host` | never enrolled (no node key) | `enroll_new_host` (section 6) | no |
| `key_expired` | enrolled before, node key expired | `reauthenticate_expired_key` (section 8) | no |
| `pending_approval` | waiting for admin device approval | `approve_device` in the admin console | no |
| `stopped` | enrolled but switched off | `start_tailscale` | no |
| `transient_outage` | control plane unreachable after 3 retries of 5 s | `wait_retry`; check the host's internet | no |
| `name_conflict` | holds `name-1` because another device owns the canonical name | `resolve_name_conflict` in the admin console | no |
| `identity_mismatch` | the device or the tailnet differs from its pin | `investigate_identity` | **no, and the play fails** |

It never logs out, removes, re-enrolls, retags or restarts anything, and never mints a key. `--skip-tags tailscale` or `-e tailscale_enabled=false` skips it if it ever gets in the way of an emergency deploy.

To look at s1 or w1 yourself, read-only, from the repo root with the vault password: `ansible-playbook playbook.yml --tags tailscale --check --limit s1`. For w1: `ansible-playbook tests/w1-tailscale-check.yml` (exits non-zero until it is enrolled, pinned and healthy).

## 2. Pin the identity (once per host, after the first healthy observation)

An unpinned host reports `identity_unpinned` and is never enforced. To pin it:

```
ansible-playbook playbook.yml --tags tailscale --limit s1 -e tailscale_expose_pin=true
ansible-vault edit vault.yml     # vault_tailscale_s1_node_id_sha256, vault_tailscale_tailnet_sha256
```

The values are hashes of the stable device ID and of the MagicDNS suffix. After they are set, a run on a machine that is not that device (a rebuilt or cloned server answering for the name, a wrong tailnet) fails with `identity_mismatch` before anything else happens. Replacing a host changes its pin: the replacement workflow prints the new value (section 7).

## 3. First merge: why s1 is untouched

The merge deploys s1 automatically. The role in `observe` mode runs only `command` tasks with `changed_when: false`; `tailscale_install`, `tailscale_enroll`, the unlock list and the pins default to nothing; s1's `hosts.yml` entry equals what is live. The proof is repeatable: `bash tests/tailnet-gate.sh` asserts the defaults, and the real playbook against s1 reports `state=healthy` and `changed=0` in check mode and in a real run (the PR records the run).

## 4. Adopting s1 in place (a separate step, brought to the owner)

Adoption means `apply: adopt` for s1 so the role converges owned preferences. It is not part of the first merge.

1. Run `ansible-playbook playbook.yml --tags tailscale --limit s1 --check -e tailscale_mode=adopt`. With the current `hosts.yml` the expected result is `changed=0`; any "tailscale set" line is a difference the file and the host disagree about. Resolve each in the file, not on the host.
2. Change `apply` to `adopt` in `hosts.yml` in a reviewed commit. A preference you did not list stays unowned.
3. Hostname, `ssh`, `accept_dns`, `shields_up` and exit node need a second key: name them in `tailscale_unlocked_settings` (a `host_vars/s1.yml` line, committed with the change that needs it) after a second login path is verified (section 9), and give the run an authorized peer, `-e tailscale_peer_probe_host=<inventory host that may reach s1 over the tailnet>` (`localhost` when the controller itself is a tailnet device). Without a peer the role refuses the change before touching anything; with one it applies the change, asks the peer to open a TCP connection to the host's canonical name, and stops the dead-man timer only when that succeeds. Because of that, a lockout-prone change cannot be applied by an unattended `vps-deploy`; do it from a controller that is on the tailnet.
4. Tags are not part of adoption. `tag:server` becomes `tag:production` only through the policy rollout (section 5) and the admin console, or by replacing the host.

What can go wrong and how it is contained: before the first `tailscale set` the role records the previous values and arms a dead-man timer (300 s) that restores them; after the change it re-observes, asks the authorized peer to reach the host, and restores the values itself if either fails; the timer is stopped only when both pass, and fires on its own if the controller dies first. Reverting later is the same file edit plus a deploy, or, on the host as root, `/usr/local/sbin/tailscale-prefs-rollback`.

## 5. Policy: who can reach what

The access model lives in `infra/tailnet/access.yml` and is applied only by the separate Terraform root `infra/tailnet/policy/` (see its README for the commands and the OAuth client it needs). Four kinds of host take part: `s1` (`tag:production`), `w1` (`tag:agent`), externally managed hosts such as a machine another organization administers (`tag:external`, not in `hosts.yml`) and the Capy integration (`tag:capy`, reaches `tag:production` and `tag:agent` only, one way). Until 2027-03-31 the first three also reach each other on tcp/22 as `ubuntu` (the server mesh, a dated exception in `access.yml`). The controller operator is the person at a terminal on the controller (the TTY guard of `make apply`); "API" below means the controller's all-scopes OAuth client, "console" the Tailscale admin console.

Order of operations after the change that adds `tag:external` merges. Each step is verified before the next; every step has its own way back.

| # | Step | Who | Check before the next step | Way back |
| --- | --- | --- | --- | --- |
| 1 | Merge. Nothing applies yet. After the deploy, `s1` reports `drift: tags` because `hosts.yml` already wants `tag:production`; that is expected until step 3 | maintainer | gate green; `drift: tags` only | revert the commit |
| 2 | Stage 1 apply, with the allow-all still in force: `make plan` and `make preflight` at the merged revision, read the masked diff, then `make apply APPROVE_PLAN_SHA256=<plan sha>` at the terminal, then `make record-applied`. Creates `tag:external`, the two new grants, the mesh and the new SSH rules, turns the admins rule from `check` into `accept`, and embeds the stage 1 tests. Removes nothing but the old admins SSH rule | plan, preflight, record: API; apply: operator at the terminal | `make diff` says no difference; `make preflight` passes | `make rollback` |
| 3 | Retag: `s1` to `tag:production`, `w1` to `tag:agent`, each externally managed host to `tag:external`. Set the tags on the device in the console (Machines, Edit ACL tags) or through the API; nothing on the host changes and nothing restarts. Do `w1` and the external hosts first, `s1` last | operator in the console, or API after a dry call | every device shows exactly its new tag (`tailscale status --json` shows it on each peer); `drift: tags` on `s1` clears within 5 minutes; the legacy allow-all still carries the traffic | set the old tag back (`tag:server` stays owned until stage 2) |
| 4 | Peer checks. From a personal device: `python3 infra/tailnet/peer-check.py --record ssh://ubuntu@s1` (ssh and session on `w1`), and by hand `ssh ubuntu@s1`, `ssh ubuntu@w1`, `ssh ubuntu@<external host>` from each other and from each external host, and `ssh root@...` refused everywhere. From the Capy machine: `ssh ubuntu@s1` over the tailnet, which after step 3 can only pass through `capy-ssh-production-user` | operator for the personal and external devices; Capy for its own route | every check recorded `ok` | none needed (read-only) |
| 5 | Stage 2 plan: in the private variables remove `adopted_live_policy_file` and set `rollout_stage = 2`, then `make plan` and `make preflight`. The diff must show only removals of the legacy rules and the adopted ones, the new tests (66 network, 48 SSH) and no new access. `evaluate.py` must print the READINESS line as ready | plan, preflight: API | the diff lists exactly: the allow-all grant (twice, adopted and generated), the three legacy SSH rules (two that allow `root`, and Capy's login to `tag:server`), the Funnel node attribute; nothing is added | edit the variables back |
| 6 | Stage 2 apply with `make apply APPROVE_PLAN_SHA256=<plan sha>`, a second terminal and the emergency access of section 9 ready, then run the checks of step 4 again at once, then `make record-applied` | apply: operator at the terminal; checks and record: API and operator | every check `ok`; `ssh root@...` refused | `make rollback`, then `make apply` of its plan (also at a terminal); if the controller is gone, restore the previous version from the admin console's policy history |

What stage 2 takes away, so nobody is surprised: the allow-all grant (every personal device could reach every host), root SSH to every host and to the user's own devices, the legacy SSH rule that let Capy log in to `tag:server`, and Funnel. Personal devices keep SSH to `tag:agent` and `tag:external` (and, through `group:admins`, to `tag:production`) but lose the unrestricted device-to-device access they had; add a reviewed grant if that matters. A host that still carries only `tag:server` after stage 2 is reachable by nobody, which is why step 3 comes first. A person who is in both groups holds the access of both, so no group-based deny test exists (see the policy README).

No Jenkinsfile, JCasC job, playbook, role or panel path can apply policy; `tests/tailnet-policy-gate.sh` checks that.

## 6. Enrolling a new host (w1, or a replacement)

Enrollment uses a single-use key: not reusable, not ephemeral, tagged with the tag the device must carry, expiring within the hour. The enrollment tooling (`infra/tailnet/enroll/mint_key.py`) mints it through a tag-restricted OAuth client: one with `auth_keys` (write) and `devices:core` (write) restricted to `tag:candidate`, `tag:production`, `tag:agent`, `tag:ci` and `tag:retired`, never `policy_file`, whose id and the path of a mode 0600 secret file sit in `~/.config/tailnet/enroll.env`, outside the repo and out of the vault, Jenkins and the panel; rotate it every 90 days. The exact steps and the reasoning are in `infra/tailnet/enroll/README.md`. The playbook mints one key (`-e tailscale_enroll_key_tag=tag:agent`, lifetime 600 s, at most 3600) and passes it to the host on stdin; check mode mints nothing. Without the OAuth client, generate one in the admin console (Settings, Keys, "Generate auth key") with those properties and write it to a private file: `(umask 077; cat > ~/.config/tailnet/w1.key)`, paste, Ctrl-D; pass it with `-e tailscale_enroll_key_file=~/.config/tailnet/w1.key` and delete the file afterwards. The playbook refuses a key file that is not mode 0600 and prints nothing of the key.

For w1 the stages are the agent_host stages' siblings. Always from tmux, with `ssh root@<w1 public address>` open in a second terminal, and each stage as `--check --diff` first, repeating every `-e` on the check:

```
ansible-playbook tests/w1-tailscale-preflight.yml
# T0 observe (read-only)
ansible-playbook w1-playbook.yml --tags tailscale -e tailscale_enabled=true --check --diff
# T1 install the package (only if the observation says not_installed)
ansible-playbook w1-playbook.yml --tags tailscale -e tailscale_enabled=true -e tailscale_mode=adopt -e tailscale_install=true
# T2 enroll (mints a single-use key on the controller, or reads one from a private file with -e tailscale_enroll_key_file=<file>, and hands it to the host on stdin)
ansible-playbook tailscale-enroll-playbook.yml -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll w1'" -e tailscale_enroll_key_tag=tag:agent --check
ansible-playbook tailscale-enroll-playbook.yml -e tailscale_enroll_hosts=w1 -e "tailscale_enroll_confirm='enroll w1'" -e tailscale_enroll_key_tag=tag:agent
# T3 pin the printed hashes in vault.yml (section 2), then
ansible-playbook tests/w1-tailscale-check.yml
ansible-playbook tests/w1-health-check.yml
```

If w1 is already enrolled, T0 reports `healthy` or `drift` and T1 and T2 do nothing (enrolling an enrolled host is refused as a no-op). T4 is adoption of preferences (section 4) and is only needed if T0 shows drift. A stage that fails leaves the host as it found it: the enrollment step either completes (`Running`) or the daemon stays `NeedsLogin`, and nothing is cloned.

w1's `hosts.yml` entry says `tag:agent` and `ssh.mode: openssh`: Tailscale SSH stays off so the `agent_host` OpenSSH policy is the one that applies on the tailnet address too. T0 shows what it really carries; if its tags differ, `drift: tags` is reported and nothing is changed.

## 7. Replacing a host (s1)

The workflow is `infra/tailnet/enroll/replace.py` (its README is the procedure), a resumable state machine whose state is private (`${XDG_STATE_HOME:-~/.local/state}/tailnet-replace/`):

```
replace.py plan --host s1 --mode reachable|lost --candidate-host <inventory name> --old-fingerprint <8 hex> \
  --peer <runner> --old-runner <runner> --candidate-runner <runner> --peer-probe-host <inventory host>
replace.py candidate          # type: enroll s1-candidate
replace.py verify-candidate
replace.py retire             # type: retire s1
replace.py promote            # type: promote s1
replace.py verify-canonical
```

`abort` (type `abort s1`) is available until `retire` starts; `recover` (type `recover s1`) after it, for a reachable source only. A lost source can only go forward. Every command prints the next one; re-run a step that failed or was interrupted. The identity of the old host is always checked against its pin first; the candidate is enrolled under a temporary name with `tag:candidate` (reachable by administrators only), verified from a peer, the old device is moved to `tag:retired` and renamed so the canonical name is free (never deleted, expired or logged out when it is reachable), and only then is the candidate promoted and the canonical name verified to reach the new device ID. Node state is never copied. It is callable from the migration flow (#42): run `plan`, `candidate` and `verify-candidate` while the old host still serves, and `retire`, `promote`, `verify-canonical` as the cutover step; afterwards put the new pin in `vault.yml` and re-point anything that used a fixed tailnet address (the new device gets a new one; the private inventory lists such consumers, the plan prints their count).

## 8. Key expiry

A node key that expires drops the host from the tailnet: Capy's route, the panel's peer checks and any peer connection stop at once, while public OpenSSH keeps working. s1's key was measured on 2026-12-20 with about 142 days left (the default 180-day lifetime, expiry enabled on a tagged node), so it expires around the middle of May 2027.

* Detect: `state=key_expired`; the key state `warn`/`critical` in the deploy line before that (thresholds `warn_days: 30`, `critical_days: 7` in `hosts.yml`); the `TailnetKeyExpiring` alert once the monitoring pull request is deployed.
* Prevent (preferred): in the admin console open the machine, choose "Disable key expiry", then set `key.expiry: disabled` for that host in `hosts.yml`. No host action, nothing restarts. The role reports `drift: key_expiry` until the console and the file agree.
* Renew before expiry if expiry is kept: re-authenticate the same device with a single-use key from the enrollment tooling (`tailscale up --force-reauth --auth-key=file:/dev/stdin`, plus the host's current non-default flags, as root on the host). Expected to keep the device ID; check the 8-hex `device=` fingerprint before and after, and update the pin if it changed. This path was not rehearsed on a real tailnet (the Headscale lab cannot reproduce re-authentication of a tagged node): rehearse it on a disposable node first.
* Already expired: the host is `key_expired`. Do not enroll again. Use the emergency access below, then renew as above or replace the host.

## 9. Emergency access that does not depend on Tailscale, the panel or the pipeline

Nothing in this chain uses the tailnet, the admin panel or Jenkins:

1. Public OpenSSH as `ubuntu` with your key (password login is off on every host): `ssh ubuntu@<address from vault_main_vps_ip>` for s1, `vault_w1_ip` for w1. `ansible.cfg` and the playbooks reach hosts this way; the tailnet is never the deploy channel.
2. Run the playbooks by hand from a laptop that holds `.vault_pass`: `ansible-playbook playbook.yml --tags <role>`; the panel and `vps-deploy` are conveniences, not requirements.
3. The provider console or rescue mode (the OVH manager for s1; the w1 provider VNC and root console password are in `vault.yml`) when SSH itself is unreachable.
4. To take Tailscale out of the picture on a host, as root on it: `systemctl disable --now tailscaled`. This does not remove the device from the tailnet and is reversible with `systemctl enable --now tailscaled`.
5. Policy is recovered with `make rollback` on the controller, or from the policy history in the admin console.

Before any preference change that can cut the tailnet route (section 4), prove step 1 from a second terminal first; the w1 preflight does it for you.

## 10. Verifying from another device

**Monitoring.** `tailscale_reporting_enabled` is on for s1 (host_vars) and off elsewhere. A timer (`tailnet-report.timer`,
300 s) writes `/var/lib/node_exporter/textfile/tailnet.prom`: the observed state of this host (one-hot over the lifecycle
states), identity match, key expiry and policy thresholds, owned-setting drift and the results of the timer checks
(`identity`, `reachability`, `key_expiry`). Alerts: `TailnetKeyExpiring`, `TailnetKeyExpiryCritical`,
`TailnetNodeNotHealthy`, `TailnetIdentityMismatch`, `TailnetObservationStale`, `TailnetCheckFailing`, `TailnetCheckStale`.
A stale observation (older than 900 s) is not a failure: check `tailnet-report.timer` and node_exporter first.
`skipped` is not a failure either: it names a missing prerequisite (usually a missing pin).

**Operator checks.** From a tailnet client run `python3 infra/tailnet/peer-check.py --record ssh://<login user>@s1`. It
checks that the intended account logs in and `root` is refused (`ssh`), that a disposable tmux session survives a
disconnect (`session`, w1) and, with `--pin w1=<8 hex>`, that the canonical name resolves to the pinned device
(`identity`). Results are recorded through `sudo -n /usr/local/sbin/tailnet-check-record` on s1 and appear as
`tailnet_check_*{source="operator"}`. Re-run after any change to ssh, the access policy or the host.

**identity_mismatch from a check.** If `s1-sees-w1` fails with `identity_mismatch`, another device holds the canonical
name of the pinned host: do not enrol, rename or re-authenticate anything; compare `node_id_fp` with the vault pin,
find the device in the admin console and follow the identity procedure.

**Rollback.** `systemctl disable --now tailnet-report.timer`, remove `/etc/systemd/system/tailnet-report.*`,
`/usr/local/lib/tailnet`, `/etc/tailnet`, `/usr/local/sbin/tailnet-check-record`, `/etc/sudoers.d/tailnet-check-record` and
the two `.prom` files, `systemctl daemon-reload`, then `tailscale_reporting_enabled: false` in `host_vars/s1.yml`.

* By hand, from any authorized peer: `ssh ubuntu@<name>` must work and `ssh root@<name>` must be refused; on w1, start `tmux`, disconnect, reconnect and attach to the same session. The metric dictionary and the stale, failed, skipped and untested semantics are in `infra/tailnet/MONITORING.md`.

## 11. Rollback by component

| Component | Rollback |
| --- | --- |
| The role everywhere | `tailscale_enabled: false` in `host_vars/<host>.yml` (or `--skip-tags tailscale` for one run). Observe mode installed nothing |
| Preferences changed by adopt | on the host as root `/usr/local/sbin/tailscale-prefs-rollback` (automatic after 300 s if a run was cut off), then fix `hosts.yml` |
| Package installed by the role | `apt-get remove tailscale`, remove `/etc/apt/sources.list.d/tailscale.list`; not applicable on s1 |
| A bad enrollment | the new device is the only thing created: remove it in the admin console; the host returns to `new_host` after `tailscale logout` run by you as root, never by a role |
| Policy | `make rollback`, or the admin console's policy history |
| Replacement | `replace.py abort` before `retire` deletes only the candidate; `replace.py recover` after it restores the old device's name and tags from the snapshot and retires the candidate; neither deletes the old device; a lost source cannot be recovered, only completed |
| Monitoring and peer checks | `tailscale_reporting_enabled: false`, then `systemctl disable --now tailnet-report.timer` on the host |

## 12. The admin panel's Tailnet page

The panel (Tailnet in the sidebar) is a view and a request form over the files in `infra/tailnet/`; it keeps no copy of the desired state and holds no Tailscale credential. `roles/panel` renders `/opt/panel/tailnet.json` (the two YAML files, the git revision and the sha256 of `access.yml`) on every `vps-deploy`; the page reads the observations from Prometheus (`tailnet_*`) and nothing else.

What a change does:

* **Host preference that cannot change who reaches the host** (tailnet DNS, key-expiry thresholds): reviewed in the panel, then the `panel-tailnet` job commits the allowlisted keys of `hosts.yml` to `main` and `vps-deploy` applies them.
* **Host setting that can** (name, approved tags, Tailscale SSH mode, shields up): the job pushes the branch `panel/tailnet-<id>`; you open a pull request and merge it on GitHub (CODEOWNERS applies), and the next `vps-deploy` after the merge applies it. The panel shows queued, merged (waiting for a deploy that includes it), applied and verified. `apply` is never editable. On an `apply: observe` host (s1 and w1 today) either route only changes what is shown as desired: the change ends as "applied, observe mode" and the host reports drift until it is adopted. Tags are verified, never applied by a deploy: a tag change shows drift until the device is promoted from the controller.
* **Access rule** (add or revoke a grant or an SSH rule): the job runs `bash tests/tailnet-policy-offline.sh` on the edit and pushes the branch `panel/tailnet-<id>`, never `main`; the same checks run for a host proposal. That script is the terraform-free part of `tests/tailnet-policy-gate.sh` (evaluator at both stages with every test case, negative fixtures, unit tests, isolation, hygiene, syntax, desired-state check). Terraform fmt, validate and test, the render parity and the control-plane preflight stay on the controller (`make plan`, `make preflight`), which runs them before any apply, so Jenkins needs no terraform. You open a pull request from the branch and merge it on GitHub. Merging does not apply: run the normal apply on the controller and `make record-applied`. The panel then shows queued, merged, applied (the recorded `access_sha256` equals the one of `access.yml` at `main`) and verified (every operator check recorded after the apply passed). A rollback apply is not recorded.
* Enrollment, replacement and key renewal are shown as state and a next safe step. The panel never runs them; the commands are sections 6, 7 and 8 above.

Production writes ship **off** (`panel_tailnet_writes: 0`, env `TAILNET_WRITES`): reviews work, submitting is refused and audited. Turn them on only after the rehearsal below passed, with `panel_tailnet_writes: 1` in a committed `host_vars/s1.yml` line.

Rehearsal before enabling writes (disposable infrastructure only): `bun tests/dev/fixture-upstreams.ts` in `panel/` starts the panel against a fake Jenkins job, a fake GitHub compare endpoint, a fake observer and a fake controller; `bun test tests/tailnet-flow.test.ts` drives the whole flow (review, submit, queued, merged, applied, verified, and the failure paths). The Headscale lab (`tests/tailscale-lab.sh`) covers the host side.

If the panel is unreachable: nothing depends on it. Use section 9 for access; to undo a change, revert its commit in the repository (the audit trail in the panel, or `git log --grep panel:` shows `panel: tailnet <host> ...` and `panel: tailnet proposal <id>` commits and the actor), run `vps-deploy` for a host preference, or the normal apply and `make record-applied` for access rules. The page is rebuilt from the repository and Prometheus when the panel returns.

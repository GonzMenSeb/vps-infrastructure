# Tailnet monitoring: peer checks, observed state and the last verified result

Written for #43 section 5 and the admin panel (#45). Everything here is synthetic and generic: the repo is public, so no
device name, address, tailnet name, account or key appears in a metric, a test or this file. Hosts are the aliases of
`hosts.yml` (`s1`, `w1`), documentation addresses are the only addresses used.

## What is exposed

Two textfile-collector files, both written atomically (`mktemp` in the same directory, then `mv`) and both read by
node_exporter, so they reach Prometheus through the pipeline that already carries `agent_host_setting_ok`:

| File | Writer | Content |
| --- | --- | --- |
| `/var/lib/node_exporter/textfile/tailnet.prom` | `tailnet-report.timer` every 300 s (root, `tailnet_report.py`) | the observation of this host, the key policy thresholds and the timer checks of this host |
| `/var/lib/node_exporter/textfile/tailnet_recorded.prom` | `/usr/local/sbin/tailnet-check-record` (root, through `sudo -n`, on the panel host only) | the results an authorized client recorded, labelled `source="operator"`, and the last apply of the access policy (`tailnet_policy_applied_*`, no `source`) |

`host` is added by the pipeline (node_exporter scrape on `s1`, Alloy on `w1`); it is not in the files. On the recorded
file, `host` is the host that recorded the result (the panel host `s1`), not the target.

The reporter is read-only toward Tailscale: it runs `tailscale version`, `status --json`, `debug prefs` and `ping`, and
nothing else. It never restarts `tailscaled`, holds no key and contacts nothing but the local daemon and the peers it
pings. Reporting is opt-in: `tailscale_reporting_enabled` is `false` in the role and `true` in `host_vars/s1.yml` only; a
host that does not opt in is unchanged (the lab proves nothing is written). w1 opts in by hand with
`-e tailscale_reporting_enabled=true`.

## Metric dictionary

Label values are short names from `hosts.yml`, check ids and the 8-hex device fingerprint `node_id_fp` (the first 8 hex
characters of `sha256(device ID)`, the same prefix as the vault pin). They never contain a MagicDNS name, an address, a
key, a node ID or the tailnet name; the alphabet is `[A-Za-z0-9:_.,+-]`.

### `tailnet.prom`: the observation

| Series | Meaning |
| --- | --- |
| `tailnet_observed_timestamp_seconds` | epoch of the observation (the freshness clock) |
| `tailnet_observed_state{state}` | one-hot over the 12 states (`healthy drift not_installed daemon_down new_host key_expired pending_approval stopped transient_outage name_conflict identity_mismatch unknown`); exactly one is 1 |
| `tailnet_next_action_info{action}` | the next safe action for the state (`none fix_drift install_package restore_daemon enroll_new_host reauthenticate_expired_key approve_device start_tailscale wait_retry resolve_name_conflict investigate_identity`) |
| `tailnet_node_info{backend,version,ssh_mode}` | backend (`none` when there is no daemon answer), client version, observed ssh mode (`unknown` when not observable) |
| `tailnet_identity_info{node_id_fp,pinned}` | fingerprint (`none` before enrollment); `pinned="1"` when the device or tailnet pin exists |
| `tailnet_identity_ok` | 1 when every present pin (device and tailnet) matches, 0 when one does not; absent while unpinned |
| `tailnet_key_expiry_seconds` | seconds to key expiry, negative once expired; absent when the key does not expire |
| `tailnet_key_expiry_warn_seconds`, `tailnet_key_expiry_critical_seconds` | the host's key policy (`warn_days`, `critical_days` of `hosts.yml`) in seconds, so alerts honour per-host policy |
| `tailnet_setting_ok{setting}` | 1 equal, 0 drift; owned settings only, and absent when the observed value cannot be read |
| `tailnet_setting_info{setting,desired,observed}` | every setting; `desired="unowned"` for a key the file does not own, `observed="unknown"` when unreadable, `none` for empty values, booleans `true`/`false`, tags sorted and comma-joined; `advertise_routes` is shown as `none` or `<n>_routes`, never as addresses |
| `tailnet_peers{kind}` | `visible` and `online` counts, only while the backend is `Running`; never names |
| `tailnet_health_warnings` | count of daemon health warnings, whenever the daemon answers |

Settings ids are the frozen ten: `hostname tags ssh_mode accept_dns accept_routes advertise_routes advertise_exit_node exit_node shields_up key_expiry`.

### The check series (both files)

All five carry `check`, `target` and `type`; the recorded file adds `source="operator"`.

| Series | Meaning |
| --- | --- |
| `tailnet_check_ok` | 1 when the latest run succeeded, 0 when it did not |
| `tailnet_check_last_run_timestamp_seconds` | epoch of the latest run, whatever its outcome |
| `tailnet_check_last_ok_timestamp_seconds` | epoch of the last success; absent if it never succeeded |
| `tailnet_check_info{reason}` | why: `ok timeout unreachable identity_mismatch ssh_refused root_allowed session_lost skipped key_expiring` |
| `tailnet_check_max_age_seconds` | seconds after which a result is stale (`max_age` of the check) |

Checks the timer runs on the source host: `identity` (the target's canonical short name resolves in the local netmap to a
peer whose fingerprint equals the target's pinned fingerprint), `reachability` (`tailscale ping --c 1 --timeout=5s <short
name>`, ok only on a `pong`), `key_expiry` (this host's own key is outside the warn window; a key without expiry is ok;
`target` is the host itself). Checks a client runs and records: `ssh`, `session` and, from the client, `identity`.

Reasons: `unreachable` is any reachability run without a pong, or an identity check whose name resolves to nobody;
`timeout` is a command that hit its deadline (ssh connect timeout, a hung `tailscale ping`); `identity_mismatch` is a
different device holding the name, or an ssh host key that does not verify; `ssh_refused` is a login that did not give the
intended account; `root_allowed` is a root login that was accepted; `session_lost` is a disposable session that did not
survive a disconnect; `key_expiring` is a key inside its warn window or expired; `skipped` is a check whose own
prerequisites are missing (no pin for the target, no running daemon, no ssh client).

## Freshness, stale, failed, untested, skipped

A **host** is stale when `now - tailnet_observed_timestamp_seconds > 900` (three intervals); the panel greys its last
state with the age and shows the next action `check_host_reporting`, and never shows `healthy` for it. No `tailnet_*`
series at all is "not reporting". `TailnetObservationStale` fires on the same 900 s.

A **check** has five panel states, decided only by the timestamps and the reason, never by `ok` alone:

| Shown as | Condition |
| --- | --- |
| untested | the check exists in desired state (or a rule permits the path) and there is no series |
| stale | `now - last_run > max_age`, whatever `ok` said; show the age and `last_ok` if present |
| skipped | fresh and `reason="skipped"` (`ok` is 0): neither verified nor failed; show "not run" and the missing prerequisite |
| verified | fresh and `ok=1` |
| failed (confirmed) | fresh, `ok=0` and `reason != "skipped"`; the reason is the actionable text |

Contract note: the v1 table had four states; `skipped` is the fifth, so that an unpinned or non-running host does not
show confirmed failures. `tests/tailnet-report-test.py` carries `panel_state()` as an executable reference of this table.

Alerts (`roles/monitoring/templates/prometheus-rules.yml.j2`, group `tailnet`; every expression carries the 900 s
freshness guard where it reads state): `TailnetKeyExpiring` (below the host's warn threshold, 15 m, warning),
`TailnetKeyExpiryCritical` (below the critical threshold or expired, 5 m, critical), `TailnetNodeNotHealthy` (a fresh state
other than `healthy`/`drift` for 10 m, warning), `TailnetIdentityMismatch` (`tailnet_identity_ok == 0`, immediate,
critical), `TailnetObservationStale` (900 s, 5 m, warning), `TailnetCheckFailing` (fresh `ok == 0` with a reason other than
`skipped`, 10 m, warning), `TailnetCheckStale` (older than its own `max_age`, 10 m, info). Freshness of a check is read from
`tailnet_check_max_age_seconds`, so each check keeps its own policy. `tests/fixtures/tailnet/rules-test.yml` proves every
expression with `promtool test rules`, positive and negative cases.

## The record wrapper

`/usr/local/sbin/tailnet-check-record` is installed on the panel host only (`tailscale_reporting_record_host`, default
`s1`). A client pipes one JSON object on stdin through `ssh <login user>@<panel host> sudo -n /usr/local/sbin/tailnet-check-record`:

```json
{"schema": 1, "kind": "check", "check": "operator-ssh-w1", "type": "ssh", "target": "w1", "ok": true, "reason": "ok", "ran_at": 1766200000}
```

A second kind records that the protected policy apply ran (`make record-applied` in `infra/tailnet/policy/`):

```json
{"schema": 1, "kind": "policy_applied", "revision": "41e7e9d", "applied_at": 1766200000, "access_sha256": "<64 lowercase hex>"}
```

It accepts no argument and nothing else on stdin: at most 2048 bytes, UTF-8, exactly the keys of one kind with no duplicates
(eight for `check`, five for `policy_applied`), `schema` the integer 1, `kind` `check` or `policy_applied` and nothing else.
For `check`: `ok` a real boolean, `ran_at` an integer; `check`, `type` and `target` must match a
line of `/etc/tailnet/check-ids` (rendered from `hosts.yml`: one line `id type target max_age` per check whose source is
`operator`), the reason must be in the vocabulary and agree with `ok` (`ok` iff `reason == "ok"`), `ran_at` may be at most
300 s ahead of the host's clock and not older than the result already recorded for that check. For `policy_applied`:
`revision` 7 to 40 lowercase hex characters, `access_sha256` exactly 64 lowercase hex characters (the hash of
`infra/tailnet/access.yml` at that revision), `applied_at` a positive integer at most 300 s ahead of the host's clock; it
may not be older than the apply already recorded, and the same time with a different revision or hash is refused, while
the identical record is accepted and changes nothing. It exits 0 and prints
`recorded`, or exits 2 (rejected, one line on stderr, nothing echoed back) or 3 (cannot write). The only file it replaces
is `tailnet_recorded.prom` (written through a temp file in the same directory and `mv`, with the mode set on the open descriptor; on the real hosts node_exporter owns that directory, so both writers read the previous file only if it is a regular file, never through a symlink, and at most 1 MiB); each kind keeps what the other recorded.
Results of other checks are kept, ids no longer in the allowlist are dropped on the next check record,
and `last_ok` survives a failing record. The policy record needs no allowlist line and adds exactly two series, with no
`source` label and nothing else:

```
tailnet_policy_applied_info{revision="41e7e9d",access_sha256="<64 hex>"} 1
tailnet_policy_applied_timestamp_seconds 1766200000
```

They exist only after the first recorded apply and are replaced as a pair by the next one (one `_info` series at a time).
The sudoers drop-in (`/etc/sudoers.d/tailnet-check-record`, 0440, validated by
`visudo -cf`) is exactly `<login user> ALL=(root) NOPASSWD: /usr/local/sbin/tailnet-check-record ""`: one command, no
argument.

`infra/tailnet/peer-check.py` (stdlib only) is the client: it reads the operator checks from `hosts.yml`, refuses a target
that is not a managed host, runs `ssh` (intended account logs in, `root` is refused), `session` (a disposable tmux session
under a random name survives a disconnect, always killed in a `finally`) and `identity` (client side, with
`--pin HOST=<8 hex>`), prints one record per line on stdout and, with `--record ssh://USER@HOST`, pipes each to the wrapper.
Run it from a tailnet client, for example `python3 infra/tailnet/peer-check.py --record ssh://ubuntu@s1`. Exit 0 all
passed, 1 a check failed or was skipped, 2 bad usage, 3 a result could not be recorded. A client whose clock is more than
300 s ahead of the panel host is rejected: fix the clock.

## Enabling and rolling back

Enable on s1: merge, then the normal `vps-deploy` (the role is already in `playbook.yml`; `host_vars/s1.yml` carries
`tailscale_reporting_enabled: true`). Re-apply only the stage with `ansible-playbook playbook.yml --tags tailscale_reporting`
(after `--check --diff`). Enable on w1 by hand: `ansible-playbook w1-playbook.yml --tags tailscale_reporting -e tailscale_reporting_enabled=true -e tailscale_enabled=true --check --diff`, then the real run, then `tests/w1-health-check.yml`.
Pins are optional: without `vault_tailscale_<host>_node_id_sha256` the identity is reported unpinned and identity checks
read `skipped`; with them, `desired.json` only ever carries the 8-hex fingerprints.

Rollback, in this order: `systemctl disable --now tailnet-report.timer`; remove `/etc/systemd/system/tailnet-report.{service,timer}`,
`/usr/local/lib/tailnet`, `/etc/tailnet`, `/usr/local/sbin/tailnet-check-record`, `/etc/sudoers.d/tailnet-check-record`,
`/var/lib/node_exporter/textfile/tailnet.prom` and `tailnet_recorded.prom` (and any `.tailnet.*` leftover);
`systemctl daemon-reload`; then set `tailscale_reporting_enabled: false` in `host_vars/s1.yml` (the role then stops
managing the files and does not remove them). The alert rules need no rollback: without series they never fire.

## What the lab proves, and what needs a live step

`bash tests/tailnet-report-gate.sh` (offline, docker optional) proves: the reporter's exact textfile for every state
(golden files), the series that must be absent, check semantics, stale against failed, no identifier in any output, the
atomic write, every rejection of the record wrapper, `peer-check.py` against a fake ssh/tmux/sudo, the template rendering
(fingerprints only, per-host checks, allowlist, units, sudoers), the wiring, the read-only code, the alert expressions
(`promtool check rules` and `test rules`) and that node_exporter's textfile collector and `promtool check metrics` accept
the files together.

`bash tests/tailnet-report-lab.sh` (by hand, docker, Headscale) additionally proves, with real `tailscaled` daemons: the
opt-out host is unchanged; the second role run with reporting on is `changed=0`, also in check mode; healthy, drift,
new host, expired key, name conflict, identity mismatch (wrong pin) and a transient outage (control server paused) each
produce the right series; a second device that takes the canonical name of the pinned target fails the identity check
with `identity_mismatch` while reachability still passes; a target that stops answering fails reachability with
`unreachable`; `peer-check.py` over the tailnet with a real sshd and tmux (ssh ok, `root_allowed`, session ok,
`session_lost`, `timeout`, client-side identity) recording through the real wrapper under `sudo` as a user whose only
sudo right is the drop-in; every sudo refusal (other command, argument, option, empty argument, other user); and the
daemon, device identity and preferences unchanged by all of it.

Not proven offline, and needing a live step on the real hosts: that systemd runs `tailnet-report.service` under its
sandbox (`ProtectSystem=strict`, `NoNewPrivileges`) and the timer fires every 300 s (the lab runs the script directly:
there is no systemd in the containers); that Prometheus and Alloy carry the files with the `host` label and that the
rules evaluate on live data; the panel's reading of any of it; the real sudoers policy of the hosts (on a host where the
login user already has `NOPASSWD:ALL` the drop-in grants nothing extra); and the live behaviour of `tailscale ping` by
short name against the real tailnet (only Headscale was used). First live check after enabling s1:
`systemctl list-timers tailnet-report.timer`, `systemctl status tailnet-report.service`, `cat /var/lib/node_exporter/textfile/tailnet.prom`,
then `tests/health-check.yml`.

## For the runbook

Text blocks for the parent to merge into `tailnet-runbook.md` and `CLAUDE.md`. They are not edited here.

### Block for tailnet-runbook.md: monitoring and peer checks

> **Monitoring.** `tailscale_reporting_enabled` is on for s1 (host_vars) and off elsewhere. A timer (`tailnet-report.timer`,
> 300 s) writes `/var/lib/node_exporter/textfile/tailnet.prom`: the observed state of this host (one-hot over the lifecycle
> states), identity match, key expiry and policy thresholds, owned-setting drift and the results of the timer checks
> (`identity`, `reachability`, `key_expiry`). Alerts: `TailnetKeyExpiring`, `TailnetKeyExpiryCritical`,
> `TailnetNodeNotHealthy`, `TailnetIdentityMismatch`, `TailnetObservationStale`, `TailnetCheckFailing`, `TailnetCheckStale`.
> A stale observation (older than 900 s) is not a failure: check `tailnet-report.timer` and node_exporter first.
> `skipped` is not a failure either: it names a missing prerequisite (usually a missing pin).
>
> **Operator checks.** From a tailnet client run `python3 infra/tailnet/peer-check.py --record ssh://<login user>@s1`. It
> checks that the intended account logs in and `root` is refused (`ssh`), that a disposable tmux session survives a
> disconnect (`session`, w1) and, with `--pin w1=<8 hex>`, that the canonical name resolves to the pinned device
> (`identity`). Results are recorded through `sudo -n /usr/local/sbin/tailnet-check-record` on s1 and appear as
> `tailnet_check_*{source="operator"}`. Re-run after any change to ssh, the access policy or the host.
>
> **identity_mismatch from a check.** If `s1-sees-w1` fails with `identity_mismatch`, another device holds the canonical
> name of the pinned host: do not enrol, rename or re-authenticate anything; compare `node_id_fp` with the vault pin,
> find the device in the admin console and follow the identity procedure.
>
> **Rollback.** `systemctl disable --now tailnet-report.timer`, remove `/etc/systemd/system/tailnet-report.*`,
> `/usr/local/lib/tailnet`, `/etc/tailnet`, `/usr/local/sbin/tailnet-check-record`, `/etc/sudoers.d/tailnet-check-record` and
> the two `.prom` files, `systemctl daemon-reload`, then `tailscale_reporting_enabled: false` in `host_vars/s1.yml`.

### Block for CLAUDE.md: Observability, tailnet reporting

> **Tailnet reporting.** `roles/tailscale/tasks/reporting.yml` (stage tag `tailscale_reporting`, opt-in by
> `tailscale_reporting_enabled`, true in `host_vars/s1.yml` only, w1 by `-e`) installs `tailnet-report.timer` (300 s,
> `RandomizedDelaySec=10s`, `Persistent=false`) that runs `/usr/local/lib/tailnet/tailnet_report.py` as root and replaces
> `tailnet.prom` atomically beside the other textfile series; the observer is the role's own `tailnet_observe.py`, copied.
> The stage is read-only toward Tailscale (`version`, `status --json`, `debug prefs`, `ping` only), never restarts
> `tailscaled`, has no handlers (live state converges in tasks tagged `tailscale_live`, which the lab skips) and writes
> nothing on a host that does not opt in. Label values never carry a name, address, key, node ID or tailnet name: only
> short host names, check ids and the 8-hex `node_id_fp`; `desired.json` (0644) carries pins as 8-hex fingerprints only.
> Check results carry `last_run`, `last_ok` and `max_age` so a stale result (older than its `max_age`) is never shown as
> failed, and `reason="skipped"` is never a failure. `tailnet-check-record` (panel host only, sudoers drop-in allowing
> exactly that command with no argument) is the only way an operator result enters Prometheus, and it only rewrites
> `tailnet_recorded.prom`. `bash tests/tailnet-report-gate.sh` is its pre-merge bar (run by `tests/tailnet-gate.sh`);
> `bash tests/tailnet-report-lab.sh` is the by-hand lab.

# Tailnet policy root

This directory manages the Tailscale tailnet policy: tag owners, network grants, Tailscale SSH rules, and the policy tests that the control plane runs before it accepts a change. The desired access is one file, `../access.yml`. Terraform renders it into the policy and validates it; `make apply` writes it with a conditional API call (see "Why the write does not go through Terraform").

It is a separate root on purpose. Host provisioning and routine deployments must never be able to change who can reach what, so nothing in CI, Jenkins, the playbooks, the roles or the panel references this directory. `tests/test-isolation.sh` greps for that and fails if one appears. The only things the panel and CI may do are read `access.yml` and push a proposal branch that a person reviews and merges. Merging does not apply anything.

## What is where

| Path | What it is |
| --- | --- |
| `../access.yml` | The single desired-access source: groups (no members), tag catalog, grants, SSH rules, legacy rules, exceptions and policy tests |
| `main.tf`, `variables.tf`, `outputs.tf`, `versions.tf` | The Terraform root. One `tailscale_acl`, generated from `access.yml`, used for render, validation, the plan and the imported state (never for the write). Provider pinned and `.terraform.lock.hcl` committed |
| `tools/tailnet_policy.py` | The one normalizer behind `evaluate.py`, `explain.py` and `render_policy.py` |
| `tools/evaluate.py` | Offline evaluator: runs every test case and the structural checks. Exit 1 on any failure |
| `tools/explain.py` | Which rules permit a connection, as JSON (the panel's semantics) |
| `tools/render_policy.py` | Prints the policy JSON from `access.yml` and a members file |
| `scripts/` | Plan binding, guarded conditional apply, preflight, snapshot, export, rollback and record scripts. Python goes through `scripts/python.sh` (the Ansible interpreter, falling back to `python3`; PyYAML is the only dependency) |
| `tests/` | `terraform test` files (mocked provider), unit tests, the guard, plan and preflight tests and a real-provider integration test, all against a fake API that enforces ETag and `If-Match` |
| `private.auto.tfvars.example` | Shape of the private variables. The real file is gitignored |
| `backend_override.tf.example` | Optional remote state backend |

`bash tests/tailnet-policy-gate.sh` at the repository root is the offline pre-merge bar.

## Access model

`access.yml` encodes the target matrix from issue 43:

- `group:operators` (interactive clients of the personal user) reach `tag:agent` on tcp/22 and log in with Tailscale SSH as `ubuntu`.
- `group:operators` also reach `tag:external` on tcp/22 and log in as any account but root (Tailscale SSH `autogroup:nonroot`).
- `group:admins` is the group for production administration. It reaches `tag:production` (an `accept` SSH rule, no re-authentication) and `tag:candidate`. The personal user is the only member of both groups, so that one login holds the access of both.
- `tag:agent` reaches nothing by default, except the temporary server mesh below. To give a worker a named dependency, add a grant to a dedicated tag in a reviewed change, for example a grant from `tag:agent` to a tag such as `tag:example-dependency` on tcp/443, with its own accept and deny tests. The evaluator rejects any rule that gives `tag:agent` a path to `tag:production` or to a personal group unless an unexpired exception licenses it, and the only such exception is the server mesh.
- `tag:production` makes no outbound connections by default, except the temporary server mesh below.
- `tag:external` (role `external`) is for hosts these playbooks do not manage, such as a machine another organization administers. It is never listed in `hosts.yml`. Only `group:operators` reach it, on tcp/22. It reaches nothing by default: the evaluator rejects any rule that gives it a path to `tag:ci`, `tag:candidate`, an integration tag, a personal group or itself, and any rule that gives `tag:agent`, `tag:production`, `tag:ci` or an integration tag (so Capy) a path to it. Both lists have a single exception, the server mesh.
- `tag:agent-capable` (role `capability`) is a marker for hosts fit to run agentic work. A host holds it beside its role tag (`w1` carries `tag:agent` and `tag:agent-capable`; the externally managed hosts that are fit for it carry `tag:external` and `tag:agent-capable`). It grants nothing and is never a source or a destination: `evaluate.py` rejects any grant or SSH rule that names a capability tag (`capability-in-rule`), and an exception cannot license one. A device holding it gets exactly the paths of its role tag; the unit tests prove that for the agent, external and production roles.
- The server mesh is a temporary, dated exception (`server-mesh-ssh` and `server-mesh-ssh-user`, expiring 2027-03-31): `tag:production`, `tag:agent` and `tag:external` each reach each of the others, and themselves, on tcp/22, with Tailscale SSH as `ubuntu` only and never root. The evaluator's forbidden-flow checks stay on; they accept those two rules only while the exceptions are unexpired. On 2027-04-01 `evaluate.py` and the gate fail with `exception-expired` plus the flow errors until the mesh is deleted from `access.yml`. Capy (`tag:capy`) is not in the mesh; it reaches `tag:production` and `tag:agent` only, through its own rules.
- `tag:ci` reaches `tag:production` on tcp/22 only.
- `tag:candidate` (replacement candidates) is reachable only by `group:admins` and reaches nothing.
- `tag:retired` is where the replacement workflow moves an old device. It has no grants and no SSH rules: it reaches nothing, and nothing, not even `group:admins`, reaches it. The evaluator rejects any rule that gives it a path in either direction.
- Routine access never implies root: no SSH rule lists `root` or `*`, and every SSH rule needs an `ssh_deny` test for `root`.
- `tag:capy` is a permanent integration tag (role `integration`) for the Capy integration. It reaches `tag:production` and `tag:agent` on tcp/22 and logs in with Tailscale SSH as `ubuntu`, one way: nothing reaches it, and it reaches nothing else (not the externally managed hosts, not any personal device, not `tag:ci`, `tag:candidate` or `tag:retired`). The four rules (`capy-to-production-ssh`, `capy-ssh-production-user`, `capy-to-agent-ssh`, `capy-ssh-agent-user`) are documented exceptions, one per rule, that expire on 2027-06-30: any rule that uses an integration tag needs an unexpired one, and `evaluate.py` fails when it lapses.
- `tag:server` is a legacy tag (`legacy: true`) for what `s1` carries today. `legacy_rules` holds a synthetic allow-all, and the second rollout stage removes it.
- The enrollment and replacement workflow uses `tag:candidate` (a new device, reachable only by `group:admins`) and `tag:retired` (an old device, reaching and reachable by nothing). Changing the tags of a live host is never done by Ansible: it happens only through that workflow or the admin API, and the roles only verify tags.

Tests are in four lists: `accept`, `deny`, `ssh_accept`, `ssh_deny`. Each case may carry `from_stage: 2`, which means it is asserted and embedded only from rollout stage 2. Every negative network test needs that, because the stage 1 allow-all makes any deny false until the legacy rules are gone. SSH tests are the same at both stages. An `ssh_accept` case may carry `action: check` to match a `check` rule.

Model limits, so nobody over-reads a green run:

- Group membership is private, so the evaluator assumes any two groups can share a member. A person in both groups, or a device carrying two tags, gets the union of both, and a group-sourced deny test holds only if no group can reach the target. In this repository one login is the only member of both groups on purpose (one login, no re-authentication), so access.yml has no deny test that needs `group:operators` and `group:admins` to be different people: `evaluate.py` rejects one (`deny-test-failed`, `ssh-deny-test-failed`). Root denies and denies from tag sources are unaffected. The `check` block in `main.tf` still warns on every plan while the groups share a member; that warning is expected.
- A Tailscale SSH login is allowed only when an SSH rule lists the user and a grant allows tcp/22 between the pair. Deny tests use the stricter reading (an SSH rule alone), so they hold under either.
- A grant to tcp/22 also opens OpenSSH on a host whose `ssh.mode` is `openssh`. The Unix user there is decided by `sshd`, not by this policy.
- `autogroup:nonroot` is allowed in `users` but never counts as root. `autogroup:self`, `autogroup:internet` and other autogroups are not modeled and are rejected.

## Rollout stages

- Stage 1 (default) renders the target matrix and the `legacy_rules`, and keeps any adopted live policy. Positive tests prove the intended access and SSH tests prove root is refused, while nothing the tailnet uses today is removed.
- Stage 2 (`rollout_stage = 2`) renders only the target matrix and embeds the negative network tests. It refuses to carry an adopted live policy: remove `adopted_live_policy_file` from the private variables first.

`make evaluate` checks both stages and prints what stage 2 retires. The Capy route is a normal grant, so stage 2 keeps it.

Stage 2 readiness. Stage 2 renders only rules for the catalogued tags, so a host that still carries only `tag:server` would have no rule that reaches it. Apply stage 2 only after every managed host was retagged to its production or agent tag and the peer checks passed. When `infra/tailnet/hosts.yml` exists, `evaluate.py` (and so the gate and `make evaluate`) prints a READINESS note for stage 2 that lists every host still carrying a legacy or uncatalogued tag. It is a note, never an error, because that file has its own owner. The retag itself is done by the replacement workflow or by hand, never by a routine deploy.

## Credentials

The policy credential is an OAuth client that exists only in the controller operator's private environment. It is not in `vault.yml`, not a Jenkins credential, and not available to the panel.

Create it under Settings, Trust credentials, Generate credential, OAuth in the admin console. Per the current trust-credentials documentation (checked 2026-12-20; confirm in the console, because scope names and dependencies have changed before):

| Scope | Why |
| --- | --- |
| Policy File: Write (`policy_file`) | Read, validate and modify the policy file. Includes `policy_file:read` |
| Devices Core: Read (`devices:core:read`) | Required by the policy file scope |
| Device Posture Attributes: Write (`devices:posture_attributes`) | Required by `policy_file`. The read-only variant needs `devices:posture_attributes:read` |

Nothing else. In particular no auth-keys scope, no tags (tags are only needed for `devices:core` write), and no `all`. Only the write itself needs the write scope: `make apply` requests a `policy_file` token for the one conditional `POST`. The guard's re-read, the snapshot, `make export-current`, `make diff` and `make preflight` request `policy_file:read` only (override with `TAILNET_OAUTH_SCOPE`). A second, read-only client (`policy_file:read` plus `devices:core:read` and `devices:posture_attributes:read`) is enough for `make init`, `make import`, `make plan`, `make diff`, `make preflight` and `make export-current`, and is a sensible way to keep the write credential out of daily use: point `TAILNET_POLICY_ENV` at the write client's file only for `make apply`. The provider itself uses every scope its client has.

Keep the credentials in `~/.config/tailnet/policy.env`, mode 0600, owned by you (the scripts refuse any other mode):

```
TAILSCALE_OAUTH_CLIENT_ID=...
TAILSCALE_OAUTH_CLIENT_SECRET=...
TAILSCALE_TAILNET=...
```

The scripts load it themselves and pass secrets to `curl` through `--config -` on stdin, never as arguments, and never print them. The provider reads the same three variables.

## Private inputs and state

Copy `private.auto.tfvars.example` to `private.auto.tfvars` (gitignored). It carries `group_members`, `tailnet`, `rollout_stage` and, during adoption, `adopted_live_policy_file`. The rendered policy contains the members, so Terraform treats it as sensitive: a plan shows `(sensitive value)` for the policy, never a member. `make plan` therefore prints a masked diff against the live policy (members become a count and a short hash). That diff still contains hostnames and other live identifiers from the existing policy. Review it privately and keep the output out of any public place. Every test and the parity check pin these variables themselves, so a `private.auto.tfvars` in this directory does not change `make test` or the apply guard's `terraform test`.

State is private and never committed. By default it lives in `${XDG_STATE_HOME:-$HOME/.local/state}/tailnet-policy/` (mode 0700), together with the saved plan, the exported live policy and `history/<timestamp>/` snapshots (mode 0600). The scripts refuse a state directory inside the working tree. To keep state in an encrypted remote bucket instead, copy `backend_override.tf.example` to `backend_override.tf` (gitignored) and put the bucket credentials in `policy.env`.

## First run: import, review, adopt, narrow

Nothing here is automated, and an apply must never overwrite a live policy that has not been reviewed. Two things enforce that: every plan is bound to the live policy it was reviewed against (below), and the write itself is conditional on it. `overwrite_existing_content = false` and `reset_acl_on_destroy = false` stay set as a second line of defence for any run that bypasses the scripts.

1. `make init`
2. `make export-current` saves the live policy privately. Point `adopted_live_policy_file` in `private.auto.tfvars` at that file (stage 0: adopt the live policy verbatim, so stage 1 only adds). Fill `group_members` and `tailnet`.
3. `make import` runs `terraform import tailscale_acl.this acl`.
4. `make plan` shows the masked diff between the live policy and the desired one and prints `APPROVE_PLAN_SHA256`. Review it privately: with the adopted policy kept, the diff should only add.
5. `make preflight` renders the policy and posts it to the control plane's validate endpoint, which runs the embedded `tests` and `sshTests`.
6. `make apply APPROVE_PLAN_SHA256=<hash>` after the guard passes. Then `make record-applied`.
7. Prove the intended access from real clients, then switch to stage 2 by removing `adopted_live_policy_file` and setting `rollout_stage = 2`, and repeat steps 4 to 6 as a reviewed change.

## Changing access later

1. Edit `access.yml` (or let the panel push a proposal branch), with the tests. `bash tests/tailnet-policy-gate.sh` must pass.
2. Review and merge. CODEOWNERS covers `infra/tailnet/`.
3. On the controller: pull `main`, `make plan`, review the masked diff, `make preflight`, `make apply APPROVE_PLAN_SHA256=<hash>`, `make record-applied`.

## Why the write does not go through Terraform

The provider's `tailscale_acl` update calls the policy API with an empty ETag (`PolicyFile().Set(ctx, acl, "")` in `resource_acl.go` of v0.30.0, the pinned version). It sends no `If-Match`, so a `terraform apply` of a saved plan overwrites whatever is live, including a change someone made in the admin console between plan and apply. Only the create path uses an ETag (`ts-default`), which does not help an update. `tests/test-integration.sh` proves this with the real provider against the fake API: a plan applied after the live policy drifted writes with an empty `If-Match`.

So Terraform does not own the write:

- Terraform renders the policy, validates it (the provider also validates the planned policy against the control plane during `plan`), runs the mocked tests, and holds the imported state.
- `make apply` writes with its own conditional `POST /api/v2/tailnet/-/acl` carrying `If-Match: <ETag recorded at plan time>`, through `curl --config -` (no secret or token in argv), with exactly the policy that the saved plan renders (`resource_changes[].change.after.acl` from `terraform show -json`, hash-checked against the hash recorded at plan time).
- A 412 or any other non-2xx leaves the live policy untouched, removes the stale plan and tells the operator to plan again. A request that fails without an answer has an unknown outcome: plan again, and if the live policy now matches the plan will report no difference.
- State: `make import` imports the live policy once so plans have a baseline, and `make plan` refreshes the state from the live policy every time. After a successful write `make apply` runs `terraform apply -refresh-only`, which only reads the live policy back into the state, so the state never describes a policy that is no longer live. If that refresh fails the policy is still written; the next plan refreshes it.
- `terraform apply` of a plan, and `terraform destroy`, are refused by `scripts/tf.sh`, never called by any script, and the gate greps for it. Do not run them by hand. The plan will keep showing `acl` as a sensitive change even when the live policy already matches, because the provider compares its own formatting; the masked diff and the "nothing to write" message are the authority.

## The apply guard

`make plan` binds the plan to the live policy it was reviewed against. It reads `GET /acl` first and records the `ETag` header and the sha256 of the normalized body in `plan.tfplan.meta`; it shows the masked diff of that same body against the planned policy; and it reads the live policy again at the end. If the live policy cannot be read (network error, non-2xx, no ETag, unparsable body), if the diff cannot be computed, or if the live policy changed while planning, `make plan` fails, keeps no plan file and prints no hash. A rollback plan is bound the same way, to the live policy at the time of the rollback plan.

`make apply` runs `scripts/guard-apply.sh` before the write. It refuses when:

- `CI`, `JENKINS_URL`, `BUILD_ID`, `BUILD_NUMBER` or `GITHUB_ACTIONS` is set, even empty.
- stdin or stdout is not a terminal.
- the git tree is dirty, `git fetch origin main` fails, or `HEAD` is not `origin/main`.
- the saved plan or its metadata is missing, its sha256 differs from `APPROVE_PLAN_SHA256`, it was made at another revision, `access.yml` changed since, or the policy inside the plan differs from the hash recorded when it was made.
- `tools/evaluate.py` or `terraform test` fails.
- the plan destroys or replaces `tailscale_acl`.
- the live policy cannot be read now, or its ETag or normalized body hash differs from the base recorded in the plan: someone changed it since the review, so run `make plan` again and re-review.

Then it snapshots exactly the live policy it just read, with its ETag and body hash, and the state into `history/<timestamp>/` (mode 0600), and `make apply` writes with `If-Match` set to the recorded ETag. If the policy changes in the instant between the guard's read and the write, the control plane answers 412. `make plan` prints the hash to type; the plan is single use and removed after the write. `reset_acl_on_destroy` is false, so a destroy never resets the live policy.

## Rollback

`make rollback` plans the policy that was live before the last apply (`ROLLBACK_TO=<history entry>` picks an older one) through the same plan, base binding, guard, hash, snapshot and conditional write. A rollback apply is not recorded for the panel, which keeps showing the last recorded revision as not current until the next normal apply. Recovery that does not depend on Tailscale, the panel or the deployment pipeline is in `../../../tailnet-runbook.md`.

## Recording an apply for the panel

`make record-applied` reads `last-applied.json` in the state directory (written by the last `make apply`) and pipes `{"schema":1,"kind":"policy_applied","revision":"<7 to 40 hex>","applied_at":<epoch>,"access_sha256":"<64 hex>"}` on stdin to the command in `TAILNET_RECORD_CMD`. Nothing is passed in argv. A rollback apply is not recorded: the panel keeps showing the last recorded revision as not current until the next normal apply.

Set the command in `policy.env` (mode 0600) or in the environment, with the panel host and its login user (the user that the role's sudoers drop-in allows):

```
TAILNET_RECORD_CMD='ssh -o BatchMode=yes ubuntu@<panel host> sudo -n /usr/local/sbin/tailnet-check-record'
```

The wrapper is installed by the `tailscale` role on the panel host only (`tailscale_reporting_record_host`, `s1` by default), so the deploy that carries it must have run first; until then the record is refused with `unsupported kind` or the command is not found. It validates the record strictly (see `infra/tailnet/MONITORING.md`) and rewrites `tailnet_recorded.prom`, which node_exporter serves as two series:

```
tailnet_policy_applied_info{revision="<sha7>",access_sha256="<64 hex>"} 1
tailnet_policy_applied_timestamp_seconds <applied_at>
```

Recording the same apply again is accepted and changes nothing. A record older than the one stored is refused, and so is a different record at the same time, so a replay cannot move the panel backwards. Exit status 0 prints `recorded`; 2 means the record was rejected (one line on stderr, nothing stored); 3 means the file could not be written. Run it once after every successful `make apply`; an apply that is not recorded is simply not shown as applied.

## Explaining access

```
scripts/python.sh tools/explain.py --src group:operators --dst tag:agent --proto tcp --port 22 --user ubuntu
```

prints `{"allowed", "network", "ssh", "exceptions", "uncertain"}`. A selector that is a managed host name in `../hosts.yml` expands to its tags. `uncertain` entries start with `group_membership` (members are private), `legacy_rule`, or `non_managed_destination`.

## What the offline tests prove, and what they do not

They prove that `access.yml` is internally consistent, that Terraform and Python render the same policy, that the guard, the plan binding and the conditional write behave against a fake API that enforces ETag and `If-Match` (including every refusal), that the real provider and real Terraform work end to end against that fake, and that no CI path references this root. They do not prove how the live control plane evaluates the embedded tests (group sources in particular), the real ETag and 412 behaviour, the OAuth scopes, or the import, plan and write against a real tailnet. `make preflight` against the real validate endpoint is the first live proof, and it changes nothing.

## Notes for CLAUDE.md

Tailnet policy root (`infra/tailnet/policy/`): a separate, protected Terraform root that manages the tailnet policy from `infra/tailnet/access.yml`. State, plans, exports and snapshots live outside the working tree under `$XDG_STATE_HOME/tailnet-policy/`; the OAuth client (policy file scope only) lives in the controller's `~/.config/tailnet/policy.env` and nowhere else. No Jenkinsfile, JCasC, playbook, role or panel allowlist may reference it (`tests/test-isolation.sh`). Apply only through `make apply` after `make plan` and `make preflight`, never `terraform apply`: the provider writes without `If-Match`, so `make plan` records the live policy's ETag and body hash and fails closed if it cannot read them, and `make apply` refuses from CI or without a terminal, on a dirty tree or a `HEAD` that is not `origin/main`, on a plan whose sha256 was not typed, on any plan that replaces the ACL, and when the live policy changed since the plan, then writes with its own `If-Match` POST (a 412 leaves the live policy untouched). `bash tests/tailnet-policy-gate.sh` is the offline pre-merge bar.

## Private cloud SSH pilot

Keep both environments private. Each receives one source tag only.

| Source | Sole destination tag | Service |
| --- | --- | --- |
| `tag:cloud-agent` | `tag:target-agent` | TCP 22, Tailscale SSH as ubuntu |
| `tag:cloud-external` | `tag:target-external` | TCP 22, Tailscale SSH as ubuntu |

1. Use the normal policy review and conditional apply. Before enrollment, confirm live stage 2, no broad grants to either source, and no unexpected existing tag holders. Stage 1 permits broad network access.
2. Add each destination tag to exactly one verified machine, keeping existing tags. For a managed host, reconcile its desired tags in hosts.yml at rollout. Recheck ownership and lifecycle before assigning a replacement. Never give a cloud task its destination tag.
3. In each Codex Cloud environment, configure the native VPN with its own reusable ephemeral auth key, tagged only for that source. Record renewal before expiry. Keep keys out of repositories and task scripts. Publish and start fresh tasks.
4. Provide the expected SSH public host key from an independent authenticated inventory in a private known_hosts file. Use the matching IPv4 address for both the pin and destination. With OpenBSD netcat installed, run this identity check in the VPN-enabled task:

```sh
ssh -F /dev/null -o BatchMode=yes -o StrictHostKeyChecking=yes \
  -o UserKnownHostsFile="$HOME/.ssh/known_hosts" -o ForwardAgent=no \
  -o ConnectTimeout=10 -o 'ProxyCommand=nc -X connect -x proxy:8088 %h %p' \
  "ubuntu@${TARGET_IPV4:?}" 'id -un && hostname -s && tailscale ip -4'
```

5. Confirm the expected account and host. Repeat in a new task with the workstation offline. Check isolation in the live policy preview, including unrelated devices with shared role tags. Direct SSH rules do not constrain onward access from an interactive shell. Keep job dispatch separate.

To retire access, revoke enrollment keys, terminate running environments, remove enrolled nodes and reverse the pilot rules and tags through the same review path. Exception expiry flags stale policy in the evaluator. It does not revoke live access.

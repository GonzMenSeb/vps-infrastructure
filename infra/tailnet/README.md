# Tailnet access, enrollment and replacement

Private connectivity for `s1` and `w1` as code. Read `tailnet-runbook.md` at the repo root for procedures; this file is the map.

| Piece | Where | What it does | Applied by |
| --- | --- | --- | --- |
| Desired host state | `infra/tailnet/hosts.yml` | name, tags, SSH mode, DNS, routing duties, key policy and checks per managed host | read by `roles/tailscale` and, through the panel role, by the admin panel |
| Host role | `roles/tailscale` | observes the live Tailscale state, classifies it, adopts it in place, converges only owned preferences | `playbook.yml` (s1, observe-only by default), `w1-playbook.yml` (opt-in stage), `tailscale-enroll-playbook.yml` (explicit) |
| Access policy | `infra/tailnet/access.yml` and `infra/tailnet/policy/` | tag owners, grants, Tailscale SSH rules and their tests, as a separate protected Terraform root | by hand on the controller only; no CI path |
| Enrollment and replacement | `infra/tailnet/enroll/` | single-use key minting through a tag-restricted OAuth client, and the host replacement workflow | by hand on the controller only |
| Monitoring and peer checks | `roles/tailscale` reporting tasks, `infra/tailnet/peer-check.py` | observed state, last verified result and stale-versus-failed semantics for the panel | the role (timers) and the operator (client-side checks) |

The first two rows are in this directory's first pull request; the others arrive in their own pull requests and each is safe to merge on its own.

## Rules that hold everywhere

* The repo is public. No device name, address, tailnet name, account or person appears in it; identity pins are hashes in `vault.yml`, policy group members and the tailnet name live in a private tfvars file, credentials live in the controller's private environment.
* Routine deploys observe. They never log out, remove, re-enroll or restart anything, never change tags, and never mint a key. A host's tags change only through the replacement workflow, the admin console or the API.
* `apply: observe` (the default and the s1 value) writes nothing to the host. `apply: adopt` converges only the preferences listed under `prefs`, and the lockout-prone ones (`ssh`, `accept_dns`, `shields_up`, hostname, exit node) only when named in `tailscale_unlocked_settings`.
* Evidence: `bash tests/tailnet-gate.sh` (offline) and `bash tests/tailscale-lab.sh` (by hand, docker, a throwaway Headscale and real tailscaled daemons).

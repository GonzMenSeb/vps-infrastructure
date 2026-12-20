SHELL := bash
.DEFAULT_GOAL := help
.PHONY: help init validate test fmt-check evaluate preflight plan diff apply rollback import export-current record-applied

OFFLINE := TF_DATA_DIR=$(CURDIR)/.terraform-offline
PY := scripts/python.sh

export APPROVE_PLAN_SHA256

help:
	@grep -hE '^[a-z-]+:.*## ' $(MAKEFILE_LIST) | awk -F':.*## ' '{printf "  %-16s %s\n", $$1, $$2}'

init: ## Create the private state directory and configure the local backend
	scripts/init.sh

validate: ## terraform validate, offline: no credentials, no state
	$(OFFLINE) terraform init -backend=false -input=false >/dev/null
	$(OFFLINE) terraform validate

fmt-check: ## terraform fmt -check
	terraform fmt -check -recursive

evaluate: ## Evaluate access.yml against its own policy tests, both rollout stages
	$(PY) tools/evaluate.py

test: validate evaluate ## Everything that needs no credentials
	$(OFFLINE) terraform test
	$(PY) -m unittest discover -s tests -p 'test_*.py'
	$(PY) tests/parity.py
	@set -e; for t in tests/test-*.sh; do echo "== $$t"; bash "$$t"; done

preflight: ## Ask the control plane to validate the rendered policy and its tests
	scripts/preflight.sh

import: init ## Import the live policy into the state (once)
	scripts/import.sh

export-current: ## Save the live policy privately, mode 0600, under the state directory
	scripts/export-current.sh

plan: init ## Plan against the live policy: masked diff, its ETag as the base, and the plan hash
	scripts/plan.sh

diff: ## Masked diff between the live policy and the desired one (private output)
	scripts/diff-live.sh

apply: ## Guarded conditional write of the saved plan; needs APPROVE_PLAN_SHA256=<hash printed by make plan>
	scripts/apply.sh

rollback: init ## Plan the policy that was live before the last apply (ROLLBACK_TO=<history entry> optional)
	scripts/rollback.sh $(ROLLBACK_TO)

record-applied: ## Tell the panel which revision was applied (needs TAILNET_RECORD_CMD)
	scripts/record-applied.sh

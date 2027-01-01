output "summary" {
  description = "Counts and rule ids only. Never contains group members."
  value = {
    rollout_stage       = local.stage
    access_sha256       = local.access_sha256
    groups              = keys(local.access.groups)
    tags                = keys(local.access.tags)
    grant_ids           = [for r in local.network_rules : r.id]
    legacy_rule_ids     = [for r in local.legacy_rules : r.id]
    ssh_rule_ids        = [for r in local.ssh_rules : r.id]
    network_tests       = length(local.tests)
    ssh_tests           = length(local.case_ssh_ok) + length(local.case_ssh_deny)
    adopted_live_policy = local.has_adopted
    rollback            = local.rollback_mode
  }
}

mock_provider "tailscale" {}

variables {
  isolated_login = "fixture_user"
  group_members = {
    "group:admins"    = ["member-admin-1"]
    "group:operators" = ["member-operator-1"]
  }
  rollout_stage            = 1
  tailnet                  = null
  rollback_policy_file     = ""
  access_file              = ""
  adopted_live_policy_file = ""
}

run "stage_1_keeps_the_legacy_rules" {
  command = plan

  assert {
    condition     = anytrue([for g in jsondecode(tailscale_acl.this.acl).grants : g.src == ["*"] && g.dst == ["*"] && g.ip == ["*"]])
    error_message = "Stage 1 must keep the broad legacy grant so adoption removes nothing."
  }

  assert {
    condition     = output.summary.legacy_rule_ids == ["legacy-allow-all"]
    error_message = "Stage 1 must report the legacy allow-all."
  }

  assert {
    condition     = length(jsondecode(tailscale_acl.this.acl).grants) == length(yamldecode(file("../access.yml")).grants) + length(yamldecode(file("../access.yml")).legacy_rules)
    error_message = "Stage 1 renders every grant followed by every legacy rule."
  }
}

run "stage_2_renders_only_the_target_matrix" {
  command = plan

  variables {
    rollout_stage = 2
  }

  assert {
    condition     = !anytrue([for g in jsondecode(tailscale_acl.this.acl).grants : contains(g.src, "*") || contains(g.dst, "*") || contains(g.ip, "*")])
    error_message = "Stage 2 must not render any wildcard grant."
  }

  assert {
    condition     = output.summary.legacy_rule_ids == []
    error_message = "Stage 2 must not render legacy rules."
  }

  assert {
    condition     = length(jsondecode(tailscale_acl.this.acl).grants) == length(yamldecode(file("../access.yml")).grants)
    error_message = "Stage 2 renders exactly the grants from access.yml."
  }
}

run "stage_1_embeds_the_tests_from_access_yml" {
  command = plan

  assert {
    condition = jsondecode(tailscale_acl.this.acl).tests == concat(
      [for t in yamldecode(file("../access.yml")).tests.accept : { src = t.src, proto = t.proto, accept = ["${t.dst}:${t.port}"] } if try(t.from_stage, 1) <= var.rollout_stage],
      [for t in yamldecode(file("../access.yml")).tests.deny : { src = t.src, proto = t.proto, deny = ["${t.dst}:${t.port}"] } if try(t.from_stage, 1) <= var.rollout_stage],
    )
    error_message = "The embedded tests must equal the network tests in access.yml for stage 1."
  }

  assert {
    condition = jsondecode(tailscale_acl.this.acl).sshTests == concat(
      [for t in yamldecode(file("../access.yml")).tests.ssh_accept : merge({ src = t.src, dst = [t.dst] }, { (try(t.action, "accept")) = [t.user == "@isolated-login" ? "fixture_user" : t.user] }) if try(t.from_stage, 1) <= var.rollout_stage],
      [for t in yamldecode(file("../access.yml")).tests.ssh_deny : { src = t.src, dst = [t.dst], deny = [t.user == "@isolated-login" ? "fixture_user" : t.user] } if try(t.from_stage, 1) <= var.rollout_stage],
    )
    error_message = "The embedded sshTests must equal the SSH tests in access.yml for stage 1."
  }

  assert {
    condition     = length(jsondecode(tailscale_acl.this.acl).tests) > 0 && length(jsondecode(tailscale_acl.this.acl).sshTests) > 0
    error_message = "A policy must embed both network and SSH tests."
  }
}

run "stage_2_embeds_the_tests_from_access_yml" {
  command = plan

  variables {
    rollout_stage = 2
  }

  assert {
    condition = jsondecode(tailscale_acl.this.acl).tests == concat(
      [for t in yamldecode(file("../access.yml")).tests.accept : { src = t.src, proto = t.proto, accept = ["${t.dst}:${t.port}"] } if try(t.from_stage, 1) <= var.rollout_stage],
      [for t in yamldecode(file("../access.yml")).tests.deny : { src = t.src, proto = t.proto, deny = ["${t.dst}:${t.port}"] } if try(t.from_stage, 1) <= var.rollout_stage],
    )
    error_message = "The embedded tests must equal the network tests in access.yml for stage 2."
  }

  assert {
    condition = jsondecode(tailscale_acl.this.acl).sshTests == concat(
      [for t in yamldecode(file("../access.yml")).tests.ssh_accept : merge({ src = t.src, dst = [t.dst] }, { (try(t.action, "accept")) = [t.user == "@isolated-login" ? "fixture_user" : t.user] }) if try(t.from_stage, 1) <= var.rollout_stage],
      [for t in yamldecode(file("../access.yml")).tests.ssh_deny : { src = t.src, dst = [t.dst], deny = [t.user == "@isolated-login" ? "fixture_user" : t.user] } if try(t.from_stage, 1) <= var.rollout_stage],
    )
    error_message = "The embedded sshTests must equal the SSH tests in access.yml for stage 2."
  }

  assert {
    condition     = length([for t in jsondecode(tailscale_acl.this.acl).tests : t if can(t.deny)]) > length([for t in yamldecode(file("../access.yml")).tests.accept : t])
    error_message = "Stage 2 must embed the negative network tests."
  }
}

run "root_is_never_an_allowed_ssh_user" {
  command = plan

  assert {
    condition     = alltrue([for r in jsondecode(tailscale_acl.this.acl).ssh : !contains(r.users, "root") && !contains(r.users, "*")])
    error_message = "No SSH rule may list root or *."
  }

  assert {
    condition     = !anytrue([for t in jsondecode(tailscale_acl.this.acl).sshTests : contains(try(t.accept, []), "root") || contains(try(t.check, []), "root")])
    error_message = "No SSH test may expect root to be allowed."
  }

  assert {
    condition     = length([for t in jsondecode(tailscale_acl.this.acl).sshTests : t if contains(try(t.deny, []), "root")]) > 0
    error_message = "SSH tests must assert that root is refused."
  }
}

run "group_members_stay_private" {
  command = plan

  assert {
    condition     = issensitive(tailscale_acl.this.acl)
    error_message = "The rendered policy contains members, so the attribute must be sensitive and absent from plan output."
  }

  assert {
    condition     = jsondecode(tailscale_acl.this.acl).groups["group:admins"] == ["member-admin-1"]
    error_message = "Group members come from the private variable."
  }

  assert {
    condition     = !strcontains(jsonencode(output.summary), "member-admin-1") && !strcontains(jsonencode(output.summary), "member-operator-1")
    error_message = "The summary output must never carry group members."
  }

  assert {
    condition     = !issensitive(output.summary) && !strcontains(jsonencode(output.summary), "fixture_user")
    error_message = "The summary is members-free and should stay readable."
  }
}

run "the_acl_is_never_overwritten_or_reset" {
  command = plan

  assert {
    condition     = tailscale_acl.this.overwrite_existing_content == false && tailscale_acl.this.reset_acl_on_destroy == false
    error_message = "The first apply must fail on a non-imported root, and destroy must not reset the live policy."
  }
}

run "rollback_applies_the_saved_policy_verbatim" {
  command = plan

  variables {
    rollback_policy_file = "../../../tests/fixtures/tailnet-policy/rollback-policy.json"
  }

  assert {
    condition     = tailscale_acl.this.acl == file("../../../tests/fixtures/tailnet-policy/rollback-policy.json")
    error_message = "A rollback applies the saved policy file unchanged."
  }

  assert {
    condition     = output.summary.rollback == true
    error_message = "The summary must flag a rollback."
  }
}

mock_provider "tailscale" {}

variables {
  isolated_login = "fixture_user"
  group_members = {
    "group:admins"    = ["member-admin-1"]
    "group:operators" = ["member-operator-1"]
  }
  adopted_live_policy_file = "../../../tests/fixtures/tailnet-policy/adoption-policy.json"
  rollout_stage            = 1
  tailnet                  = null
  rollback_policy_file     = ""
  access_file              = ""
}

run "stage_1_keeps_every_live_rule" {
  command = plan

  assert {
    condition     = jsondecode(tailscale_acl.this.acl).acls == jsondecode(file("../../../tests/fixtures/tailnet-policy/adoption-policy.json")).acls
    error_message = "Adopted ACLs must be carried over verbatim."
  }

  assert {
    condition     = jsondecode(tailscale_acl.this.acl).hosts == jsondecode(file("../../../tests/fixtures/tailnet-policy/adoption-policy.json")).hosts && jsondecode(tailscale_acl.this.acl).randomizeClientPort == true
    error_message = "Unmanaged top-level sections must be carried over verbatim."
  }

  assert {
    condition     = length(jsondecode(tailscale_acl.this.acl).ssh) == length(yamldecode(file("../access.yml")).ssh_rules) + 1
    error_message = "Adopted SSH rules are appended to the managed ones."
  }

  assert {
    condition     = length(jsondecode(tailscale_acl.this.acl).nodeAttrs) == 1
    error_message = "Adopted node attributes must be carried over."
  }
}

run "stage_1_unions_groups_and_tag_owners" {
  command = plan

  assert {
    condition     = toset(jsondecode(tailscale_acl.this.acl).groups["group:admins"]) == toset(["member-admin-1", "member-live-admin"])
    error_message = "A group present in both is the union of its members."
  }

  assert {
    condition     = jsondecode(tailscale_acl.this.acl).groups["group:legacy-team"] == ["member-live-1"]
    error_message = "A live-only group is kept."
  }

  assert {
    condition     = toset(jsondecode(tailscale_acl.this.acl).tagOwners["tag:server"]) == toset(["group:admins", "group:legacy-team"])
    error_message = "A tag owned in both places keeps both owners."
  }

  assert {
    condition     = output.summary.adopted_live_policy == true && !strcontains(jsonencode(output.summary), "member-live")
    error_message = "The summary reports adoption without any member."
  }
}

run "stage_2_refuses_to_carry_adopted_rules" {
  command = plan

  variables {
    rollout_stage = 2
  }

  expect_failures = [tailscale_acl.this]
}

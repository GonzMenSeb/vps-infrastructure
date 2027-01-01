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

run "rejects_an_unknown_rollout_stage" {
  command = plan

  variables {
    rollout_stage = 3
  }

  expect_failures = [var.rollout_stage]
}

run "rejects_a_wildcard_outside_legacy_rules" {
  command = plan

  variables {
    access_file   = "../../../tests/fixtures/tailnet-policy/wildcard-grant.yml"
    group_members = { "group:ops" = ["member-ops-1"] }
  }

  expect_failures = [tailscale_acl.this]
}

run "rejects_root_as_an_ssh_user" {
  command = plan

  variables {
    access_file   = "../../../tests/fixtures/tailnet-policy/ssh-root.yml"
    group_members = { "group:ops" = ["member-ops-1"] }
  }

  expect_failures = [tailscale_acl.this]
}

run "rejects_a_wildcard_ssh_user" {
  command = plan

  variables {
    access_file   = "../../../tests/fixtures/tailnet-policy/ssh-wildcard-user.yml"
    group_members = { "group:ops" = ["member-ops-1"] }
  }

  expect_failures = [tailscale_acl.this]
}

run "rejects_an_undeclared_tag" {
  command = plan

  variables {
    access_file   = "../../../tests/fixtures/tailnet-policy/undeclared-tag.yml"
    group_members = { "group:ops" = ["member-ops-1"] }
  }

  expect_failures = [tailscale_acl.this]
}

run "rejects_members_for_an_undeclared_group" {
  command = plan

  variables {
    group_members = {
      "group:ghost" = ["member-ghost-1"]
    }
  }

  expect_failures = [tailscale_acl.this]
}

run "accepts_the_valid_fixture" {
  command = plan

  variables {
    access_file   = "../../../tests/fixtures/tailnet-policy/minimal-valid.yml"
    group_members = { "group:ops" = ["member-ops-1"] }
  }

  assert {
    condition     = output.summary.grant_ids == ["ops-to-worker", "allow-all"]
    error_message = "The valid fixture renders its grant and its legacy rule at stage 1."
  }
}

run "flags_a_member_shared_by_operators_and_admins" {
  command = plan

  variables {
    group_members = {
      "group:operators" = ["member-shared-1"]
      "group:admins"    = ["member-shared-1"]
    }
  }

  expect_failures = [check.operators_and_admins_are_separate]
}

run "rejects_missing_isolated_login" {
  command = plan

  variables {
    isolated_login = ""
  }

  expect_failures = [var.isolated_login]
}

run "rejects_root_isolated_login" {
  command = plan

  variables {
    isolated_login = "root"
  }

  expect_failures = [var.isolated_login]
}

run "rejects_wildcard_isolated_login" {
  command = plan

  variables {
    isolated_login = "*"
  }

  expect_failures = [var.isolated_login]
}

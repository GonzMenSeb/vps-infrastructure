provider "tailscale" {
  tailnet = var.tailnet
}

locals {
  access_path   = var.access_file == "" ? "${path.module}/../access.yml" : var.access_file
  access_text   = file(local.access_path)
  access        = yamldecode(local.access_text)
  access_sha256 = sha256(local.access_text)
  stage         = var.rollout_stage
  rollback_mode = var.rollback_policy_file != ""

  grant_rules = [for r in try(local.access.grants, []) : {
    id    = r.id
    src   = r.src
    dst   = r.dst
    proto = try(r.proto, "tcp")
    ports = r.ports
  }]
  legacy_rules = local.stage == 1 ? [for r in try(local.access.legacy_rules, []) : {
    id    = r.id
    src   = r.src
    dst   = r.dst
    proto = try(r.proto, "tcp")
    ports = r.ports
  }] : []
  network_rules = concat(local.grant_rules, local.legacy_rules)
  ssh_rules     = try(local.access.ssh_rules, [])

  grants = [for r in local.network_rules : {
    src = r.src
    dst = r.dst
    ip  = r.proto == "any" ? ["*"] : [for p in r.ports : "${r.proto}:${p}"]
  }]

  ssh = [for r in local.ssh_rules : merge(
    { action = r.action, src = r.src, dst = r.dst, users = [for u in r.users : u == "@isolated-login" ? var.isolated_login : u] },
    { for k, v in { checkPeriod = try(r.check_period, "") } : k => v if v != "" }
  )]

  tests_in      = try(local.access.tests, {})
  case_accept   = [for t in try(local.tests_in.accept, []) : t if try(t.from_stage, 1) <= local.stage]
  case_deny     = [for t in try(local.tests_in.deny, []) : t if try(t.from_stage, 1) <= local.stage]
  case_ssh_ok   = [for t in try(local.tests_in.ssh_accept, []) : t if try(t.from_stage, 1) <= local.stage]
  case_ssh_deny = [for t in try(local.tests_in.ssh_deny, []) : t if try(t.from_stage, 1) <= local.stage]

  tests = concat(
    [for t in local.case_accept : { src = t.src, proto = try(t.proto, "tcp"), accept = ["${t.dst}:${t.port}"] }],
    [for t in local.case_deny : { src = t.src, proto = try(t.proto, "tcp"), deny = ["${t.dst}:${t.port}"] }],
  )
  ssh_tests = concat(
    [for t in local.case_ssh_ok : merge({ src = t.src, dst = [t.dst] }, { (try(t.action, "accept")) = [t.user == "@isolated-login" ? var.isolated_login : t.user] })],
    [for t in local.case_ssh_deny : { src = t.src, dst = [t.dst], deny = [t.user == "@isolated-login" ? var.isolated_login : t.user] }],
  )

  policy_public = {
    tagOwners = { for t, v in local.access.tags : t => v.owners }
    grants    = local.grants
    ssh       = local.ssh
    tests     = local.tests
    sshTests  = local.ssh_tests
  }
  groups     = { for g in keys(local.access.groups) : g => lookup(var.group_members, g, []) }
  policy_own = merge(local.policy_public, { groups = local.groups })

  adopted         = jsondecode(var.adopted_live_policy_file == "" ? "{}" : file(var.adopted_live_policy_file))
  adopted_keys    = keys(local.adopted)
  has_adopted     = length(local.adopted_keys) > 0
  adopt_list_keys = ["acls", "grants", "ssh", "nodeAttrs", "tests", "sshTests"]
  adopt_map_keys  = ["groups", "tagOwners"]
  adopted_lists = {
    for k in local.adopt_list_keys : k => concat(try(local.policy_own[k], []), local.adopted[k])
    if contains(local.adopted_keys, k)
  }
  adopted_maps = {
    for k in local.adopt_map_keys : k => {
      for n in distinct(concat(keys(local.policy_own[k]), keys(local.adopted[k]))) :
      n => distinct(concat(try(local.policy_own[k][n], []), try(local.adopted[k][n], [])))
    }
    if contains(local.adopted_keys, k)
  }
  adopted_rest = {
    for k, v in local.adopted : k => v
    if !contains(concat(local.adopt_list_keys, local.adopt_map_keys), k)
  }
  policy = sensitive(merge(local.policy_own, local.adopted_lists, local.adopted_maps, local.adopted_rest))

  policy_json = local.rollback_mode ? sensitive(file(var.rollback_policy_file)) : jsonencode(local.policy)

  declared_selectors = toset(concat(keys(local.access.groups), keys(local.access.tags), ["*", "autogroup:member", "autogroup:tagged"]))
  used_selectors = toset(flatten(concat(
    [for r in concat(local.network_rules, local.ssh_rules) : concat(r.src, r.dst)],
    [for t in concat(local.case_accept, local.case_deny, local.case_ssh_ok, local.case_ssh_deny) : [t.src, t.dst]],
  )))
  undeclared_selectors = setsubtract(local.used_selectors, local.declared_selectors)
  wildcard_rules = concat(
    [for r in local.grant_rules : r.id if contains(r.src, "*") || contains(r.dst, "*")],
    [for r in local.ssh_rules : r.id if contains(r.src, "*") || contains(r.dst, "*")],
  )
  root_ssh_rules       = [for r in local.ssh_rules : r.id if contains(r.users, "root") || contains(r.users, "*")]
  undeclared_group_set = setsubtract(toset(nonsensitive(keys(var.group_members))), toset(keys(local.access.groups)))
}

resource "tailscale_acl" "this" {
  acl                        = local.policy_json
  overwrite_existing_content = false
  reset_acl_on_destroy       = false

  lifecycle {
    ignore_changes = [overwrite_existing_content, reset_acl_on_destroy]

    precondition {
      condition     = local.rollback_mode || length(local.undeclared_selectors) == 0
      error_message = "access.yml uses selectors that are not declared: ${join(", ", sort(tolist(local.undeclared_selectors)))}."
    }
    precondition {
      condition     = local.rollback_mode || length(local.wildcard_rules) == 0
      error_message = "Rules outside legacy_rules must not use * as source or destination: ${join(", ", local.wildcard_rules)}."
    }
    precondition {
      condition     = local.rollback_mode || length(local.root_ssh_rules) == 0
      error_message = "SSH rules must not allow root or *: ${join(", ", local.root_ssh_rules)}."
    }
    precondition {
      condition     = local.rollback_mode || length(local.tests) + length(local.ssh_tests) > 0
      error_message = "Refusing to render a policy that embeds no tests."
    }
    precondition {
      condition     = local.rollback_mode || length(local.undeclared_group_set) == 0
      error_message = "group_members names a group that access.yml does not declare."
    }
    precondition {
      condition     = local.rollback_mode || local.stage == 1 || !local.has_adopted
      error_message = "Stage 2 renders only access.yml. Remove adopted_live_policy_file from the private variables first."
    }
  }
}

check "operators_and_admins_are_separate" {
  assert {
    condition = nonsensitive(length(setintersection(
      toset(lookup(var.group_members, "group:operators", [])),
      toset(lookup(var.group_members, "group:admins", [])),
    )) == 0)
    error_message = "group:operators and group:admins share a member, so that login holds the access of both. Expected while one login administers everything; access.yml must not hold a group-based deny test that needs the two groups to be different people."
  }
}

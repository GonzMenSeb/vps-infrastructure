variable "rollout_stage" {
  description = "1 keeps legacy_rules and any adopted live policy; 2 renders only the target matrix."
  type        = number
  default     = 1

  validation {
    condition     = contains([1, 2], var.rollout_stage)
    error_message = "rollout_stage must be 1 or 2."
  }
}

variable "group_members" {
  description = "Members of each group declared in access.yml. Private: supply only from private.auto.tfvars."
  type        = map(list(string))
  sensitive   = true
  default     = {}
}

variable "isolated_login" {
  description = "Single private local account for the isolated SSH pair. Set on the controller only."
  type        = string
  sensitive   = true
  nullable    = false
  default     = ""

  validation {
    condition = local.rollback_mode || !strcontains(local.access_text, "@isolated-login") || (
      can(regex("^[a-z_][a-z0-9_-]{0,31}$", var.isolated_login)) &&
      !contains(["root", "ubuntu"], var.isolated_login)
    )
    error_message = "Supply a dedicated non-root local account for the isolated SSH pair."
  }
}

variable "tailnet" {
  description = "Tailnet ID. Private. Leave null to use TAILSCALE_TAILNET or the tailnet that owns the OAuth client."
  type        = string
  sensitive   = true
  default     = null
}

variable "adopted_live_policy_file" {
  description = "Path to the exported live policy JSON (make export-current). Its rules are kept at stage 1 so the first apply removes nothing."
  type        = string
  default     = ""
}

variable "rollback_policy_file" {
  description = "Path to a policy JSON saved by an earlier apply. When set, that policy replaces the rendered one (make rollback)."
  type        = string
  default     = ""
}

variable "access_file" {
  description = "Path to the desired-access file. Empty means ../access.yml."
  type        = string
  default     = ""
}

#!/usr/bin/env bash
# Edits exactly one top-level key of vault.yml (or of group_vars/all.yml for hash vars),
# commits it with a message that names only the variable, and pushes to main.
# The value is read from VAR_VALUE and never appears in argv, logs, commits or messages.
#
# Which variables may be edited, cleared or hashed, and their minimum lengths, is read from the
# checkout of main that this job has just fetched (group_vars/all.yml, evaluated by Ansible exactly as
# the panel's own manifest is), never from Jenkins configuration. Nothing in Jenkins can widen it, and
# a change to the policy reaches this job with the commit that makes it. If the lists cannot be
# computed the job stops before it reads a value.
#
# A batch (VAR_BATCH, one NAME=value per line) edits up to MAX_BATCH vault variables in ONE
# decrypt, one commit and one push, so one deploy applies all of them. Every entry goes through the
# same allowlist, clear-marker, character, length and minimum checks as a single edit; a hash
# variable is never part of a batch.
set +x
set -euo pipefail
umask 077
LC_ALL=C

die() {
  echo "panel-secrets: $*" >&2
  exit 1
}

vault_die() {
  echo "panel-secrets: $*" >&2
  head -n 3 "$work/vault.err" >&2 || true
  exit 1
}

VAR_BATCH="${VAR_BATCH:-}"
if [ -n "$VAR_BATCH" ]; then
  [ -z "${VAR_NAME:-}" ] && [ -z "${VAR_VALUE:-}" ] || die "send either VAR_BATCH or VAR_NAME and VAR_VALUE, not both"
else
  : "${VAR_NAME:?VAR_NAME is required}"
  : "${VAR_VALUE:?VAR_VALUE is required}"
fi
: "${VAULT_PASSWORD_FILE:?VAULT_PASSWORD_FILE is required}"
SHM_DIR="${SHM_DIR:-/dev/shm}"
WORK_DIR="${WORK_DIR:-.}"
BRANCH="${BRANCH:-main}"
REMOTE="${REMOTE:-origin}"
VAULT_FILE="${VAULT_FILE:-vault.yml}"
GROUP_FILE="${GROUP_FILE:-group_vars/all.yml}"
PUSH_ATTEMPTS="${PUSH_ATTEMPTS:-3}"
OUTPUT_FILE="${OUTPUT_FILE:-}"
MAX_BATCH=12
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
VERIFY_PLAYBOOK="${VERIFY_PLAYBOOK:-$HERE/panel-secrets-verify.yml}"
POLICY_PLAYBOOK="${POLICY_PLAYBOOK:-$HERE/panel-allowlists.yml}"
VAULT_HEADER="\$ANSIBLE_VAULT;1.1;AES256"

in_list() {
  local needle=$1 item
  shift
  for item in "$@"; do
    [ "$item" = "$needle" ] && return 0
  done
  return 1
}

git_w() {
  git -C "$WORK_DIR" "$@"
}

[ -d "$SHM_DIR" ] && [ -w "$SHM_DIR" ] && [ -x "$SHM_DIR" ] || die "$SHM_DIR is not usable; refusing to write the decrypted vault to disk"
work=$(mktemp -d "$SHM_DIR/panel-secrets.XXXXXX")
trap 'rm -rf "$work"' EXIT
printf '[defaults]\n' >"$work/ansible.cfg"
export ANSIBLE_CONFIG="$work/ansible.cfg"

# Reads the four lists from group_vars/all.yml of the freshly fetched main. Nothing from the job's
# environment (the old PANEL_* global variables included) is consulted: the lists are whatever the
# play prints from that one file.
policy_line() {
  local key=$1 line
  line=$(grep -E "^$key=" "$work/policy.txt" || true)
  [ "$(printf '%s\n' "$line" | grep -c .)" = 1 ] || die "could not read the $key list from $GROUP_FILE; nothing was edited"
  printf '%s' "${line#"$key="}"
}

load_policy() {
  [ -f "$WORK_DIR/$GROUP_FILE" ] || die "$GROUP_FILE is missing from the checkout; nothing was edited"
  # No vault is read here, and the checkout is evaluated as code, so the play gets a throwaway password
  # file (ansible-core 2.20 refuses to start when a configured default one is missing), never the real one.
  printf x >"$work/no-vault-pass"
  LC_ALL=C.UTF-8 ANSIBLE_LOCALHOST_WARNING=False ANSIBLE_INVENTORY_UNPARSED_WARNING=False ANSIBLE_NOCOLOR=True \
    ANSIBLE_VAULT_PASSWORD_FILE=$work/no-vault-pass ansible-playbook -i localhost, -c local -e "policy_vars_file=$WORK_DIR/$GROUP_FILE" -e "policy_out=$work/policy.txt" \
    "$POLICY_PLAYBOOK" >"$work/policy.out" 2>&1 \
    || { tail -n 4 "$work/policy.out" | cut -c1-200 >&2 || true; die "could not compute the allowlists from $GROUP_FILE; nothing was edited"; }
  local secret hash clearable min token
  secret=$(policy_line secret)
  hash=$(policy_line hash)
  clearable=$(policy_line clearable)
  min=$(policy_line min)
  for token in $secret $hash $clearable; do
    [[ $token =~ ^[A-Za-z_][A-Za-z0-9_]{0,127}$ ]] || die "the allowlists computed from $GROUP_FILE hold an invalid name; nothing was edited"
  done
  for token in $min; do
    [[ $token =~ ^[A-Za-z_][A-Za-z0-9_]{0,127}:[1-9][0-9]{0,3}$ ]] || die "the minimum lengths computed from $GROUP_FILE are malformed; nothing was edited"
  done
  read -r -a secret_vars <<<"$secret"
  read -r -a hash_vars <<<"$hash"
  read -r -a clearable_vars <<<"$clearable"
  read -r -a min_entries <<<"$min"
}

# Only a variable listed in panel_secret_clearable may be cleared, and only in vault.yml. The panel
# sends this exact marker instead of a value to ask for an empty string, because a real value must
# have at least one character.
CLEAR_SENTINEL='__PANEL_CLEAR_THIS_VARIABLE__'
safe_re='^[A-Za-z0-9._~+=:@%^*!?,/-]+$'

# One entry's checks. Sets entry_target (vault or grouphash), entry_clearing and entry_stored
# (the text written to the file) and dies with the reason on the first refusal.
validate_entry() {
  local name=$1 value=$2 min_length=1 entry
  [[ $name =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "invalid variable name"
  (( ${#name} <= 128 )) || die "invalid variable name"
  if in_list "$name" ${secret_vars[@]+"${secret_vars[@]}"}; then
    entry_target=vault
  elif in_list "$name" ${hash_vars[@]+"${hash_vars[@]}"}; then
    entry_target=grouphash
  else
    die "$name is not in the allowlist"
  fi
  entry_clearing=0
  if [ "$value" = "$CLEAR_SENTINEL" ]; then
    [ "$entry_target" = vault ] || die "only a vault variable can be cleared"
    in_list "$name" ${clearable_vars[@]+"${clearable_vars[@]}"} || die "$name may not be cleared"
    entry_clearing=1
  fi
  if [ "$entry_clearing" = 0 ]; then
    (( ${#value} >= 1 && ${#value} <= 512 )) || die "the value must be 1 to 512 characters"
    [[ $value =~ ^[[:print:]]+$ ]] || die "the value must be printable ASCII on a single line"
    [[ $value != " "* && $value != *" " ]] || die "the value must not start or end with a space"
    case $value in
      *'{{'* | *'{%'* | *'{#'*) die "the value must not contain Jinja delimiters" ;;
    esac
    if [ "$entry_target" = vault ]; then
      [[ $value =~ $safe_re ]] || die "the value may only contain letters, digits and . _ ~ + = : @ % ^ * ! ? , / -"
      for entry in ${min_entries[@]+"${min_entries[@]}"}; do
        [[ $entry =~ ^([A-Za-z_][A-Za-z0-9_]*):([1-9][0-9]{0,3})$ ]] || die "malformed minimum length entry"
        if [ "${BASH_REMATCH[1]}" = "$name" ] && (( BASH_REMATCH[2] > min_length )); then
          min_length=${BASH_REMATCH[2]}
        fi
      done
      (( ${#value} >= min_length )) || die "the value for $name must be at least $min_length characters"
    fi
  fi
  export LC_ALL=C.UTF-8
  if [ "$entry_clearing" = 1 ]; then
    entry_stored=""
  elif [ "$entry_target" = grouphash ]; then
    [[ $value =~ ^[A-Za-z0-9._-]{1,32}:\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$ ]] || die "a hash variable needs a user:bcrypt line"
    entry_stored=${value//\$/\$\$}
  else
    entry_stored=$value
  fi
}

git_w fetch --quiet "$REMOTE" "$BRANCH" || die "could not fetch $REMOTE/$BRANCH"
git_w reset --quiet --hard "$REMOTE/$BRANCH"
git_w clean --quiet -fd
load_policy

names=()
values=()
if [ -n "$VAR_BATCH" ]; then
  while IFS= read -r line || [ -n "$line" ]; do
    [ -n "$line" ] || die "the batch has an empty line"
    [[ $line =~ ^([A-Za-z_][A-Za-z0-9_]*)=(.*)$ ]] || die "malformed batch entry"
    in_list "${BASH_REMATCH[1]}" ${names[@]+"${names[@]}"} && die "${BASH_REMATCH[1]} is listed twice in the batch"
    names+=("${BASH_REMATCH[1]}")
    values+=("${BASH_REMATCH[2]}")
  done <<<"$VAR_BATCH"
  (( ${#names[@]} >= 1 && ${#names[@]} <= MAX_BATCH )) || die "a batch holds 1 to $MAX_BATCH variables"
else
  names=("$VAR_NAME")
  values=("$VAR_VALUE")
fi

stored=()
clearing=()
edit_file=$VAULT_FILE
for i in "${!names[@]}"; do
  validate_entry "${names[$i]}" "${values[$i]}"
  if [ -n "$VAR_BATCH" ] && [ "$entry_target" != vault ]; then
    die "a batch can change vault variables only"
  fi
  [ "$entry_target" != grouphash ] || edit_file=$GROUP_FILE
  stored+=("$entry_stored")
  clearing+=("$entry_clearing")
done

# Replaces the value of one top-level "key: scalar" line of file $1 (key $2, value $3). Reads the
# value from EDIT_VALUE (never from argv, since awk -v would process backslash escapes) and
# fails unless the key occurs exactly once as a single-line scalar. With EDIT_CREATE=1 a key that
# is absent is appended as a new last line instead (the caller has already checked the allowlist).
edit_key() {
  EDIT_KEY=$2 EDIT_VALUE=$3 LC_ALL=C awk '
    function fail(msg) { print "panel-secrets: " msg > "/dev/stderr"; bad = 1; exit 1 }
    function esc(s,   i, c, out) {
      out = ""
      for (i = 1; i <= length(s); i++) {
        c = substr(s, i, 1)
        if (c == "\\" || c == "\"") out = out "\\"
        out = out c
      }
      return out
    }
    BEGIN { key = ENVIRON["EDIT_KEY"]; val = ENVIRON["EDIT_VALUE"]; n = 0; after = 0 }
    {
      if (after && $0 ~ /^[ \t]+[^ \t]/) fail("the key spans several lines")
      after = 0
      klen = length(key)
      if (substr($0, 1, klen + 1) == key ":" && (length($0) == klen + 1 || substr($0, klen + 2, 1) ~ /^[ \t]$/)) {
        n++
        rest = substr($0, klen + 2)
        p = 1
        while (substr(rest, p, 1) ~ /^[ \t]$/) p++
        c = substr(rest, p, 1)
        if (c == "\"") {
          q = p + 1
          while (q <= length(rest)) {
            d = substr(rest, q, 1)
            if (d == "\\") { q += 2; continue }
            if (d == "\"") break
            q++
          }
          if (q > length(rest)) fail("the key is not a single-line scalar")
          tail = substr(rest, q + 1)
        } else if (c == "\047") {
          q = p + 1
          while (q <= length(rest)) {
            d = substr(rest, q, 1)
            if (d == "\047") { if (substr(rest, q + 1, 1) == "\047") { q += 2; continue } break }
            q++
          }
          if (q > length(rest)) fail("the key is not a single-line scalar")
          tail = substr(rest, q + 1)
        } else if (c == "" || c == "|" || c == ">" || c == "[" || c == "{" || c == "&" || c == "*" || c == "!" || c == "#") {
          fail("the key is not a plain single-line scalar")
        } else {
          t = substr(rest, p)
          k = index(t, " #")
          v = (k > 0) ? substr(t, 1, k - 1) : t
          sub(/[ \t]+$/, "", v)
          tail = substr(t, length(v) + 1)
        }
        if (tail !~ /^[ \t]*(#.*)?$/) fail("unexpected text after the value")
        print key ":" substr(rest, 1, p - 1) "\"" esc(val) "\"" tail
        after = 1
        next
      }
      print
    }
    END {
      if (bad) exit 1
      if (n == 0 && ENVIRON["EDIT_CREATE"] == "1") { print key ": \"" esc(val) "\""; exit 0 }
      if (n != 1) { print "panel-secrets: the key must occur exactly once, found " n > "/dev/stderr"; exit 1 }
    }
  ' "$1"
}

changed_lines() {
  local n
  n=$(diff "$1" "$2" | grep -c '^[<>] ' || true)
  echo "$n"
}

sha256_of() {
  printf %s "$1" | sha256sum | cut -d' ' -f1
}

verify_report() {
  local hide=() v
  for v in "${values[@]}" ${stored[@]+"${stored[@]}"}; do
    [ -z "$v" ] || hide+=(-e "$v")
  done
  grep -vF ${hide[@]+"${hide[@]}"} "$work/verify.out" 2>/dev/null | grep -E 'ERROR|error|fatal|FAILED|Traceback|Error' | tail -6 | cut -c1-200 >&2 || true
}

# Checks that file $1 parses back to the requested value $3 of variable $2, by hash.
verify_value() {
  EXPECTED_SHA256=$(sha256_of "$3") SECRET_NAME=$2 ANSIBLE_LOCALHOST_WARNING=False \
    ANSIBLE_INVENTORY_UNPARSED_WARNING=False ANSIBLE_NOCOLOR=True ANSIBLE_VAULT_PASSWORD_FILE=$VAULT_PASSWORD_FILE \
    ansible-playbook -i localhost, -c local -e "plain_file=$1" "$VERIFY_PLAYBOOK" >"$work/verify.out" 2>&1 \
    || { verify_report; die "the edited file does not parse back to the requested value"; }
}

apply_edit() {
  local file="$WORK_DIR/$edit_file" i n creating changed=0 expected_lines=0
  changed_names=()
  [ -f "$file" ] || die "$edit_file is missing from the checkout"
  if [ "$edit_file" = "$VAULT_FILE" ]; then
    [ "$(head -n1 "$file")" = "$VAULT_HEADER" ] || die "$edit_file is not an AES256 vault"
    ansible-vault decrypt --vault-password-file "$VAULT_PASSWORD_FILE" --output "$work/old.yml" "$file" >/dev/null 2>"$work/vault.err" \
      || vault_die "could not decrypt $edit_file"
  else
    cp "$file" "$work/old.yml"
  fi
  cp "$work/old.yml" "$work/new.yml"
  for i in "${!names[@]}"; do
    creating=0
    if [ "$(grep -cE "^${names[$i]}:([[:space:]]|\$)" "$work/new.yml" || true)" = 0 ]; then
      # An allowlisted variable that the vault does not have yet is created, so the first apply from
      # the panel seeds it. Clearing one that is absent is already the empty state.
      [ "$edit_file" = "$VAULT_FILE" ] || die "the key must occur exactly once, found 0"
      [ "${clearing[$i]}" = 0 ] || continue
      ! grep -qE '^\.\.\.[[:space:]]*$' "$work/new.yml" || die "$edit_file ends a YAML document, so ${names[$i]} cannot be appended"
      creating=1
    fi
    EDIT_CREATE=$creating edit_key "$work/new.yml" "${names[$i]}" "${stored[$i]}" >"$work/step.yml" || die "could not edit ${names[$i]} in $edit_file"
    n=$(changed_lines "$work/new.yml" "$work/step.yml")
    if [ "$creating" = 1 ]; then
      [ "$(wc -l <"$work/step.yml")" = $(( $(wc -l <"$work/new.yml") + 1 )) ] || die "adding the variable changed more than one line"
      [ "$n" = 1 ] || die "adding the variable would change more than one line"
      changed=$((changed + 1))
      expected_lines=$((expected_lines + 1))
      changed_names+=("${names[$i]}")
      changed_idx+=("$i")
    else
      [ "$(wc -l <"$work/new.yml")" = "$(wc -l <"$work/step.yml")" ] || die "the edit changed the line count"
      if [ "$n" != 0 ]; then
        [ "$n" = 2 ] || die "the edit would change more than one line"
        changed=$((changed + 1))
        expected_lines=$((expected_lines + 2))
        changed_names+=("${names[$i]}")
        changed_idx+=("$i")
      fi
    fi
    mv "$work/step.yml" "$work/new.yml"
  done
  if [ "$changed" = 0 ]; then
    unchanged=1
    return 0
  fi
  for i in "${changed_idx[@]}"; do
    verify_value "$work/new.yml" "${names[$i]}" "${stored[$i]}"
  done
  if [ "$edit_file" = "$VAULT_FILE" ]; then
    ansible-vault encrypt --vault-password-file "$VAULT_PASSWORD_FILE" --output "$work/new.vault" "$work/new.yml" >/dev/null 2>"$work/vault.err" \
      || vault_die "could not encrypt the edited vault"
    [ "$(head -n1 "$work/new.vault")" = "$VAULT_HEADER" ] || die "unexpected vault header after encrypting"
    ansible-vault decrypt --vault-password-file "$VAULT_PASSWORD_FILE" --output "$work/check.yml" "$work/new.vault" >/dev/null 2>"$work/vault.err" \
      || vault_die "the re-encrypted vault does not decrypt"
    cmp -s "$work/new.yml" "$work/check.yml" || die "the re-encrypted vault does not round-trip"
    [ "$(changed_lines "$work/old.yml" "$work/check.yml")" = "$expected_lines" ] || die "the re-encrypted vault differs in more lines than the edit"
    cp "$work/new.vault" "$file"
  else
    cp "$work/new.yml" "$file"
  fi
  rm -f "$work"/*.yml "$work"/new.vault
}

result() {
  echo "$1"
  if [ -n "$OUTPUT_FILE" ]; then echo "$1" >"$OUTPUT_FILE"; fi
}

attempt=1
while :; do
  git_w fetch --quiet "$REMOTE" "$BRANCH" || die "could not fetch $REMOTE/$BRANCH"
  git_w reset --quiet --hard "$REMOTE/$BRANCH"
  git_w clean --quiet -fd

  unchanged=0
  changed_idx=()
  apply_edit
  if [ "$unchanged" = 1 ]; then
    result "unchanged"
    exit 0
  fi

  git_w add -- "$edit_file"
  [ "$(git_w diff --cached --name-only)" = "$edit_file" ] || die "the commit would touch files other than $edit_file"
  [ -z "$(git_w status --porcelain --untracked-files=all | grep -v "^M  $edit_file\$" || true)" ] || die "the working tree has unexpected changes"
  verb=Clear
  for i in "${changed_idx[@]}"; do
    [ "${clearing[$i]}" = 1 ] || verb=Update
  done
  subject=${changed_names[0]}
  if [ "${#changed_names[@]}" -gt 1 ]; then
    subject=$(printf '%s, ' "${changed_names[@]}")
    subject=${subject%, }
  fi
  git_w -c user.name="panel-secrets" -c user.email="panel-secrets@jenkins.invalid" commit --quiet \
    -m "$verb $subject via the admin panel" \
    -m "Applied by the panel-secrets Jenkins job. The value is not recorded here."
  sha=$(git_w rev-parse HEAD)
  if git_w push --quiet "$REMOTE" "HEAD:refs/heads/$BRANCH" 2>"$work/push.err"; then
    result "commit $sha"
    exit 0
  fi
  (( attempt < PUSH_ATTEMPTS )) || die "the push was rejected $attempt times; $BRANCH moved or is protected"
  attempt=$((attempt + 1))
  sleep "${PUSH_RETRY_SLEEP:-2}"
done

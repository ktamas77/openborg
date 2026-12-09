#!/usr/bin/env bash
# shellcheck shell=bash
# shellcheck disable=SC2154

offsite_config() {
  need restic
  [[ -n "${RESTIC_REPOSITORY:-}" || -n "${RESTIC_REPOSITORY_FILE:-}" ]] || fail 'Set RESTIC_REPOSITORY or RESTIC_REPOSITORY_FILE.'
  umask 077
  offsite_stage=$(mktemp -d "${TMPDIR:-/tmp}/openborg-offsite.XXXXXX")
  trap 'rm -rf -- "$offsite_stage"' EXIT
}

backup_offsite() (
  [[ $# -le 1 ]] || fail 'Specify one agent UUID, or omit it to back up the installation.'
  local id=${1:-} name=openborg-installation
  if [[ -n "$id" ]]; then volume_name "openborg-home-$id" || fail 'Enter the agent UUID.'; name="openborg-agent-$id"; fi
  offsite_config
  local archive="$offsite_stage/$name.tar.gz"
  if [[ -n "$id" ]]; then
    docker compose exec -T api node apps/control/export-agent-cli.ts "$id" </dev/null > "$archive"
  else
    "$repo/bin/openborg" backup "$offsite_stage/state"
    tar -czf "$archive" -C "$offsite_stage/state" .
  fi
  tar -tzf "$archive" >/dev/null
  restic backup --stdin --stdin-filename "$name.tar.gz" --tag "$name" < "$archive"
)

extract_offsite_bundle() {
  local archive=$1 target=$2 id=$3 prefix='' required=database.dump digest file extra seen=''
  if [[ -n "$id" ]]; then required=agent.json; else prefix=./; fi
  mkdir -m 700 -- "$target"
  tar -xOzf "$archive" "$prefix"SHA256SUMS > "$target/SHA256SUMS"
  while read -r digest file extra; do
    [[ "$digest" =~ ^[0-9a-f]{64}$ && -z "$extra" ]] || fail 'Invalid backup manifest.'
    [[ " $seen " != *" $file "* ]] || fail 'Duplicate backup file.'
    if [[ "$file" != "$required" ]]; then
      # An installation's backup also holds the shared folder.
      if [[ -n "$id" || "$file" != "$shared_archive" ]] && { [[ "$file" != *.tar.gz ]] || ! volume_name "${file%.tar.gz}"; }; then
        fail 'Invalid backup filename.'
      fi
      if [[ -n "$id" ]]; then
        [[ "$file" == "openborg-home-$id.tar.gz" || "$file" == "openborg-workspace-$id.tar.gz" ]] || fail 'Archive belongs to a different agent.'
      fi
    fi
    tar -xOzf "$archive" "$prefix$file" > "$target/$file"
    seen="$seen $file"
  done < "$target/SHA256SUMS"
  [[ " $seen " == *" $required "* ]] || fail 'Required backup data is missing.'
  (cd "$target" && checksum -c SHA256SUMS)
}

restore_agent() (
  local id=$1 path=$2 volume archive
  maintenance
  local volumes=() restored=()
  for volume in "openborg-home-$id" "openborg-workspace-$id"; do
    if [[ -f "$path/$volume.tar.gz" ]]; then
      if docker volume inspect "$volume" >/dev/null 2>&1; then fail "Volume already exists: $volume"; fi
      volumes+=("$volume")
    fi
  done
  for volume in "${volumes[@]}"; do
    archive="$path/$volume.tar.gz"
    if docker volume create "$volume" >/dev/null; then
      restored+=("$volume")
      if docker run --rm -i --network none --read-only --entrypoint tar \
        --mount "type=volume,src=$volume,dst=/volume" "$maintenance_image" -xzf - -C /volume < "$archive"; then
        continue
      fi
    fi
    if (("${#restored[@]}")); then docker volume rm "${restored[@]}" >/dev/null; fi
    fail "Could not restore $volume."
  done
  if ! docker compose run --rm -T --no-deps --entrypoint node api apps/control/import-agent-cli.ts "$id" < "$path/agent.json"; then
    if (("${#restored[@]}")); then docker volume rm "${restored[@]}" >/dev/null; fi
    fail 'Agent database restore failed.'
  fi
  printf '%s\n' 'Agent restored with new work paused. Reconnect credentials and routines before resuming.'
)

restore_offsite() (
  [[ $# -ge 1 && $# -le 2 && "$1" =~ ^[0-9a-f]{8,64}$ ]] || fail 'Enter the restic snapshot ID and optionally the agent UUID.'
  local snapshot=$1 id=${2:-} name=openborg-installation
  if [[ -n "$id" ]]; then volume_name "openborg-home-$id" || fail 'Enter the agent UUID.'; name="openborg-agent-$id"; fi
  offsite_config
  restic dump "$snapshot" "/$name.tar.gz" > "$offsite_stage/archive.tar.gz"
  extract_offsite_bundle "$offsite_stage/archive.tar.gz" "$offsite_stage/state" "$id"
  if [[ -n "$id" ]]; then
    restore_agent "$id" "$offsite_stage/state"
  else
    "$repo/bin/openborg" restore "$offsite_stage/state"
  fi
)

verify_sync_repository() {
  local record
  if [[ "$sync_server" == https://github.com ]]; then
    record=$(gh api --hostname github.com "repos/$sync_repository") || fail 'Could not verify the GitHub repository.'
    jq -e --arg target "$sync_repository"       '.private == true and .visibility == "private" and (.full_name | ascii_downcase) == ($target | ascii_downcase)'       <<< "$record" >/dev/null || fail 'Choose a private GitHub repository.'
  else
    record=$(printf 'Authorization: token %s\n' "$gitea_sync_token" |
      curl --silent --show-error --fail --max-time 15 --proto '=https' -H @- "$sync_server/api/v1/repos/$sync_repository") ||
      fail 'Could not verify the Gitea repository.'
    jq -e --arg target "$sync_repository" '.private == true and (.full_name | ascii_downcase) == ($target | ascii_downcase)'       <<< "$record" >/dev/null || fail 'Choose a private Gitea repository.'
  fi
}

sync_files() (
  local send=false
  if [[ "${1:-}" == --push ]]; then send=true; shift; fi
  [[ $# -ge 3 && $# -le 22 ]] || fail 'Specify an agent UUID, an HTTPS repository, and up to 20 files.'
  local id=$1 remote=${2%.git} name ref tracked
  shift 2
  volume_name "openborg-workspace-$id" || fail 'Enter the agent UUID.'
  [[ "$remote" =~ ^(https://[a-zA-Z0-9.-]+(:[0-9]{1,5})?)/([a-zA-Z0-9][a-zA-Z0-9_.-]*/[a-zA-Z0-9][a-zA-Z0-9_.-]*)$ ]] ||
    fail 'Enter an HTTPS repository URL without credentials or a query.'
  sync_server=${BASH_REMATCH[1]}
  sync_repository=${BASH_REMATCH[3]}
  [[ "$sync_server" != https://github.com:* ]] || fail 'Use https://github.com for GitHub.'
  need git
  need jq
  local helper='!gh auth git-credential' gitea_sync_token=''
  if [[ "$sync_server" == https://github.com ]]; then
    need gh
  else
    need curl
    [[ -n "${GITEA_TOKEN_FILE:-}" && -n "${GITEA_USERNAME:-}" ]] || fail 'Set GITEA_TOKEN_FILE and GITEA_USERNAME.'
    gitea_sync_token=$(cat -- "$GITEA_TOKEN_FILE")
    [[ "$gitea_sync_token" =~ ^[a-zA-Z0-9_-]+$ && ${#gitea_sync_token} -ge 16 && ${#gitea_sync_token} -le 512 &&
      "$GITEA_USERNAME" =~ ^[a-zA-Z0-9_.-]{1,100}$ ]] || fail 'Invalid Gitea credentials.'
    # The helper reads the token via stdin to git and never puts it in a command argument or URL.
    export GITEA_TOKEN_FILE GITEA_USERNAME
    # shellcheck disable=SC2016
    helper='!f() { if [ "$1" = get ]; then printf "username=%s\npassword=" "$GITEA_USERNAME"; tr -d "\r\n" < "$GITEA_TOKEN_FILE"; printf "\n"; fi; }; f'
  fi
  verify_sync_repository
  umask 077
  offsite_stage=$(mktemp -d "${TMPDIR:-/tmp}/openborg-sync.XXXXXX")
  trap 'rm -rf -- "$offsite_stage"' EXIT
  mkdir -m 700 "$offsite_stage/files"
  for name in "$@"; do
    [[ "$name" =~ ^[a-zA-Z0-9][a-zA-Z0-9_.\ -]{0,127}$ ]] || fail 'Choose a top-level workspace filename.'
    [[ ! -e "$offsite_stage/files/$name" ]] || fail 'Choose each file only once.'
    docker compose exec -T api node apps/control/export-agent-cli.ts "$id" "$name" </dev/null > "$offsite_stage/files/$name"
  done
  printf 'Private repository %s\nAgent branch openborg/%s\n' "$remote" "$id"
  (cd "$offsite_stage/files" && checksum "$@")
  if [[ "$send" == false ]]; then
    printf '%s\n' 'Preview complete. Run again with --push to sync these files.'
    return
  fi
  # Only the explicit destination is allowed. Discard local URL rewrites, templates, hooks, and credential helpers.
  unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_CONFIG GIT_CONFIG_PARAMETERS
  export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_COUNT=0 GIT_TERMINAL_PROMPT=0 GIT_SSL_NO_VERIFY=false
  local -a git_safe=(git -c core.hooksPath=/dev/null -c http.followRedirects=false -c "credential.helper=$helper")
  ref="refs/heads/openborg/$id"
  "${git_safe[@]}" init -q --template= "$offsite_stage/repository"
  cd "$offsite_stage/repository" || exit 1
  verify_sync_repository
  tracked=$("${git_safe[@]}" ls-remote --heads "$remote.git" "$ref")
  if [[ -n "$tracked" ]]; then
    "${git_safe[@]}" fetch --quiet --depth=1 "$remote.git" "$ref"
    "${git_safe[@]}" checkout --quiet --detach FETCH_HEAD
  fi
  for name in "$@"; do
    [[ ! -d "$name" || -L "$name" ]] || fail 'Destination already contains a folder with that name.'
    rm -f -- "$name"
    cp -- "$offsite_stage/files/$name" "$name"
  done
  "${git_safe[@]}" --literal-pathspecs add -f -- "$@"
  if "${git_safe[@]}" diff --cached --quiet; then printf '%s\n' 'The selected files are unchanged.'; return; fi
  "${git_safe[@]}" -c user.name='OpenBorg Sync' -c user.email='sync@openborg.cloud' commit --quiet -m 'Sync selected agent files'
  verify_sync_repository
  "${git_safe[@]}" push "$remote.git" "HEAD:$ref"
)

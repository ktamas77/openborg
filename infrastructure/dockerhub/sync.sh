#!/usr/bin/env bash
# Sets each Docker Hub repository's short description and overview from this folder, then reads them back.
# Docker Hub only lets a token with read, write and delete access edit these, so this uses its own token.
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
cd "$(dirname "$0")"
hub=https://hub.docker.com/v2
work=$(mktemp -d)
# Docker Hub may trim the end of the text it stores.
shown='{description, full_description: (.full_description | sub("\\s+$"; ""))}'
: "${DOCKERHUB_ADMIN_TOKEN:?Set a Docker Hub token with read, write and delete access}"

session=$(jq -n --arg password "$DOCKERHUB_ADMIN_TOKEN" '{username: "ktamas77", password: $password}' |
  curl -fsS -H 'Content-Type: application/json' -d @- "$hub/users/login" | jq -er .token) || fail 'Docker Hub rejected the token.'

for repository in $(jq -r 'keys[]' repositories.json); do
  jq --arg repository "$repository" --rawfile overview "$(jq -r --arg repository "$repository" '.[$repository].overview' repositories.json)" \
    '{description: .[$repository].description, full_description: $overview}' repositories.json > "$work/details.json"
  status=$(curl -sS -o "$work/response.json" -w '%{http_code}' -X PATCH -H "Authorization: Bearer $session" \
    -H 'Content-Type: application/json' -d @"$work/details.json" "$hub/repositories/$repository/")
  [[ "$status" == 200 ]] || fail "Docker Hub refused to update $repository (HTTP $status): $(jq -r '.message // .' "$work/response.json")"
  # Read it back without signing in, the way a visitor's page is built.
  [[ "$(curl -fsS "$hub/repositories/$repository/" | jq -S "$shown")" == "$(jq -S "$shown" "$work/details.json")" ]] ||
    fail "The public page of $repository does not show the new text."
  echo "Updated $repository"
done

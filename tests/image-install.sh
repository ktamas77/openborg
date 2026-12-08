#!/usr/bin/env bash
# Installs OpenBorg from its images the way docs/DEPLOYMENT.md describes, then uses it.
#   image-install.sh VERSION built      images built on this machine; adds the test fixtures and runs an agent task
#   image-install.sh VERSION published  images pulled from Docker Hub; the documented commands and nothing else
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ "${CI:-}" == true ]] || fail 'Run this on a disposable CI runner. It installs OpenBorg under its default names and port.'
[[ $# == 2 && "$2" =~ ^(built|published)$ ]] || fail 'Usage: image-install.sh VERSION built|published'
version=$1
repo=$(cd "$(dirname "$0")/.." && pwd)
install=$(mktemp -d)
bash "$repo/infrastructure/deployment/release-compose.sh" "$version" > "$install/compose.yaml"
cd "$install"
(umask 077; set -C; docker run --rm "ktamas77/openborg:$version" node apps/control/new-env.ts > .env)
test "$(stat -c %a .env)" = 600

compose=(docker compose)
if [[ "$2" == built ]]; then
  # The model, Slack and web fixtures come from the checkout. Everything else is the image under test.
  printf 'services:\n  claude-fixture:\n    image: ktamas77/openborg:%s\n' "$version" > fixtures.yml
  compose+=(--project-directory "$repo" --env-file "$install/.env" -f "$install/compose.yaml" -f "$repo/tests/compose.yml" -f "$install/fixtures.yml")
fi
trap '"${compose[@]}" ps -a; "${compose[@]}" logs --tail=60' ERR
"${compose[@]}" up -d --wait

if [[ "$2" == built ]]; then
  node --env-file=.env "$repo/tests/release-drill.mjs" seed "$install/state.json"
  echo 'Installed from the built images and completed an agent task with a saved report and a browser profile'
else
  for image in openborg openborg-agent; do
    docker image inspect --format '{{index .RepoDigests 0}}' "ktamas77/$image:$version" | grep -q "^ktamas77/$image@sha256:" ||
      fail "ktamas77/$image:$version did not come from Docker Hub"
    test "$(docker image inspect --format '{{.Architecture}}' "ktamas77/$image:$version")" = "$(docker version --format '{{.Server.Arch}}')"
  done
  node --env-file=.env "$repo/tests/image-install.mjs"
fi

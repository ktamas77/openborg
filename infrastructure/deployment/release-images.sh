#!/usr/bin/env bash
# Adds the published images to a GitHub release: a ready-to-run compose.yaml, its checksum, and how to start it.
set -euo pipefail
fail() { printf '%s\n' "$*" >&2; exit 1; }
[[ $# == 1 && "$1" =~ ^v[0-9] ]] || fail 'Usage: release-images.sh TAG'
tag=$1
version=${tag#v}
repo=${GITHUB_REPOSITORY:?}
work=$(mktemp -d)
bash "$(dirname "$0")/release-compose.sh" "$version" > "$work/compose.yaml"

# The desktop workflow creates the release once its installers are built and signed.
for attempt in $(seq 1 100); do
  if gh release view "$tag" --repo "$repo" >/dev/null 2>&1; then break; fi
  [[ $attempt != 100 ]] || fail "No release for $tag appeared. Run this again once the desktop packages are published."
  sleep 30
done

gh release download "$tag" --repo "$repo" --pattern SHA256SUMS --dir "$work"
grep -v '  compose.yaml$' "$work/SHA256SUMS" > "$work/sums" || true
(cd "$work" && sha256sum compose.yaml >> sums && mv sums SHA256SUMS)
gh release upload "$tag" --repo "$repo" --clobber "$work/compose.yaml" "$work/SHA256SUMS"
curl -fsSL "https://github.com/$repo/releases/download/$tag/compose.yaml" | cmp - "$work/compose.yaml"

notes=$(gh release view "$tag" --repo "$repo" --json body --jq .body)
[[ "$notes" != *'<!-- docker-images -->'* ]] || exit 0
digest() { docker buildx imagetools inspect "$1:$version" --format '{{json .Manifest}}' | jq -er .digest; }
gh release edit "$tag" --repo "$repo" --notes "<!-- docker-images -->
## Run with Docker

\`ktamas77/openborg:$version\` and \`ktamas77/openborg-agent:$version\` are on Docker Hub for linux/amd64 and linux/arm64.

\`\`\`sh
mkdir openborg && cd openborg
curl -fsSLO https://github.com/$repo/releases/download/$tag/compose.yaml
(umask 077; set -C; docker run --rm ktamas77/openborg:$version node apps/control/new-env.ts > .env)
docker compose up -d
\`\`\`

Open http://localhost:4080 and sign in with \`OPENBORG_PASSWORD\` from \`.env\`. [Install from Docker Hub](https://github.com/$repo/blob/$tag/docs/DEPLOYMENT.md#install-from-docker-hub) covers servers, HTTPS, and upgrades.

| Image | Digest |
|---|---|
| \`ktamas77/openborg:$version\` | \`$(digest ktamas77/openborg)\` |
| \`ktamas77/openborg-agent:$version\` | \`$(digest ktamas77/openborg-agent)\` |

$notes"

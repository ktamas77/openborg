#!/usr/bin/env bash
# Builds the server and agent images of the current version for this machine's architecture.
#   build-images.sh --load [more docker buildx build options]  loads ktamas77/openborg:VERSION and ktamas77/openborg-agent:VERSION
#   build-images.sh --push-by-digest DIRECTORY ARCH            pushes both by digest and writes each digest into DIRECTORY
set -euo pipefail
cd "$(dirname "$0")/../.."
version=$(node -p "require('./package.json').version")
# The same creation time in every build of a commit keeps a rebuild from cache identical to the build that was tested.
SOURCE_DATE_EPOCH=$(git log -1 --pretty=%ct)
export SOURCE_DATE_EPOCH
labels=(
  --label org.opencontainers.image.title=OpenBorg
  --label org.opencontainers.image.source=https://github.com/ktamas77/openborg
  --label org.opencontainers.image.licenses=MIT
  --label "org.opencontainers.image.version=$version"
  --label "org.opencontainers.image.revision=$(git rev-parse HEAD)"
)
names=(server agent)
images=(ktamas77/openborg ktamas77/openborg-agent)
files=(Dockerfile infrastructure/agent-image/Dockerfile)

if [[ "${1:-}" == --load ]]; then
  for index in 0 1; do
    docker buildx build "$@" "${labels[@]}" -t "${images[index]}:$version" -f "${files[index]}" .
  done
elif [[ "${1:-}" == --push-by-digest && $# == 3 ]]; then
  mkdir -p "$2"
  for index in 0 1; do
    docker buildx build "${labels[@]}" -f "${files[index]}" --metadata-file "$2/metadata.json" \
      --output "type=image,name=${images[index]},push-by-digest=true,name-canonical=true,push=true" .
    jq -er '."containerimage.digest"' "$2/metadata.json" > "$2/${names[index]}-$3"
    rm "$2/metadata.json"
  done
else
  echo 'Usage: build-images.sh --load [options] | --push-by-digest DIRECTORY ARCH' >&2
  exit 1
fi
